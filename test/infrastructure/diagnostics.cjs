// @ts-check
const { AssertionError } = require('node:assert');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CI_DIRECTORY = path.resolve(__dirname, '../../.tmp/ci-diagnostics');
const TIERS = /** @type {const} */ (['integration', 'e2e', 'docker']);
const SERVICES = /** @type {const} */ (['runner', 'postgres', 'redis', 'minio', 'mailpit', 'auth-service', 'backend']);
const OPERATIONS = /** @type {const} */ ([
  'startup',
  'migrations',
  'auth-startup',
  'auth-readiness',
  'tests',
  'build-context',
  'service-io',
  'build-images',
  'container-startup',
  'backend-readiness',
  'health',
  'swagger',
  'grpc-login',
  'rest-login',
  'jwt-profile',
  'restart',
  'runtime-assets',
  'cleanup',
]);
const CODES = /** @type {const} */ ([
  'OPERATION_FAILED',
  'ASSERTION_FAILED',
  'TIMEOUT',
  'CANCELLED',
  'CONNECTION_REFUSED',
  'CONNECTION_RESET',
  'SPAWN_FAILED',
  'CONTAINER_STATE',
  'STATE_UNAVAILABLE',
]);
const STATES = /** @type {const} */ ([
  'unknown',
  'created',
  'restarting',
  'running',
  'removing',
  'paused',
  'exited',
  'dead',
]);
const HEALTH = /** @type {const} */ (['unknown', 'none', 'starting', 'healthy', 'unhealthy']);
/** @typedef {(typeof OPERATIONS)[number]} Operation */
/** @typedef {(typeof CODES)[number]} DiagnosticCode */
/** @typedef {{runId:string}} DiagnosticContext */
/** @typedef {{version:1,timestamp:string,tier:(typeof TIERS)[number],runId:string,
 * service:(typeof SERVICES)[number],operation:Operation,code:DiagnosticCode,
 * containerStatus:(typeof STATES)[number],health:(typeof HEALTH)[number],
 * exitCode:number|null,oomKilled:boolean|null}} SafeDiagnostic */
const FIELDS = [
  'version',
  'timestamp',
  'tier',
  'runId',
  'service',
  'operation',
  'code',
  'containerStatus',
  'health',
  'exitCode',
  'oomKilled',
];

/** Error text is intentionally constant: invalid input may itself contain secrets. */
function invalid() {
  return new Error('Safe diagnostics contract rejected data; upload is disabled');
}

/** Exact flat schema. Every string is a fixed enum or a constrained generated identifier/time.
 * No messages, stack, body, SQL, environment, connection strings, or arbitrary nested values.
 * @param {unknown} input @returns {SafeDiagnostic}
 */
function validateRecord(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  if (![Object.prototype, null].includes(Object.getPrototypeOf(input)) || Object.getOwnPropertySymbols(input).length)
    throw invalid();
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (
    Object.keys(descriptors).length !== FIELDS.length ||
    Object.keys(descriptors).some((key) => !FIELDS.includes(key))
  )
    throw invalid();
  if (Object.values(descriptors).some((entry) => !('value' in entry) || !entry.enumerable)) throw invalid();
  const value = /** @type {Record<string,unknown>} */ (input);
  if (
    value.version !== 1 ||
    typeof value.timestamp !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.timestamp)
  )
    throw invalid();
  if (!Number.isFinite(Date.parse(value.timestamp)) || new Date(value.timestamp).toISOString() !== value.timestamp)
    throw invalid();
  if (
    !TIERS.some((entry) => entry === value.tier) ||
    !SERVICES.some((entry) => entry === value.service) ||
    !OPERATIONS.some((entry) => entry === value.operation) ||
    !CODES.some((entry) => entry === value.code)
  )
    throw invalid();
  if (typeof value.runId !== 'string' || (value.runId !== 'startup' && !/^m0-[a-f0-9]{20}$/.test(value.runId)))
    throw invalid();
  if (!STATES.some((entry) => entry === value.containerStatus) || !HEALTH.some((entry) => entry === value.health))
    throw invalid();
  if (
    value.exitCode !== null &&
    (typeof value.exitCode !== 'number' ||
      !Number.isInteger(value.exitCode) ||
      value.exitCode < 0 ||
      value.exitCode > 255)
  )
    throw invalid();
  if (value.oomKilled !== null && typeof value.oomKilled !== 'boolean') throw invalid();
  // The complete validation above justifies this single conversion to the public contract.
  return /** @type {SafeDiagnostic} */ (Object.freeze({ ...value }));
}

/** Project an exception to a fixed code; never copy exception strings or arbitrary codes.
 * @param {unknown} error @returns {DiagnosticCode}
 */
function safeErrorCode(error) {
  const seen = new Set();
  for (let depth = 0; depth < 5 && error instanceof Error && !seen.has(error); depth++) {
    seen.add(error);
    if (error instanceof AssertionError) return 'ASSERTION_FAILED';
    if (error.name === 'AbortError') return 'CANCELLED';
    if (error.name === 'ReadinessTimeoutError') return 'TIMEOUT';
    if ('code' in error) {
      switch (error.code) {
        case 'ABORT_ERR':
          return 'CANCELLED';
        case 'ETIMEDOUT':
          return 'TIMEOUT';
        case 'ECONNREFUSED':
          return 'CONNECTION_REFUSED';
        case 'ECONNRESET':
          return 'CONNECTION_RESET';
        case 'ENOENT':
          return 'SPAWN_FAILED';
      }
    }
    error = error.cause;
  }
  return 'OPERATION_FAILED';
}

/** @param {string} directory */
function regularDirectory(directory) {
  if (
    !fs.lstatSync(directory).isDirectory() ||
    path.relative(path.resolve(directory), fs.realpathSync(directory)) !== ''
  )
    throw invalid();
}

/** @param {unknown} input @param {string} [directory] */
function writeRecord(input, directory = CI_DIRECTORY) {
  const record = validateRecord(input);
  fs.mkdirSync(directory, { recursive: true });
  regularDirectory(directory);
  const file = path.join(directory, 'record-' + randomUUID() + '.json');
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return file;
}

/** @param {string} tier @param {unknown} error @param {DiagnosticContext} [context]
 * @param {string} [directory] @param {Operation} [operation] */
function writeFailure(tier, error, context, directory = CI_DIRECTORY, operation = 'startup') {
  return writeRecord(
    {
      version: 1,
      timestamp: new Date().toISOString(),
      tier,
      runId: context?.runId ?? 'startup',
      service: 'runner',
      operation,
      code: safeErrorCode(error),
      containerStatus: 'unknown',
      health: 'unknown',
      exitCode: null,
      oomKilled: null,
    },
    directory,
  );
}

/** A Docker state is untrusted input: copy only validated scalar state, never Error/Health.Log.
 * @param {string} tier @param {string} runId @param {string} service
 * @param {unknown} state @param {Operation} operation @param {string} [directory] */
function writeContainerState(tier, runId, service, state, operation, directory = CI_DIRECTORY) {
  const available = state !== null && typeof state === 'object' && !Array.isArray(state);
  const value = available ? /** @type {Record<string,unknown>} */ (state) : {};
  return writeRecord(
    {
      version: 1,
      timestamp: new Date().toISOString(),
      tier,
      runId,
      service,
      operation,
      code: available ? 'CONTAINER_STATE' : 'STATE_UNAVAILABLE',
      containerStatus: STATES.some((entry) => entry === value.status) ? value.status : 'unknown',
      health: HEALTH.some((entry) => entry === value.health) ? value.health : 'unknown',
      exitCode:
        typeof value.exitCode === 'number' &&
        Number.isInteger(value.exitCode) &&
        value.exitCode >= 0 &&
        value.exitCode <= 255
          ? value.exitCode
          : null,
      oomKilled: typeof value.oomKilled === 'boolean' ? value.oomKilled : null,
    },
    directory,
  );
}

/** @param {string} directory @param {RegExp} names */
function readRecords(directory, names) {
  regularDirectory(directory);
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.length > 256) throw invalid();
  return entries
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      if (!entry.isFile() || !names.test(entry.name)) throw invalid();
      const file = path.join(directory, entry.name);
      const metadata = fs.lstatSync(file);
      if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > 4096) throw invalid();
      try {
        return validateRecord(JSON.parse(fs.readFileSync(file, 'utf8')));
      } catch {
        throw invalid();
      }
    });
}

/** Final upload-directory contract, including rejection of an added raw log.
 * @param {string} directory */
function verifyArtifactDirectory(directory) {
  const records = readRecords(directory, /^diagnostic-[1-9]\d{0,2}\.json$/);
  const names = new Set(fs.readdirSync(directory));
  if (!records.length || records.some((_, index) => !names.has(`diagnostic-${index + 1}.json`))) throw invalid();
  return records;
}

/** Validate every file, then create a new canonical upload snapshot. Never copy source bytes/names.
 * Unknown files, nested directories, links and oversized/malformed records fail the WHOLE upload.
 * @param {string} [source] @param {string} [temporary] */
function prepareArtifact(source = CI_DIRECTORY, temporary = process.env.RUNNER_TEMP ?? os.tmpdir()) {
  try {
    fs.lstatSync(source);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return { ready: false, files: 0 };
    throw invalid();
  }
  const records = readRecords(source, /^record-[a-f0-9-]{36}\.json$/);
  if (!records.length) return { ready: false, files: 0 };
  if (!path.isAbsolute(temporary) || /[\r\n]/.test(temporary)) throw invalid();
  regularDirectory(temporary);
  const workspaceRelative = path.relative(path.resolve(__dirname, '../..'), temporary);
  const sourceRelative = path.relative(path.resolve(source), temporary);
  for (const relative of [workspaceRelative, sourceRelative]) {
    if (!relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)))
      throw invalid();
  }
  const directory = fs.mkdtempSync(path.join(temporary, 'm0-ci-diagnostics-'));
  try {
    records.forEach((record, index) =>
      fs.writeFileSync(path.join(directory, `diagnostic-${index + 1}.json`), JSON.stringify(record, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
      }),
    );
    verifyArtifactDirectory(directory);
  } catch {
    if (
      path.dirname(path.resolve(directory)) !== path.resolve(temporary) ||
      !path.basename(directory).startsWith('m0-ci-diagnostics-')
    )
      throw invalid();
    fs.rmSync(directory, { recursive: true, force: true });
    throw invalid();
  }
  return { ready: true, directory, files: records.length };
}

if (require.main === module) {
  try {
    if (process.argv[2] !== 'prepare') throw invalid();
    const result = prepareArtifact();
    if (process.env.GITHUB_OUTPUT)
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `ready=${result.ready}\ndirectory=${result.directory ?? ''}\n`);
    console.log(
      result.ready
        ? 'Safe diagnostics contract PASS; canonical upload snapshot prepared.'
        : 'No safe diagnostics; artifact upload skipped.',
    );
  } catch {
    console.error('Safe diagnostics contract FAILED; artifact upload disabled.');
    process.exitCode = 1;
  }
}

module.exports = {
  CI_DIRECTORY,
  FIELDS,
  SERVICES,
  OPERATIONS,
  CODES,
  validateRecord,
  safeErrorCode,
  writeRecord,
  writeFailure,
  writeContainerState,
  prepareArtifact,
  verifyArtifactDirectory,
};
