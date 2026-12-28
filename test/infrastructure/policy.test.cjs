// @ts-check
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { networkPolicy, allocateNetwork } = require('./network.cjs');
const { FIELDS, validateRecord, writeFailure } = require('./diagnostics.cjs');
const yaml = require('js-yaml');
const { runnerEnvironment } = require('./environment.cjs');

test('test children inherit runner discovery settings without ambient app configuration or tracing', () => {
  const allowed = { PATH: 'bin', CI: 'true', DOCKER_CONTEXT: 'local', M0_TEST_NETWORK_FALLBACK_CIDR: 'none' };
  assert.deepEqual(
    runnerEnvironment({
      ...allowed,
      ADMIN_PASSWORD: 'unset',
      PGPASSWORD: 'unset',
      NODE_OPTIONS: 'unset',
      DEBUG: '*',
      GRPC_TRACE: 'all',
      AWS_SESSION_TOKEN: 'unset',
      TEST_PROOF_FILE: 'outside',
      CONFIG_FILE: 'outside',
      GITHUB_TOKEN: 'unset',
      NODE_EXTRA_CA_CERTS: 'outside',
      UNKNOWN_SETTING: 'unspecified',
    }),
    allowed,
  );
});

test('default network policy uses Docker automatic allocation first', async () => {
  const calls = [];
  const id = await allocateNetwork(async (subnet) => {
    calls.push(subnet);
    return 'automatic-network';
  }, networkPolicy({}));
  assert.equal(id, 'automatic-network');
  assert.deepEqual(calls, [undefined]);
});

test('pool exhaustion uses a bounded configurable fallback and reports it', async () => {
  const calls = [];
  const logs = [];
  const id = await allocateNetwork(
    async (subnet) => {
      calls.push(subnet);
      if (!subnet) throw new Error('all predefined address pools have been fully subnetted');
      if (calls.length === 2) throw new Error('Pool overlaps with other one on this address space');
      return 'fallback-network';
    },
    networkPolicy({ M0_TEST_NETWORK_FALLBACK_CIDR: '10.250.0.0/24' }),
    (message) => logs.push(message),
    () => 0,
  );
  assert.equal(id, 'fallback-network');
  assert.deepEqual(calls, [undefined, '10.250.0.0/28', '10.250.0.16/28']);
  assert.match(logs[0], /Host\/VPN routes are not checked/);
});

test('an explicit network range bypasses automatic allocation', async () => {
  const calls = [];
  await allocateNetwork(
    async (subnet) => {
      calls.push(subnet);
      return 'explicit';
    },
    networkPolicy({ M0_TEST_NETWORK_CIDR: '172.29.0.0/16' }),
    () => {},
    () => 0,
  );
  assert.deepEqual(calls, ['172.29.0.0/28']);
});

test('invalid ranges fail before any Docker operation', () => {
  for (const cidr of [
    '',
    '127.0.0.0/8',
    '8.8.8.0/24',
    '10.0.0.1/24',
    '10.0.0.0/29',
    '10.0.0.0/7',
    '192.168.256.0/24',
    '010.0.0.0/8',
    '198.20.0.0/15',
  ]) {
    assert.throws(() => networkPolicy({ M0_TEST_NETWORK_CIDR: cidr }), /CIDR/);
    assert.throws(() => networkPolicy({ M0_TEST_NETWORK_FALLBACK_CIDR: cidr }), /CIDR/);
  }
});

test('overlap retries are finite, unique and preserve the final cause', async () => {
  const calls = [];
  const cause = new Error('overlap in selected pool');
  await assert.rejects(
    allocateNetwork(
      async (subnet) => {
        calls.push(subnet);
        throw cause;
      },
      networkPolicy({ M0_TEST_NETWORK_CIDR: '10.250.0.0/16' }),
      () => {},
      () => 0,
    ),
    (error) => {
      assert(error instanceof Error);
      assert.equal(error.cause, cause);
      assert.match(error.message, /16 overlap attempts/);
      return true;
    },
  );
  assert.equal(new Set(calls).size, 16);
});

test('disabled fallback and unrelated Docker failures fail closed', async () => {
  await assert.rejects(
    allocateNetwork(
      async () => {
        throw new Error('all predefined address pools have been fully subnetted');
      },
      networkPolicy({ M0_TEST_NETWORK_FALLBACK_CIDR: 'none' }),
    ),
    /fallback is disabled/,
  );
  const failure = new Error('permission denied');
  let calls = 0;
  await assert.rejects(
    allocateNetwork(async () => {
      calls++;
      throw failure;
    }, networkPolicy({})),
    (error) => error === failure,
  );
  assert.equal(calls, 1);
});

test('safe failure records contain no config, proof, environment, messages or credentials', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'm0-f-diagnostics-'));
  const password = 'fixture!password:with/slashes';
  const token = 'a'.repeat(64);
  const context = {
    runId: 'm0-' + 'a'.repeat(20),
    nonce: 'b'.repeat(64),
    config: { database: { password }, jwt: { access: { token } }, s3: { accessKey: 'short-access-key' } },
  };
  try {
    const cause = new Error('token=' + token + ' nonce=' + context.nonce + ' access=' + context.config.s3.accessKey);
    const file = writeFailure(
      'e2e',
      new Error('postgresql://user:' + encodeURIComponent(password) + '@fixture', { cause }),
      context,
      directory,
    );
    const raw = readFileSync(file, 'utf8');
    const record = JSON.parse(raw);
    assert.deepEqual(Object.keys(record).sort(), [...FIELDS].sort());
    validateRecord(record);
    for (const secret of [password, encodeURIComponent(password), token, context.nonce, context.config.s3.accessKey])
      assert(!raw.includes(secret));
    assert(!raw.includes('postgresql://'));
    assert.equal(record.code, 'OPERATION_FAILED');
    assert(!('messages' in record));
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert(path.basename(directory).startsWith('m0-f-diagnostics-'));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('diagnostic file names reject traversal and unsafe run IDs', () => {
  assert.throws(() => writeFailure('../escape', new Error('fixture')), /contract rejected/);
  assert.throws(() => writeFailure('e2e', new Error('fixture'), { runId: '../escape' }), /contract rejected/);
});

test('derived credential material and SQL text are excluded without format matching', () => {
  const hash = '$argon2id$v=19$m=8192,t=1,p=1$c2FsdA$aGFzaA';
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.c2lnbmF0dXJl';
  const opaque = 'opaque-fixture-authorization';
  const directory = mkdtempSync(path.join(os.tmpdir(), 'm0-f-diagnostics-'));
  try {
    const result = readFileSync(
      writeFailure(
        'docker',
        new Error('SQL params: ' + hash + ' ' + jwt + ' Authorization: Bearer ' + opaque),
        undefined,
        directory,
      ),
      'utf8',
    );
    for (const credential of [hash, jwt, opaque]) assert(!result.includes(credential));
    assert(!result.includes('SQL params:'));
    assert(!result.includes('Authorization'));
    validateRecord(JSON.parse(result));
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert(path.basename(directory).startsWith('m0-f-diagnostics-'));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CI uploads only a successfully validated canonical directory, including failures', () => {
  const workflow =
    /** @type {{jobs:{infrastructure:{steps:Array<{id?:string,run?:string,uses?:string,if?:string,with?:Record<string,unknown>}>}}}} */ (
      yaml.load(readFileSync(path.resolve(__dirname, '../../.github/workflows/quality.yml'), 'utf8'))
    );
  const step = workflow.jobs.infrastructure.steps.find((entry) => entry.uses === 'actions/upload-artifact@v7');
  assert(step?.with);
  const prepare = workflow.jobs.infrastructure.steps.find((entry) => entry.id === 'safe_diagnostics');
  assert(prepare);
  assert.equal(prepare.if, 'always()');
  assert.equal(prepare.run, 'node test/infrastructure/diagnostics.cjs prepare');
  assert.equal(
    step.if,
    "${{ always() && steps.safe_diagnostics.outcome == 'success' && steps.safe_diagnostics.outputs.ready == 'true' }}",
  );
  assert.equal(step.with['include-hidden-files'], false);
  assert.equal(step.with['if-no-files-found'], 'ignore');
  assert.equal(step.with['retention-days'], 7);
  assert.match(String(step.with.name), /matrix.tier/);
  assert.equal(step.with.path, '${{ steps.safe_diagnostics.outputs.directory }}');
  const runtime = workflow.jobs.infrastructure.steps.find((entry) => entry.run === 'pnpm test:diagnostics:runtime');
  assert.equal(runtime?.if, "matrix.tier == 'docker'");
  assert(!('continue-on-error' in step));
  assert(!('continue-on-error' in prepare));
});

test('CI requires the protected smoke and scheduled scans, plus an independent dependency audit', () => {
  /** @typedef {{run?:string,uses?:string,if?:string,with?:Record<string,unknown>}} Step */
  /** @typedef {{steps:Step[],if?:string,needs?:string,strategy?:{matrix:Record<string,unknown>}}} Job */
  /** @typedef {{on:Record<string, unknown>,permissions:Record<string,string>,jobs:Record<string,Job>}} Workflow */
  function readWorkflow(name = 'quality') {
    return /** @type {Workflow} */ (
      yaml.load(readFileSync(path.resolve(__dirname, '../../.github/workflows/' + name + '.yml'), 'utf8'))
    );
  }
  const security = readWorkflow('security');
  const quality = readWorkflow();
  assert.deepEqual(quality.jobs.quality.strategy?.matrix, { os: ['ubuntu-24.04', 'windows-2025'] });
  assert.deepEqual(quality.jobs.infrastructure.strategy?.matrix, { tier: ['integration', 'e2e', 'docker'] });
  assert.equal(quality.jobs.infrastructure.if, undefined);
  assert.equal(quality.jobs.infrastructure.needs, 'quality');
  for (const workflow of [security, quality]) {
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.deepEqual(workflow.on.push, { branches: ['main'] });
    assert(Object.hasOwn(workflow.on, 'pull_request'));
    assert(!Object.hasOwn(workflow.on, 'pull_request_target'));
    assert(Object.hasOwn(workflow.on, 'workflow_dispatch'));
    for (const job of Object.values(workflow.jobs)) {
      assert(!('continue-on-error' in job));
      assert(!job.steps.some((s) => 'continue-on-error' in s));
      assert.equal(
        job.steps.find((s) => s.uses?.startsWith('actions/checkout@'))?.with?.['persist-credentials'],
        false,
      );
    }
  }
  assert.deepEqual(security.on.schedule, [{ cron: '17 4 * * *' }]);
  assert(!Object.values(security.jobs).some((job) => job.steps.some((s) => s.uses?.includes('upload-artifact'))));
  const audit = security.jobs['dependency-audit'];
  assert.equal(audit.if, undefined);
  assert.equal(audit.needs, undefined);
  assert(audit.steps.some((s) => s.run === 'pnpm audit:security' && !s.if));
  const scheduled = security.jobs['scheduled-images'];
  assert.equal(scheduled.if, "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
  assert.equal(scheduled.needs, undefined);
  for (const job of [quality.jobs.infrastructure, scheduled]) {
    const condition = job === scheduled ? undefined : "matrix.tier == 'docker'";
    const pull = job.steps.findIndex(
      (s) => s.run?.startsWith('docker pull ') && s.run.includes('TRIVY_IMAGE') && s.if === condition,
    );
    const protectedSmoke = job.steps.findIndex((s) => s.run === 'pnpm test:docker:security' && s.if === condition);
    assert(pull >= 0 && protectedSmoke > pull);
    if (job !== scheduled)
      assert(job.steps.findIndex((s) => s.run === 'pnpm test:diagnostics:runtime') > protectedSmoke);
  }
  const { scripts } = require('../../package.json');
  assert.equal(scripts['test:docker:security'], 'node test/infrastructure/docker-smoke.cjs --security');
  assert.equal(scripts['audit:security'], 'node test/infrastructure/dependency-audit.cjs');
  assert.match(scripts['test:infrastructure'], /test\/infrastructure\/security\.test\.cjs/);
});
