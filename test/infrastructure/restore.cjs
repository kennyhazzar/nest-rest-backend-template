// @ts-check
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { withEnvironment } = require('./environment.cjs');
const {
  assertOwnedDatabase,
  readProof,
  assertConfigurationMatchesDsn,
  inspectDatabaseContainer,
} = require('./ownership.cjs');
const { withPostgres } = require('./readiness.cjs');
const { runOwnedMigrations } = require('./migrations.cjs');

/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Fixture */

// Keep the verified cut separate from the mutable buffer passed between fixtures.
/** @type {WeakMap<Buffer,string>} */
const digests = new WeakMap();
/** @param {Buffer} bytes */
const checksum = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The archive exists only in memory. Docker and pg_restore errors can include SQL or fixture values.
 * @param {Fixture} ctx @param {'dump'|'restore'} operation @param {Buffer} [input] @param {string} [role]
 * @returns {Promise<Buffer>}
 */
async function transfer(ctx, operation, input, role) {
  const restoring = operation === 'restore';
  ctx.signal.throwIfAborted();
  const proof = readProof(ctx.proofPath, ctx.dsn);
  assertConfigurationMatchesDsn(ctx.dsn);
  if (proof.containerId !== ctx.containers.postgres.id || proof.nonce !== ctx.nonce || proof.runId !== ctx.runId)
    throw new Error('DISPOSABLE_TARGET_MISMATCH');
  if (role && (!restoring || !/^migrator_[a-f0-9]{10}$/.test(role))) throw new Error('DISPOSABLE_ROLE_INVALID');
  await inspectDatabaseContainer(proof);
  const approved = await withPostgres(ctx.dsn, ctx.signal, (client) =>
    assertOwnedDatabase(client, ctx.dsn, ctx.proofPath, ctx.signal),
  );
  if (approved.containerId !== proof.containerId || approved.systemIdentifier !== proof.systemIdentifier)
    throw new Error('DISPOSABLE_TARGET_REPLACED');
  ctx.signal.throwIfAborted();
  const args = ['exec', ...(restoring ? ['-i'] : []), approved.containerId];
  args.push(
    ...(restoring
      ? ['pg_restore', '--exit-on-error', '--single-transaction']
      : ['pg_dump', '--format=custom', '--exclude-schema=codex_test_provenance']),
  );
  args.push('--no-owner', '--no-acl', '--username', ctx.dsn.user, '--dbname', ctx.dsn.database);
  if (role) args.push('--role', role);
  if (restoring && (!input || digests.get(input) !== checksum(input))) throw new Error('DISPOSABLE_ARCHIVE_MISMATCH');
  const result = await archivePipe(spawn('docker', args, { windowsHide: true }), ctx.signal, input);
  if (!restoring) digests.set(result, checksum(result));
  return result;
}

/** Wait for the process and every pipe even after abort, timeout or EPIPE. Never log the archive.
 * @param {import('node:child_process').ChildProcessWithoutNullStreams} child
 * @param {AbortSignal} signal @param {Buffer} [input] @param {number} [timeoutMs] @returns {Promise<Buffer>} */
function archivePipe(child, signal, input, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let failed = false;
    let length = 0;
    /** @type {Buffer[]} */
    const chunks = [];
    /** @type {NodeJS.Timeout | undefined} */
    let force;
    const abort = () => {
      failed = true;
      child.stdin.destroy();
      if (force || child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 1000);
    };
    const timer = setTimeout(abort, timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', () => {
      failed = true;
    });
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.on('error', abort);
    child.stderr.resume();
    child.stdout.on('data', (chunk) => {
      length += chunk.length;
      if (failed || length > 8 * 1024 * 1024) {
        chunk.fill(0);
        abort();
        return;
      }
      chunks.push(chunk);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      clearTimeout(force);
      signal.removeEventListener('abort', abort);
      if (failed || signal.aborted || code !== 0 || (!input && !length) || (input && !child.stdin.writableFinished)) {
        reject(new Error(input ? 'DISPOSABLE_RESTORE_FAILED' : 'DISPOSABLE_DUMP_FAILED'));
      } else resolve(Buffer.concat(chunks));
      for (const chunk of chunks) chunk.fill(0);
    });
    if (signal.aborted) abort();
    else child.stdin.end(input);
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
module.exports = { verifyRecoveryRestore, transfer, archivePipe };
