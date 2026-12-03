// @ts-check
const path = require('node:path');
const { assertOwnedDatabase, parseTestDsn, readProof } = require('./ownership.cjs');
const { withPostgres } = require('./readiness.cjs');
const { runMigrations } = require('../../apps/backend/scripts/migration-executor.cjs');

/** @param {AbortSignal} [signal]
 * @param {string} [through]
 */
async function runOwnedMigrations(signal = new AbortController().signal, through) {
  const dsn = parseTestDsn();
  readProof(process.env.TEST_PROOF_FILE, dsn);
  await withPostgres({ ...dsn, connectionTimeoutMillis: 5000, query_timeout: 125000 }, signal, async (client) => {
    await assertOwnedDatabase(client, dsn);
    await runMigrations(client, {
      directory: path.resolve(__dirname, '../../drizzle/migrations'),
      database: dsn.database,
      signal,
      maintenance: true,
      through,
    });
  });
}
module.exports = { runOwnedMigrations };
