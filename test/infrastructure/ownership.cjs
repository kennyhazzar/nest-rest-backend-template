// @ts-check
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const execute = promisify(execFile);
const OWNER_LABEL = 'io.codex.backend-template.owner';
const RUN_LABEL = 'io.codex.backend-template.run';
const NONCE_LABEL = 'io.codex.backend-template.nonce';
const ROLE_LABEL = 'io.codex.backend-template.role';
const OWNER = 'm0-disposable-harness';

/** @typedef {{host: string, port: number, user: string, password: string, database: string}} TestDsn */
/** @typedef {{version: 1, runId: string, nonce: string, containerId: string, systemIdentifier: string, host: string, port: number, user: string, database: string}} OwnershipProof */

/** @param {unknown} value @returns {Record<string, unknown>} */
function record(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Disposable database ownership: expected an object');
  }
  return /** @type {Record<string, unknown>} */ (value);
}

/** No shared-database fallback. @param {string | undefined} url @returns {TestDsn} */
function parseTestDsn(url = process.env.TEST_DATABASE_URL) {
  if (!url) throw new Error('TEST_DATABASE_URL is required; use the disposable infrastructure runner');
  const parsed = new URL(url);
  const port = Number(parsed.port);
  const user = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  const database = decodeURIComponent(parsed.pathname.slice(1));
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    parsed.hostname !== '127.0.0.1' ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    !/^m0_[a-f0-9]{20}$/.test(database) ||
    !/^m0_[a-f0-9]{12}$/.test(user) ||
    password.length < 24 ||
    parsed.search ||
    parsed.hash
  )
    throw new Error('Invalid disposable database configuration; shared or implicit endpoints are forbidden');
  return { host: parsed.hostname, port, user, password, database };
}

/** @param {TestDsn} dsn @param {unknown} raw @param {string | undefined} runId @returns {OwnershipProof} */
function validateProof(dsn, raw, runId) {
  const value = record(raw);
  if (
    value.version !== 1 ||
    typeof value.runId !== 'string' ||
    !/^m0-[a-f0-9]{20}$/.test(value.runId) ||
    value.runId !== runId ||
    typeof value.nonce !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.nonce) ||
    typeof value.containerId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.containerId) ||
    typeof value.systemIdentifier !== 'string' ||
    !/^\d{10,30}$/.test(value.systemIdentifier) ||
    value.host !== dsn.host ||
    value.port !== dsn.port ||
    value.user !== dsn.user ||
    value.database !== dsn.database
  )
    throw new Error('Disposable database ownership proof does not match this run and endpoint');
  return {
    version: 1,
    runId: value.runId,
    nonce: value.nonce,
    containerId: value.containerId,
    systemIdentifier: value.systemIdentifier,
    host: dsn.host,
    port: dsn.port,
    user: dsn.user,
    database: dsn.database,
  };
}

/** @param {string} nonce */
function nonceHash(nonce) {
  return createHash('sha256').update(nonce).digest('hex');
}

/** @param {OwnershipProof} proof @param {unknown} raw */
function validateDockerIdentity(proof, raw) {
  const value = record(raw);
  const labels = record(record(value.Config).Labels);
  const ports = record(record(value.NetworkSettings).Ports);
  const bindings = ports['5432/tcp'];
  if (
    value.Id !== proof.containerId ||
    record(value.State).Running !== true ||
    labels[OWNER_LABEL] !== OWNER ||
    labels[RUN_LABEL] !== proof.runId ||
    labels[NONCE_LABEL] !== nonceHash(proof.nonce) ||
    labels[ROLE_LABEL] !== 'postgres' ||
    !Array.isArray(bindings) ||
    bindings.length !== 1 ||
    record(bindings[0]).HostIp !== '127.0.0.1' ||
    record(bindings[0]).HostPort !== String(proof.port)
  )
    throw new Error('Docker identity/labels/port do not prove ownership of this database instance');
}

/** @param {OwnershipProof} proof @param {unknown} identity @param {unknown} marker */
function validateDatabaseIdentity(proof, identity, marker) {
  const actual = record(identity);
  const owner = record(marker);
  if (
    actual.database !== proof.database ||
    actual.user !== proof.user ||
    actual.system_identifier !== proof.systemIdentifier ||
    owner.run_id !== proof.runId ||
    owner.nonce !== proof.nonce ||
    owner.container_id !== proof.containerId ||
    owner.system_identifier !== proof.systemIdentifier
  )
    throw new Error('PostgreSQL system identity and ownership marker do not match this disposable run');
}

/** @param {string | undefined} proofPath @param {TestDsn} dsn */
function readProof(proofPath, dsn) {
  if (!proofPath) throw new Error('TEST_PROOF_FILE is required; refusing unproven database access');
  const raw = /** @type {unknown} */ (JSON.parse(readFileSync(proofPath, 'utf8')));
  return validateProof(dsn, raw, process.env.TEST_RUN_ID);
}

/** Bind AppModule's configuration to the same proven DB; a second, shared DSN is forbidden.
 * @param {TestDsn} dsn @param {unknown} raw
 */
function validateAppConfiguration(dsn, raw) {
  const config = record(raw);
  const database = record(config.database);
  if (
    database.host !== dsn.host ||
    database.port !== dsn.port ||
    database.username !== dsn.user ||
    database.password !== dsn.password ||
    database.db !== dsn.database ||
    database.ssl !== false ||
    record(config.host).environment !== 'test'
  )
    throw new Error('Application configuration does not target the proven disposable database');
}

/** @param {TestDsn} dsn */
function assertConfigurationMatchesDsn(dsn) {
  const filename = process.env.CONFIG_FILE;
  if (!filename || !path.isAbsolute(filename)) throw new Error('Runner-issued absolute CONFIG_FILE is required');
  validateAppConfiguration(dsn, /** @type {unknown} */ (JSON.parse(readFileSync(filename, 'utf8'))));
}

/** @param {string[]} args @param {number} [timeout] @param {AbortSignal} [signal] */
async function docker(args, timeout = 30_000, signal) {
  const result = await execute('docker', args, { timeout, signal, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return result.stdout.trim();
}

/** @param {OwnershipProof} proof @param {AbortSignal} [signal] */
async function inspectDatabaseContainer(proof, signal) {
  const raw = /** @type {unknown} */ (
    JSON.parse(await docker(['inspect', '--type', 'container', proof.containerId], 30000, signal))
  );
  if (!Array.isArray(raw) || raw.length !== 1) throw new Error('Owned database container was not found');
  validateDockerIdentity(proof, raw[0]);
}

/** Verify on the same connection that will execute cleanup/migrations. No writes here.
 * @param {import('pg').ClientBase} client @param {TestDsn} dsn @param {string | undefined} [proofPath] @param {AbortSignal} [signal]
 */
async function assertOwnedDatabase(client, dsn, proofPath = process.env.TEST_PROOF_FILE, signal) {
  const proof = readProof(proofPath, dsn);
  assertConfigurationMatchesDsn(dsn);
  await inspectDatabaseContainer(proof, signal);
  const identity = await client.query(
    'SELECT current_database() AS database, current_user AS user, system_identifier::text FROM pg_control_system()',
  );
  let marker;
  try {
    marker = await client.query(
      'SELECT run_id, nonce, container_id, system_identifier FROM codex_test_provenance.owner',
    );
  } catch {
    throw new Error('Disposable database ownership marker is missing; refusing destructive access');
  }
  if (identity.rows.length !== 1 || marker.rows.length !== 1) throw new Error('Invalid disposable database marker');
  validateDatabaseIdentity(proof, identity.rows[0], marker.rows[0]);
  return proof;
}

module.exports = {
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
  docker,
  assertOwnedDatabase,
  inspectDatabaseContainer,
  validateAppConfiguration,
  assertConfigurationMatchesDsn,
};
