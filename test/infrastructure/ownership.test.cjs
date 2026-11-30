// @ts-check
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { runWithContext, runNode } = require('./environment.cjs');
const { Client } = require('pg');
const {
  OWNER,
  OWNER_LABEL,
  RUN_LABEL,
  NONCE_LABEL,
  ROLE_LABEL,
  parseTestDsn,
  validateProof,
  validateDockerIdentity,
  validateDatabaseIdentity,
  readProof,
  nonceHash,
  validateAppConfiguration,
  assertOwnedDatabase,
} = require('./ownership.cjs');

const dsn = {
  host: '127.0.0.1',
  port: 41001,
  user: 'm0_0123456789ab',
  password: 'a'.repeat(48),
  database: 'm0_0123456789abcdef0123',
};
/** @type {import('./ownership.cjs').OwnershipProof} */
const proof = {
  version: 1,
  runId: 'm0-0123456789abcdef0123',
  nonce: 'b'.repeat(64),
  containerId: 'c'.repeat(64),
  systemIdentifier: '7412345678901234567',
  ...dsn,
};
function inspection() {
  return {
    Id: proof.containerId,
    State: { Running: true },
    Config: {
      Labels: {
        [OWNER_LABEL]: OWNER,
        [RUN_LABEL]: proof.runId,
        [NONCE_LABEL]: nonceHash(proof.nonce),
        [ROLE_LABEL]: 'postgres',
      },
    },
    NetworkSettings: { Ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: String(dsn.port) }] } },
  };
}
const identity = { database: dsn.database, user: dsn.user, system_identifier: proof.systemIdentifier };
const marker = {
  run_id: proof.runId,
  nonce: proof.nonce,
  container_id: proof.containerId,
  system_identifier: proof.systemIdentifier,
};

test('missing configuration and legacy/shared endpoints are refused', () => {
  assert.throws(() => parseTestDsn(''), /required/);
  assert.throws(() => parseTestDsn('postgresql://postgres:12345678@localhost:5432/app_test'), /Invalid/);
  assert.throws(() => readProof(undefined, dsn), /required/);
});

test('NODE_ENV=test alone cannot authorize the real database guard', async () => {
  const previousMode = process.env.NODE_ENV;
  const previousProof = process.env.TEST_PROOF_FILE;
  process.env.NODE_ENV = 'test';
  delete process.env.TEST_PROOF_FILE;
  const client = new Client();
  try {
    await assert.rejects(assertOwnedDatabase(client, dsn), /TEST_PROOF_FILE is required/);
  } finally {
    if (previousMode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousMode;
    if (previousProof === undefined) delete process.env.TEST_PROOF_FILE;
    else process.env.TEST_PROOF_FILE = previousProof;
    await client.end();
  }
});

test('invalid URL, port, user, or implicit URL options cannot authorize cleanup', () => {
  for (const url of [
    `postgresql://${dsn.user}:${dsn.password}@127.0.0.1/${dsn.database}`,
    `postgresql://${dsn.user}:${dsn.password}@production.example:41001/${dsn.database}`,
    `postgresql://${dsn.user}:${dsn.password}@127.0.0.1:41001/${dsn.database}?sslmode=disable`,
    `http://${dsn.user}:${dsn.password}@127.0.0.1:41001/${dsn.database}`,
  ])
    assert.throws(() => parseTestDsn(url), /Invalid/);
});

test('a test-looking name and NODE_ENV do not substitute for a matching run proof', () => {
  assert.throws(() => validateProof(dsn, {}, proof.runId), /proof/);
  assert.throws(() => validateProof(dsn, proof, 'm0-fedcba98765432100123'), /proof/);
  assert.throws(() => validateProof({ ...dsn, port: 41002 }, proof, proof.runId), /proof/);
});

test('a reused port, wrong container, stopped instance, or foreign label is rejected', () => {
  const wrongId = inspection();
  wrongId.Id = 'd'.repeat(64);
  const wrongLabel = inspection();
  wrongLabel.Config.Labels[RUN_LABEL] = 'other-run';
  const wrongPort = inspection();
  wrongPort.NetworkSettings.Ports['5432/tcp'][0].HostPort = '41002';
  const stopped = inspection();
  stopped.State.Running = false;
  for (const value of [wrongId, wrongLabel, wrongPort, stopped]) {
    assert.throws(() => validateDockerIdentity(proof, value), /Docker identity/);
  }
});

test('matching Docker identity alone does not authorize an unknown database instance', () => {
  assert.throws(
    () => validateDatabaseIdentity(proof, { ...identity, system_identifier: '9999999999999999999' }, marker),
    /PostgreSQL/,
  );
  assert.throws(() => validateDatabaseIdentity(proof, identity, { ...marker, nonce: 'e'.repeat(64) }), /PostgreSQL/);
});

test('the complete owned endpoint, Docker identity, nonce, and PG marker are accepted', () => {
  assert.deepEqual(parseTestDsn(`postgresql://${dsn.user}:${dsn.password}@127.0.0.1:${dsn.port}/${dsn.database}`), dsn);
  assert.equal(validateProof(dsn, proof, proof.runId).containerId, proof.containerId);
  assert.doesNotThrow(() => validateDockerIdentity(proof, inspection()));
  assert.doesNotThrow(() => validateDatabaseIdentity(proof, identity, marker));
});

test('a valid proof cannot authorize AppModule configured against a different database', () => {
  const config = {
    database: {
      host: dsn.host,
      port: dsn.port,
      username: dsn.user,
      password: dsn.password,
      db: dsn.database,
      ssl: false,
    },
    host: { environment: 'test' },
  };
  assert.doesNotThrow(() => validateAppConfiguration(dsn, config));
  assert.throws(
    () => validateAppConfiguration(dsn, { ...config, database: { ...config.database, db: 'shared' } }),
    /Application configuration/,
  );
});

/** @param {AbortController} controller @param {() => Promise<void>} cleanup */
function contextFor(controller, cleanup) {
  return {
    signal: controller.signal,
    abort: () => controller.abort(new Error('Interrupted lifecycle fixture')),
    cleanup,
    children: /** @type {import('node:child_process').ChildProcess[]} */ ([]),
  };
}

test('SIGTERM waits for a pending mutation and unwinds work before cleanup', async () => {
  const controller = new AbortController();
  const signals = new EventEmitter();
  /** @type {() => void} */
  let finishMutation = () => {
    throw new Error('Mutation has not started');
  };
  const pendingMutation = new Promise((resolve) => {
    finishMutation = () => resolve(undefined);
  });
  const resources = new Set();
  const events = [];
  let exitCode = 0;
  const context = contextFor(controller, async () => {
    events.push('cleanup');
    assert(resources.has('completed-after-signal'), 'Cleanup must see the last mutation result');
    resources.clear();
  });
  const run = runWithContext(
    context,
    async () => {
      try {
        await pendingMutation;
        resources.add('completed-after-signal');
        events.push('mutation completed');
        context.signal.throwIfAborted();
      } finally {
        events.push('work unwound');
      }
    },
    signals,
    (code) => {
      exitCode = code;
    },
  );
  const rejected = assert.rejects(run, /Interrupted lifecycle fixture/);
  signals.emit('SIGTERM');
  assert.equal(exitCode, 143);
  assert.equal(context.signal.aborted, true);
  assert.deepEqual(events, [], 'No early cleanup or process exit is allowed');
  finishMutation();
  await rejected;
  assert.deepEqual(events, ['mutation completed', 'work unwound', 'cleanup']);
  assert.equal(resources.size, 0);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});

test('SIGINT terminates a real tracked Node child and still runs final cleanup', async () => {
  const controller = new AbortController();
  const signals = new EventEmitter();
  let cleaned = false;
  let exitCode = 0;
  const context = contextFor(controller, async () => {
    cleaned = true;
  });
  const run = runWithContext(
    context,
    async () => {
      await runNode(['-e', 'setInterval(() => {}, 1000)'], process.env, 10_000, context.children, context.signal);
    },
    signals,
    (code) => {
      exitCode = code;
    },
  );
  const rejected = assert.rejects(run, /Node child failed|Interrupted lifecycle fixture/);
  assert.equal(context.children.length, 1);
  signals.emit('SIGINT');
  await rejected;
  assert.equal(exitCode, 130);
  assert.equal(cleaned, true);
  assert(context.children[0].exitCode !== null || context.children[0].signalCode !== null);
});

test('an aborted context refuses to spawn a later child', async () => {
  const controller = new AbortController();
  controller.abort(new Error('Already interrupted'));
  const children = /** @type {import('node:child_process').ChildProcess[]} */ ([]);
  await assert.rejects(
    runNode(['-e', 'process.exit(0)'], process.env, 1000, children, controller.signal),
    /Already interrupted/,
  );
  assert.equal(children.length, 0);
});
