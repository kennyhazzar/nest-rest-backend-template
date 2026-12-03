// Process barriers belong to the fixture. The production runner has no test-mode fault injection.
const path = require('node:path');
const { Client } = require('pg');
const { parseTestDsn, assertOwnedDatabase } = require('./ownership.cjs');
const { runMigrations } = require('../../apps/backend/scripts/migration-executor.cjs');

async function main() {
  const [barrier, through] = process.argv.slice(2);
  if (!process.send || !['before_tracking', 'before_commit', 'after_commit', 'none'].includes(barrier))
    throw new Error('INVALID_MIGRATION_FIXTURE');
  const dsn = parseTestDsn();
  const client = new Client({ ...dsn, connectionTimeoutMillis: 5000, query_timeout: 125000 });
  await client.connect();
  try {
    await assertOwnedDatabase(client, dsn);
    let inserted = false;
    const wrapped = new Proxy(client, {
      get(target, property) {
        if (property !== 'query') return Reflect.get(target, property);
        return async (...args) => {
          const command = typeof args[0] === 'string' ? args[0] : '';
          const tracking = command.startsWith('INSERT INTO drizzle.__drizzle_migrations ');
          const waitForTermination = async () => {
            process.send?.({ stage: barrier });
            await new Promise((resolve) => process.once('message', resolve));
          };
          if (tracking && barrier === 'before_tracking') await waitForTermination();
          const result = await Reflect.apply(target.query, target, args);
          if (tracking) inserted = true;
          if (
            (tracking && barrier === 'before_commit') ||
            (inserted && command === 'COMMIT' && barrier === 'after_commit')
          )
            await waitForTermination();
          return result;
        };
      },
    });
    await runMigrations(wrapped, {
      directory: path.resolve(__dirname, '../../drizzle/migrations'),
      database: dsn.database,
      signal: new AbortController().signal,
      maintenance: true,
      through,
    });
  } finally {
    await client.end();
  }
}
main().catch((error) => {
  const code =
    error instanceof Error && /^(MIGRATION_[A-Z_]+|HISTORY_SCHEMA_MISMATCH [\w.-]+)$/.test(error.message)
      ? error.message
      : 'MIGRATION_CHILD_FAILED';
  process.send?.({ error: code });
  process.exitCode = 1;
});
