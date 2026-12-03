const { createHash } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const { legacyPrograms } = require('./migration-registry.cjs');
const { verifyCatalog } = require('./migration-catalog.cjs');
const { convertLegacy } = require('./migration-conversion.cjs');

const LOCK = [1314018132, 1296648018];
const TRACK = 'drizzle.__drizzle_migrations';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Drizzle breakpoint-delimited SQL. Only the two immutable legacy files have an envelope adapter. */
function loadPrograms(directory) {
  const { entries, version, dialect } = JSON.parse(readFileSync(path.join(directory, 'meta/_journal.json'), 'utf8'));
  if (version !== '7' || dialect !== 'postgresql' || !Array.isArray(entries) || entries.length < legacyPrograms.length)
    throw new Error('MIGRATION_JOURNAL_INVALID');
  const files = readdirSync(directory)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  const identities = new Set();
  const hashes = new Set();
  const programs = entries.map((entry, idx) => {
    const prefix = String(idx).padStart(4, '0');
    if (
      entry.idx !== idx ||
      entry.version !== version ||
      entry.breakpoints !== true ||
      typeof entry.tag !== 'string' ||
      !/^\d{4}_[a-z0-9_]+$/.test(entry.tag) ||
      !entry.tag.startsWith(prefix + '_') ||
      !Number.isSafeInteger(entry.when) ||
      entry.when <= 0 ||
      identities.has(entry.when) ||
      files[idx] !== entry.tag + '.sql'
    )
      throw new Error('MIGRATION_JOURNAL_INVALID');
    identities.add(entry.when);
    const bytes = readFileSync(path.join(directory, entry.tag + '.sql'));
    const hash = sha256(bytes);
    if (hashes.has(hash)) throw new Error('MIGRATION_JOURNAL_DUPLICATE_HASH');
    hashes.add(hash);
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    let statements = source
      .split('--> statement-breakpoint')
      .map((part) => part.trim())
      .filter(Boolean);
    if (!statements.length) throw new Error('MIGRATION_PROGRAM_EMPTY');
    const legacy = legacyPrograms[idx];
    if (legacy) {
      if (
        legacy.idx !== idx ||
        legacy.tag !== entry.tag ||
        legacy.when !== entry.when ||
        legacy.sha256 !== hash ||
        legacy.chunkCount !== statements.length
      )
        throw new Error('MIGRATION_LEGACY_CHECKSUM_MISMATCH');
      statements = statements.slice(legacy.executeInclusive[0], legacy.executeInclusive[1] + 1);
    }
    const snapshot = JSON.parse(readFileSync(path.join(directory, 'meta', prefix + '_snapshot.json'), 'utf8'));
    if (snapshot.version !== version || snapshot.dialect !== dialect || !snapshot.tables || !snapshot.enums)
      throw new Error('MIGRATION_SNAPSHOT_INVALID');
    return { idx, tag: entry.tag, when: entry.when, hash, statements, snapshot, legacy: Boolean(legacy) };
  });
  if (files.length !== programs.length) throw new Error('MIGRATION_JOURNAL_INVALID');
  return programs;
}

async function transaction(client, work) {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='120s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout='30s'");
    await client.query('SET LOCAL search_path TO public, pg_catalog, pg_temp');
    await work();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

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

/** Use one dedicated connection for ownership, schema inspection, migration and tracking.
 * @param {import('pg').Client} client
 * @param {{directory:string,database:string,signal:AbortSignal,through?:string,maintenance?:boolean,captchaMap?:ReturnType<typeof import('./migration-conversion.cjs').loadMapping>}} options
 */
async function executeMigrations(client, options) {
  const programs = loadPrograms(options.directory);
  const target =
    options.through === undefined
      ? programs.length
      : programs.findIndex((p) => p.tag === options.through || String(p.idx).padStart(4, '0') === options.through) + 1;
  if (!target) throw new Error('MIGRATION_TARGET_UNKNOWN');
  const {
    rows: [db],
  } = await client.query(
    "SELECT current_database() AS name, NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off' AS writable",
  );
  if (db.name !== options.database || !db.writable) throw new Error('MIGRATION_DATABASE_MISMATCH');
  await acquire(client, options.signal);
  try {
    const before = await readPrefix(client, programs);
    if (before > target) throw new Error('MIGRATION_TARGET_BEHIND_HISTORY');
    await verifyCatalog(client, programs, before);
    if (before === target) return;
    const fresh = before === 0;
    for (const program of programs.slice(before, target)) {
      options.signal.throwIfAborted();
      if (program.idx === 1 && !fresh && !options.maintenance) throw new Error('MIGRATION_MAINTENANCE_REQUIRED');
      if (program.idx === 2 && !fresh && !options.maintenance) throw new Error('MIGRATION_MAINTENANCE_REQUIRED');
      if (program.idx === 3) await convertLegacy(client, options, transaction);
      await transaction(client, async () => {
        if (program.idx === 0) {
          await client.query('CREATE SCHEMA IF NOT EXISTS drizzle');
          await client.query(
            'CREATE TABLE IF NOT EXISTS ' + TRACK + ' (id serial PRIMARY KEY,hash text NOT NULL,created_at bigint)',
          );
        }
        if (program.idx === 2)
          await client.query("SELECT set_config('m3.fresh_install',$1,true)", [fresh ? 'on' : 'off']);
        // PostgreSQL forbids transaction termination and top-level-only commands in a function.
        // This is a server-enforced execution boundary for all forward migrations, including DO bodies.
        if (!program.legacy)
          await client.query(
            'CREATE OR REPLACE FUNCTION pg_temp.m3_execute(statement text) RETURNS void LANGUAGE plpgsql ' +
              'AS $body$ BEGIN EXECUTE statement; END $body$',
          );
        for (const statement of program.statements) {
          options.signal.throwIfAborted();
          if (program.legacy) await client.query(statement);
          else await client.query('SELECT pg_temp.m3_execute($1::text)', [statement]);
        }
        await verifyCatalog(client, programs, program.idx + 1);
        options.signal.throwIfAborted();
        await client.query('INSERT INTO ' + TRACK + ' (hash,created_at) VALUES ($1,$2)', [program.hash, program.when]);
      });
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1::int,$2::int)', LOCK).catch(() => undefined);
  }
}
/** @param {import('pg').Client} client @param {Parameters<typeof executeMigrations>[1]} options */
async function runMigrations(client, options) {
  try {
    await executeMigrations(client, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === 'Query read timeout') throw new Error('MIGRATION_QUERY_TIMEOUT');
    if (options.signal.aborted) throw new Error('MIGRATION_ABORTED');
    if (
      /^(?:MIGRATION_[A-Z_]+|M3_UPGRADE_[A-Z_]+|AUTH_MIGRATION_DUPLICATE_REFRESH|HISTORY_SCHEMA_MISMATCH [A-Za-z0-9_.-]+)$/.test(
        message,
      )
    ) {
      throw new Error(message);
    }
    // Error details from a database driver may include parameter values or rows.
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    throw new Error(
      typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code) ? 'MIGRATION_SQL_' + code : 'MIGRATION_FAILED',
    );
  }
}
module.exports = { loadPrograms, runMigrations };
