// @ts-check
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { assertOwnedDatabase, parseTestDsn, readProof } = require('./ownership.cjs');
const { withPostgres } = require('./readiness.cjs');

/** Apply committed SQL only after proving disposable instance ownership. */
/** @param {AbortSignal} [signal] */
async function runOwnedMigrations(signal = new AbortController().signal) {
  const dsn = parseTestDsn();
  readProof(process.env.TEST_PROOF_FILE, dsn);
  await withPostgres({ ...dsn, connectionTimeoutMillis: 5000, query_timeout: 15_000 }, signal, async (client) => {
    await assertOwnedDatabase(client, dsn);
    const directory = path.resolve(__dirname, '../../drizzle/migrations');
    const journal = /** @type {{entries: Array<{tag: string, when: number}>}} */ (
      JSON.parse(readFileSync(path.join(directory, 'meta/_journal.json'), 'utf8'))
    );
    await client.query('CREATE SCHEMA IF NOT EXISTS drizzle');
    await client.query(
      'CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)',
    );
    const result = await client.query('SELECT hash FROM drizzle.__drizzle_migrations');
    const applied = new Set(result.rows.map((row) => String(row.hash)));
    for (const entry of journal.entries) {
      signal.throwIfAborted();
      const source = readFileSync(path.join(directory, `${entry.tag}.sql`), 'utf8');
      const hash = createHash('sha256').update(source).digest('hex');
      if (applied.has(hash)) continue;
      for (const statement of source
        .split('--> statement-breakpoint')
        .map((item) => item.trim())
        .filter(Boolean)) {
        signal.throwIfAborted();
        await client.query(statement);
      }
      await client.query('INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)', [
        hash,
        entry.when,
      ]);
    }
  });
}

module.exports = { runOwnedMigrations };
