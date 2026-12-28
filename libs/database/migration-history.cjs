const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');

const LOCK = [1314018132, 1296648018];
const TRACK = 'drizzle.__drizzle_migrations';

/** @param {import('pg').Client} client
 * @param {readonly {when: number, hash: string}[]} programs
 */
async function readPrefix(client, programs) {
  const table = await client.query("SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present");
  if (!table.rows[0].present) return 0;
  const shape = await client.query(
    "SELECT array_agg(a.attname::text || ':' || format_type(a.atttypid,a.atttypmod) ORDER BY a.attnum) AS cols," +
      "bool_and(a.attnotnull) FILTER (WHERE a.attname IN ('id','hash')) AS mandatory, " +
      "EXISTS(SELECT FROM pg_constraint k JOIN pg_attribute p ON p.attrelid=k.conrelid AND p.attname='id' " +
      "WHERE k.conrelid='drizzle.__drizzle_migrations'::regclass AND k.contype='p' AND NOT k.condeferrable AND NOT k.condeferred AND k.conkey=ARRAY[p.attnum]) AS pk " +
      "FROM pg_attribute a WHERE a.attrelid='drizzle.__drizzle_migrations'::regclass AND a.attnum>0 AND NOT a.attisdropped",
  );
  if (
    !shape.rows[0].mandatory ||
    !shape.rows[0].pk ||
    JSON.stringify(shape.rows[0].cols) !== JSON.stringify(['id:integer', 'hash:text', 'created_at:bigint'])
  ) {
    throw new Error('MIGRATION_TRACKING_SHAPE_INVALID');
  }
  const { rows } = await client.query('SELECT id,hash,created_at FROM ' + TRACK + ' ORDER BY id');
  for (const [i, row] of rows.entries()) {
    const p = programs[i];
    if (!p || String(row.created_at) !== String(p.when) || row.hash !== p.hash)
      throw new Error('MIGRATION_HISTORY_INVALID');
  }
  return rows.length;
}

/** @param {import('pg').Client} client @param {AbortSignal} signal */
async function acquire(client, signal) {
  const until = performance.now() + 30_000;
  do {
    signal.throwIfAborted();
    const available = Math.ceil(until - performance.now());
    if (available < 250) {
      if (available > 0) await delay(available, undefined, { signal });
      break;
    }
    const res = await client.query({
      text: 'SELECT pg_try_advisory_lock($1::int,$2::int) AS locked',
      values: LOCK,
      query_timeout: Math.min(5000, available),
    });
    if (res.rows[0].locked) return;
    const remaining = until - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(250, remaining), undefined, { signal });
  } while (performance.now() < until);
  throw new Error('MIGRATION_BUSY');
}

/** @param {import('pg').Client} client */
async function release(client) {
  // All callers close the dedicated connection even if the server disconnected.
  await client.query('SELECT pg_advisory_unlock($1::int,$2::int)', LOCK).catch(() => undefined);
}

module.exports = { acquire, readPrefix, release, TRACK };
