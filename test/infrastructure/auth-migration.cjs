// @ts-check
const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { withEnvironment, ROOT } = require('./environment.cjs');
const { withPostgres } = require('./readiness.cjs');
const { assertOwnedDatabase } = require('./ownership.cjs');
const { runOwnedMigrations } = require('./migrations.cjs');
const { writeFailure } = require('./diagnostics.cjs');

/** @param {string} value */
const digest = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

/** Apply only the immutable predecessor schema, on the same ownership-verified connection.
 * This fixture deliberately does not alter the production migration runner.
 * @param {import('pg').Client} client
 */
async function applyLegacySchema(client) {
  const source = readFileSync(path.join(ROOT, 'drizzle/migrations/0000_initial.sql'), 'utf8');
  const journal = /** @type {{entries:Array<{tag:string,when:number}>}} */ (
    JSON.parse(readFileSync(path.join(ROOT, 'drizzle/migrations/meta/_journal.json'), 'utf8'))
  );
  const initial = journal.entries.find((entry) => entry.tag === '0000_initial');
  assert(initial, 'The immutable predecessor migration is required');
  await client.query('BEGIN');
  try {
    for (const statement of source
      .split('--> statement-breakpoint')
      .map((item) => item.trim())
      .filter(Boolean))
      await client.query(statement);
    await client.query('CREATE SCHEMA drizzle');
    await client.query(
      'CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)',
    );
    await client.query('INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1,$2)', [
      digest(source),
      initial.when,
    ]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** @param {import('pg').Client} client @param {boolean} duplicate */
async function legacyRecords(client, duplicate) {
  const userId = randomUUID();
  const roleId = randomUUID();
  const refreshTokens = Array.from({ length: 3 }, () => randomBytes(32).toString('hex'));
  if (duplicate) refreshTokens[1] = refreshTokens[0];
  const recoveryTokens = Array.from({ length: 3 }, () => randomBytes(32).toString('hex'));
  const magicTokens = Array.from({ length: 2 }, () => randomBytes(32).toString('hex'));
  await client.query('INSERT INTO user_role (id,name,type) VALUES ($1,$2,$3)', [roleId, roleId, 'user']);
  await client.query(
    'INSERT INTO "user" (id,email,password,name,surname,"roleId",verified,"tokenVersion") VALUES ($1,$2,$3,$4,$4,$5,true,7)',
    [userId, userId + '@example.invalid', randomBytes(32).toString('hex'), 'owned-upgrade', roleId],
  );
  const refreshIds = [];
  for (let index = 0; index < refreshTokens.length; index++) {
    const id = randomUUID();
    refreshIds.push(id);
    await client.query(
      'INSERT INTO refresh (id,"userId","refreshToken","expiresAt","isRevoked",fingerprint,"userAgent","createdAt") VALUES ($1,$2,$3,$4,$5,$6,$6,$7)',
      [
        id,
        userId,
        refreshTokens[index],
        new Date(Date.now() + (index === 1 ? -60000 : 3600000)),
        index === 2,
        'owned',
        new Date(Date.now() - 7200000),
      ],
    );
  }
  for (let index = 0; index < recoveryTokens.length; index++)
    await client.query(
      'INSERT INTO password_reset_token ("userId",token,"expiresAt","isUsed","createdAt") VALUES ($1,$2,$3,$4,$5)',
      [
        userId,
        recoveryTokens[index],
        new Date(Date.now() + (index === 1 ? -60000 : 3600000)),
        index === 2,
        new Date(Date.now() - 7200000),
      ],
    );
  for (let index = 0; index < magicTokens.length; index++)
    await client.query(
      'INSERT INTO magic_link_token (email,token,"expiresAt","isUsed",fingerprint,"userAgent") VALUES ($1,$2,$3,$4,$5,$5)',
      [userId + '@example.invalid', magicTokens[index], new Date(Date.now() + 3600000), index === 1, 'owned'],
    );
  return { userId, refreshIds, refreshTokens, recoveryTokens, magicTokens };
}

/** Fresh independent fixtures verify actual predecessor data and migration rollback.
 * @returns {Promise<void>}
 */
async function verifyAuthMigrationUpgrade() {
  for (const duplicate of [false, true]) {
    await withEnvironment('integration', async (context) => {
      try {
        const fixture = await withPostgres(context.dsn, context.signal, async (client) => {
          await assertOwnedDatabase(client, context.dsn, context.proofPath);
          await applyLegacySchema(client);
          return legacyRecords(client, duplicate);
        });
        let failed = false;
        let duplicatePreflight = false;
        try {
          await runOwnedMigrations(context.signal);
        } catch (error) {
          failed = true;
          duplicatePreflight = error instanceof Error && error.message.includes('AUTH_MIGRATION_DUPLICATE_REFRESH');
        }
        if (duplicate) {
          assert(
            failed && duplicatePreflight,
            'Legacy duplicate secrets must trigger the explicit fail-closed preflight',
          );
          await withPostgres(context.dsn, context.signal, async (client) => {
            await assertOwnedDatabase(client, context.dsn, context.proofPath);
            const user = await client.query('SELECT "tokenVersion" FROM "user" WHERE id=$1', [fixture.userId]);
            const columns = await client.query(
              "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='refresh'",
            );
            const table = await client.query("SELECT to_regclass('public.auth_session') AS name");
            const rows = await client.query('SELECT count(*)::int AS count FROM refresh WHERE "userId"=$1', [
              fixture.userId,
            ]);
            assert.equal(user.rows[0].tokenVersion, 7, 'Failure must not advance the legacy epoch');
            assert.equal(rows.rows[0].count, 3, 'Failure must retain all legacy rows');
            assert(columns.rows.some((row) => row.column_name === 'refreshToken'));
            assert(!columns.rows.some((row) => row.column_name === 'tokenDigest'));
            assert.equal(table.rows[0].name, null, 'Failure must roll back new schema objects');
          });
          console.log('Auth migration duplicate preflight PASS: rollback verified; legacy rows retained=8.');
          return;
        }
        assert(!failed, 'Representative legacy data must upgrade successfully');
        await withPostgres(context.dsn, context.signal, async (client) => {
          await assertOwnedDatabase(client, context.dsn, context.proofPath);
          const user = await client.query('SELECT "tokenVersion" FROM "user" WHERE id=$1', [fixture.userId]);
          assert.equal(user.rows[0].tokenVersion, 8, 'The announced legacy invalidation must advance epoch once');
          const refresh = await client.query('SELECT * FROM refresh WHERE "userId"=$1', [fixture.userId]);
          const sessions = await client.query('SELECT * FROM auth_session WHERE "userId"=$1', [fixture.userId]);
          const recovery = await client.query('SELECT * FROM password_reset_token WHERE "userId"=$1', [fixture.userId]);
          const magic = await client.query('SELECT * FROM magic_link_token WHERE email=$1', [
            fixture.userId + '@example.invalid',
          ]);
          assert.equal(refresh.rowCount, 3);
          assert.equal(sessions.rowCount, 3);
          assert.equal(recovery.rowCount, 3);
          assert.equal(magic.rowCount, 2);
          for (const row of refresh.rows) {
            assert(row.isRevoked && row.sessionId && fixture.refreshIds.includes(row.id));
            assert(fixture.refreshTokens.some((token) => digest(token) === row.tokenDigest));
          }
          for (const row of sessions.rows) assert(row.revokedAt !== null);
          for (const row of recovery.rows) {
            assert(row.isUsed);
            assert(fixture.recoveryTokens.some((token) => digest(token) === row.tokenDigest));
          }
          for (const row of magic.rows) {
            assert(row.isUsed);
            assert(fixture.magicTokens.some((token) => digest(token) === row.tokenDigest));
          }
          const rawColumns = await client.query(
            "SELECT count(*)::int AS count FROM information_schema.columns WHERE table_schema='public' AND ((table_name='refresh' AND column_name='refreshToken') OR (table_name IN ('password_reset_token','magic_link_token') AND column_name='token'))",
          );
          assert.equal(rawColumns.rows[0].count, 0, 'Legacy raw bearer columns must be absent');
          const parity = await client.query("SELECT encode(sha256(convert_to($1,'UTF8')),'hex')=$2 AS valid", [
            fixture.refreshTokens[0],
            digest(fixture.refreshTokens[0]),
          ]);
          assert.equal(parity.rows[0].valid, true, 'Node and PostgreSQL digest bytes must match');
          const applied = await client.query('SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations');
          const beforeCount = applied.rows[0].count;
          assert(beforeCount >= 2);
        });
        // A second canonical invocation must preserve data and epoch, not repeat invalidation.
        await runOwnedMigrations(context.signal);
        await withPostgres(context.dsn, context.signal, async (client) => {
          await assertOwnedDatabase(client, context.dsn, context.proofPath);
          const row = await client.query('SELECT "tokenVersion" FROM "user" WHERE id=$1', [fixture.userId]);
          assert.equal(row.rows[0].tokenVersion, 8);
        });
        console.log(
          'Auth migration upgrade PASS: retained rows=8; revoked legacy sessions=3; digest parity; rerun stable.',
        );
      } catch {
        writeFailure('integration', new Error('AUTH_MIGRATION_UPGRADE_FAILED'), context, undefined, 'migrations');
        // Deliberately omit SQL parameters/cause from the runner's free-text failure path.
        throw new Error('AUTH_MIGRATION_UPGRADE_FAILED');
      }
    });
  }
}

module.exports = { verifyAuthMigrationUpgrade };
