// @ts-check
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { withEnvironment } = require('./environment.cjs');
const { assertOwnedDatabase } = require('./ownership.cjs');
const { withPostgres } = require('./readiness.cjs');
const { runOwnedMigrations } = require('./migrations.cjs');

/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Fixture */

/** The archive exists only in memory. Docker and pg_restore errors can include SQL or fixture values.
 * @param {Fixture} ctx @param {'dump'|'restore'} operation @param {Buffer} [input]
 * @returns {Promise<Buffer>}
 */
async function transfer(ctx, operation, input) {
  const restoring = operation === 'restore';
  await withPostgres(ctx.dsn, ctx.signal, (client) => assertOwnedDatabase(client, ctx.dsn, ctx.proofPath));
  const args = ['exec', ...(restoring ? ['-i'] : []), ctx.containers.postgres.id];
  args.push(
    ...(restoring
      ? ['pg_restore', '--exit-on-error', '--single-transaction']
      : ['pg_dump', '--format=custom', '--exclude-schema=codex_test_provenance']),
  );
  args.push('--no-owner', '--no-acl', '--username', ctx.dsn.user, '--dbname', ctx.dsn.database);
  return new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      args,
      { signal: ctx.signal, timeout: 30_000, windowsHide: true, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && /schema "public" already exists/.test(stderr.toString()))
          reject(new Error('DISPOSABLE_RESTORE_PUBLIC_EXISTS'));
        else if (error) reject(new Error(restoring ? 'DISPOSABLE_RESTORE_FAILED' : 'DISPOSABLE_DUMP_FAILED'));
        else resolve(stdout);
      },
    );
    child.stdin?.on('error', () => reject(new Error('DISPOSABLE_ARCHIVE_PIPE_FAILED')));
    child.stdin?.end(input);
  });
}

async function verifyRecoveryRestore() {
  const userId = randomUUID(),
    sessionId = randomUUID(),
    mailId = randomUUID();
  const address = userId + '@example.invalid';
  const reset = randomBytes(32).toString('hex');
  const digest = createHash('sha256').update(reset).digest('hex');
  const archive = await withEnvironment('integration', async (ctx) => {
    await runOwnedMigrations(ctx.signal, '0001');
    await withPostgres(ctx.dsn, ctx.signal, async (client) => {
      await assertOwnedDatabase(client, ctx.dsn, ctx.proofPath);
      const role = await client.query("INSERT INTO user_role(name,type) VALUES('Restored','user') RETURNING id");
      await client.query(
        'INSERT INTO "user"(id,email,name,surname,"roleId",verified,"tokenVersion") VALUES($1,$2,$3,$3,$4,true,7)',
        [userId, address, 'Restore', role.rows[0].id],
      );
      await client.query(
        'INSERT INTO auth_session(id,"userId","tokenVersion","expiresAt") VALUES($1,$2,7,now()+interval \'1 hour\')',
        [sessionId, userId],
      );
      await client.query(
        'INSERT INTO password_reset_token("tokenDigest","userId","expiresAt","tokenVersion") VALUES($1,$2,now()+interval \'1 hour\',7)',
        [digest, userId],
      );
      const template = await client.query(
        "INSERT INTO mail_template(name,subject) VALUES('reset-password','Restore') RETURNING id",
      );
      await client.query('INSERT INTO mail(id,"to",subject,variables,"templateId") VALUES($1,$2,$3,$4,$5)', [
        mailId,
        address,
        'Restore',
        { resetUrl: 'https://fixture.invalid/reset?token=' + reset },
        template.rows[0].id,
      ]);
    });
    return transfer(ctx, 'dump');
  });
  try {
    await withEnvironment('integration', async (ctx) => {
      // This tier supplies only PostgreSQL and Redis. No mail worker or SMTP endpoint is attached.
      await transfer(ctx, 'restore', archive);
      await runOwnedMigrations(ctx.signal);
      await runOwnedMigrations(ctx.signal);
      await withPostgres(ctx.dsn, ctx.signal, async (client) => {
        await assertOwnedDatabase(client, ctx.dsn, ctx.proofPath);
        const account = await client.query(
          'SELECT u."tokenVersion",s."revokedAt",r."isUsed" FROM "user" u JOIN auth_session s ON s."userId"=u.id JOIN password_reset_token r ON r."userId"=u.id WHERE u.id=$1 AND s.id=$2 AND r."tokenDigest"=$3',
          [userId, sessionId, digest],
        );
        assert.deepEqual(account.rows, [{ tokenVersion: 7, revokedAt: null, isUsed: false }]);
        const mail = await client.query('SELECT state,variables,subject,"errorMessage" FROM mail WHERE id=$1', [
          mailId,
        ]);
        assert.equal(mail.rows.length, 1);
        assert.equal(mail.rows[0].state, 'legacy_hold');
        assert.equal(mail.rows[0].subject, '');
        assert.equal(mail.rows[0].errorMessage, null);
        assert.equal(Object.keys(mail.rows[0].variables).length, 0);
        const effects = await client.query(
          'SELECT (SELECT count(*) FROM delivery_outbox)+(SELECT count(*) FROM mail_attempt) AS count',
        );
        assert.equal(Number(effects.rows[0].count), 0);
      });
    });
  } finally {
    archive.fill(0);
  }
  console.log(
    'Restore drill PASS: separate owned clusters, preserved epoch/session/recovery, scrubbed history, zero delivery intents.',
  );
}
module.exports = { verifyRecoveryRestore };
