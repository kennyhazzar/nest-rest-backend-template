// @ts-check
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  CI_DIRECTORY,
  FIELDS,
  validateRecord,
  writeRecord,
  writeFailure,
  writeContainerState,
  prepareArtifact,
  verifyArtifactDirectory,
} = require('./diagnostics.cjs');
const { localRawDirectory, STATE_FORMAT } = require('./capture-diagnostics.cjs');
const ROOT = path.resolve(__dirname, '../..');

/** @param {import('node:test').TestContext} t */
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'm0-diagnostics-test-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert(path.basename(directory).startsWith('m0-diagnostics-test-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const source = path.join(directory, 'source');
  fs.mkdirSync(source);
  return { directory, source };
}

/** @returns {import('./diagnostics.cjs').SafeDiagnostic} */
function record() {
  return {
    version: 1,
    timestamp: new Date().toISOString(),
    tier: 'docker',
    runId: 'm0-' + 'a'.repeat(20),
    service: 'runner',
    operation: 'tests',
    code: 'OPERATION_FAILED',
    containerStatus: 'unknown',
    health: 'unknown',
    exitCode: null,
    oomKilled: null,
  };
}

test('safe contract accepts only the exact flat fields and preserves technical state', (t) => {
  const { source } = fixture(t);
  const file = writeContainerState(
    'docker',
    record().runId,
    'auth-service',
    {
      status: 'exited',
      exitCode: 137,
      oomKilled: true,
      health: 'unhealthy',
      Error: 'not allowed',
      Health: { Log: ['not allowed'] },
    },
    'auth-readiness',
    source,
  );
  const actual = validateRecord(JSON.parse(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(Object.keys(actual).sort(), [...FIELDS].sort());
  assert.equal(actual.containerStatus, 'exited');
  assert.equal(actual.health, 'unhealthy');
  assert.equal(actual.exitCode, 137);
  assert.equal(actual.oomKilled, true);
  assert.equal(actual.operation, 'auth-readiness');
  assert.equal(actual.code, 'CONTAINER_STATE');
  assert(!fs.readFileSync(file, 'utf8').includes('not allowed'));
});

test('unknown fields and arbitrary nested values are rejected, not serialized', () => {
  for (const extra of [
    { secret: randomUUID() },
    { error: { message: randomBytes(48).toString('base64url') } },
    { __proto__: null, rawLogs: 'SQL params' },
  ]) {
    assert.throws(() => validateRecord({ ...record(), ...extra }), /contract rejected/);
  }
  for (const field of FIELDS)
    assert.throws(() => validateRecord({ ...record(), [field]: { nested: 'secret' } }), /contract rejected/);
});

test('every free-text injection and invalid scalar is rejected by the record schema', () => {
  const secret = randomBytes(48).toString('base64url');
  for (const field of FIELDS)
    assert.throws(() => validateRecord({ ...record(), [field]: secret }), /contract rejected/);
  for (const bad of [
    null,
    [],
    new Error(secret),
    'message',
    { ...record(), version: 2 },
    { ...record(), timestamp: '2026-02-30T00:00:00.000Z' },
    ...[-1, 256, 1.5, NaN].map((exitCode) => ({ ...record(), exitCode })),
  ])
    assert.throws(() => validateRecord(bad), /contract rejected/);
});

test('accessors, custom prototypes, symbols and non-enumerable fields cannot bypass the allowlist', () => {
  let getterRead = false;
  const accessor = {
    ...record(),
    get code() {
      getterRead = true;
      return 'OPERATION_FAILED';
    },
  };
  assert.throws(() => validateRecord(accessor));
  assert.equal(getterRead, false);
  assert.throws(() =>
    validateRecord(Object.assign(Object.create({ toJSON: () => ({ password: 'secret' }) }), record())),
  );
  assert.throws(() => validateRecord({ ...record(), [Symbol('secret')]: 'value' }));
  assert.throws(() => validateRecord(Object.defineProperty(record(), 'code', { enumerable: false })));
});

test('UUID-like, long alphanumeric, SQL, multiline, stderr and nested secrets never enter failure records', (t) => {
  const { source } = fixture(t);
  const uuid = randomUUID();
  const long = randomBytes(64).toString('hex');
  const opaque = randomBytes(48).toString('base64url');
  const cases = [
    new Error(uuid),
    new Error(long),
    new Error('SQL INSERT params: ' + opaque),
    new Error('failure\nAuthorization=' + uuid + '\n' + long),
    Object.assign(new Error('Docker stderr: ' + long), { stderr: opaque, code: uuid }),
    new Error('outer', { cause: new AggregateError([new Error(opaque)], uuid) }),
    { message: long, nested: { password: opaque }, stack: uuid },
  ];
  for (const error of cases) {
    const text = fs.readFileSync(writeFailure('e2e', error, { runId: record().runId }, source, 'tests'), 'utf8');
    for (const secret of [uuid, long, opaque]) assert(!text.includes(secret));
    assert(!text.includes('SQL'));
    assert(!text.includes('stderr'));
    assert.equal(validateRecord(JSON.parse(text)).code, 'OPERATION_FAILED');
  }
});

test('known safe codes survive without copying arbitrary exception names, messages or codes', (t) => {
  const { source } = fixture(t);
  const cases = [
    [Object.assign(new Error(randomUUID()), { code: 'ECONNREFUSED' }), 'CONNECTION_REFUSED'],
    [Object.assign(new Error(randomUUID()), { code: 'ENOENT' }), 'SPAWN_FAILED'],
    [Object.assign(new Error(randomUUID()), { name: 'ReadinessTimeoutError' }), 'TIMEOUT'],
    [Object.assign(new Error(randomUUID()), { name: 'AbortError' }), 'CANCELLED'],
    [new assert.AssertionError({ message: randomUUID() }), 'ASSERTION_FAILED'],
  ];
  for (const [error, expected] of cases) {
    const result = validateRecord(
      JSON.parse(fs.readFileSync(writeFailure('integration', error, undefined, source, 'migrations'), 'utf8')),
    );
    assert.equal(result.code, expected);
    assert.equal(result.operation, 'migrations');
  }
});

test('fresh canonical artifact contains only validated JSON and never copies source formatting or filenames', (t) => {
  const { directory, source } = fixture(t);
  const first = writeRecord(record(), source);
  writeRecord(record(), source);
  const prepared = prepareArtifact(source, directory);
  assert(prepared.ready && prepared.directory);
  assert.equal(prepared.files, 2);
  assert.deepEqual(fs.readdirSync(prepared.directory).sort(), ['diagnostic-1.json', 'diagnostic-2.json']);
  assert.equal(verifyArtifactDirectory(prepared.directory).length, 2);
  assert(!fs.readdirSync(prepared.directory).includes(path.basename(first)));
  const again = prepareArtifact(source, directory);
  assert.notEqual(again.directory, prepared.directory);
});

test('raw logs in either source or final artifact directory fail the whole contract', (t) => {
  const { directory, source } = fixture(t);
  writeRecord(record(), source);
  const prepared = prepareArtifact(source, directory);
  assert(prepared.directory);
  fs.writeFileSync(path.join(source, 'container.raw.log'), randomUUID());
  assert.throws(() => prepareArtifact(source, directory), /contract rejected/);
  fs.writeFileSync(path.join(prepared.directory, 'container.raw.log'), randomUUID());
  assert.throws(() => verifyArtifactDirectory(prepared.directory), /contract rejected/);
});

test('malformed JSON, extra JSON fields, oversized files and nested directories block publication', (t) => {
  const { directory, source } = fixture(t);
  const file = writeRecord(record(), source);
  for (const data of ['{bad json', JSON.stringify({ ...record(), password: randomUUID() }), 'x'.repeat(4097)]) {
    fs.writeFileSync(file, data);
    assert.throws(() => prepareArtifact(source, directory), /contract rejected/);
  }
  fs.writeFileSync(file, JSON.stringify(record()));
  fs.mkdirSync(path.join(source, 'raw'));
  assert.throws(() => prepareArtifact(source, directory), /contract rejected/);
});

test('hard-linked diagnostic files are refused rather than following shared data', (t) => {
  const { directory, source } = fixture(t);
  const file = writeRecord(record(), source);
  fs.linkSync(file, path.join(directory, 'external-copy.json'));
  assert.throws(() => prepareArtifact(source, directory), /contract rejected/);
});

test('missing and empty diagnostics skip upload successfully', (t) => {
  const { directory, source } = fixture(t);
  assert.deepEqual(prepareArtifact(path.join(directory, 'missing'), directory), { ready: false, files: 0 });
  assert.deepEqual(prepareArtifact(source, directory), { ready: false, files: 0 });
});

test('local raw diagnostics are disabled by default, forbidden in CI and isolated outside the repository', (t) => {
  const { directory } = fixture(t);
  assert.equal(localRawDirectory(record().runId, {}), undefined);
  assert.throws(() => localRawDirectory(record().runId, { CI: 'true', M0_LOCAL_RAW_DIAGNOSTICS_DIR: directory }));
  assert.throws(() => localRawDirectory(record().runId, { CI: 'false', M0_LOCAL_RAW_DIAGNOSTICS_DIR: directory }));
  assert.throws(() => localRawDirectory(record().runId, { M0_LOCAL_RAW_DIAGNOSTICS_DIR: ROOT }));
  assert.throws(() => localRawDirectory(record().runId, { M0_LOCAL_RAW_DIAGNOSTICS_DIR: 'relative' }));
  const raw = localRawDirectory(record().runId, { M0_LOCAL_RAW_DIAGNOSTICS_DIR: directory });
  assert(raw && path.dirname(raw) === directory);
  assert(!raw.startsWith(CI_DIRECTORY + path.sep));
  assert(!STATE_FORMAT.includes('Health.Log') && !STATE_FORMAT.includes('.Error') && !STATE_FORMAT.includes('Env'));
});

test('actual prepare CLI fails closed on a raw file and cannot emit a ready upload output', (t) => {
  const { directory } = fixture(t);
  fs.mkdirSync(CI_DIRECTORY, { recursive: true });
  const raw = path.join(CI_DIRECTORY, 'refused-' + randomUUID() + '.raw.log');
  const secret = randomBytes(48).toString('base64url');
  fs.writeFileSync(raw, secret, { flag: 'wx' });
  try {
    const output = path.join(directory, 'github-output');
    fs.writeFileSync(output, '');
    const result = spawnSync(process.execPath, [path.join(__dirname, 'diagnostics.cjs'), 'prepare'], {
      env: { ...process.env, GITHUB_OUTPUT: output, RUNNER_TEMP: directory },
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    });
    assert.equal(result.status, 1);
    assert(!result.stdout.includes(secret) && !result.stderr.includes(secret));
    assert.equal(fs.readFileSync(output, 'utf8'), '');
  } finally {
    assert.equal(path.dirname(raw), CI_DIRECTORY);
    assert.equal(fs.readFileSync(raw, 'utf8'), secret);
    fs.unlinkSync(raw);
  }
});

test('actual infrastructure runner keeps failure exit code while publishing only a safe record', (t) => {
  const { directory } = fixture(t);
  const preload = path.join(directory, 'failed-environment.cjs');
  fs.writeFileSync(
    preload,
    'require(' +
      JSON.stringify(path.join(__dirname, 'environment.cjs')) +
      ').withEnvironment=async()=>{throw new Error("SQL params: opaque fixture data")};',
  );
  const result = spawnSync(process.execPath, ['--require', preload, path.join(__dirname, 'run.cjs'), 'integration'], {
    env: process.env,
    stdio: 'ignore',
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(result.status, 1);
  const prepared = prepareArtifact(CI_DIRECTORY, directory);
  assert(prepared.ready && prepared.directory);
  const records = verifyArtifactDirectory(prepared.directory);
  assert(
    records.some(
      (entry) => entry.tier === 'integration' && entry.runId === 'startup' && entry.code === 'OPERATION_FAILED',
    ),
  );
  for (const file of fs.readdirSync(prepared.directory))
    assert(!fs.readFileSync(path.join(prepared.directory, file), 'utf8').includes('SQL params'));
});
