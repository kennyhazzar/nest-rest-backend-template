const assert = require('node:assert/strict');
const path = require('node:path');
const { fork } = require('node:child_process');
const { randomUUID, randomBytes } = require('node:crypto');
const { mkdtempSync, cpSync, writeFileSync, readFileSync } = require('node:fs');
const { withEnvironment, runNode, ROOT } = require('./environment.cjs');
const { withPostgres } = require('./readiness.cjs');
const { assertOwnedDatabase } = require('./ownership.cjs');
const { runOwnedMigrations } = require('./migrations.cjs');
const { runMigrations } = require('../../apps/backend/scripts/migration-executor.cjs');
const DIR = path.join(ROOT, 'drizzle/migrations');

function runChild(ctx, barrier, through) {
  return new Promise((resolve, reject) => {
    const args = through ? [barrier, through] : [barrier];
    const child = fork(path.join(__dirname, 'm3-migration-child.cjs'), args, {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      cwd: ROOT,
      env: ctx.env,
    });
    ctx.children.push(child);
    let reached = false,
      errorCode = '';
    const timeout = setTimeout(() => {
      errorCode = 'MIGRATION_CHILD_TIMEOUT';
      child.kill('SIGKILL');
    }, 55000);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if ('stage' in msg && msg.stage === barrier) {
        reached = true;
        child.kill('SIGKILL');
      }
      if ('error' in msg && typeof msg.error === 'string') errorCode = msg.error;
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      if (!errorCode && (barrier === 'none' ? code === 0 : reached && (signal || code !== 0))) resolve(undefined);
      else reject(new Error(errorCode || 'MIGRATION_CHILD_EXIT'));
    });
  });
}
async function owner(ctx, work) {
  return withPostgres(
    { ...ctx.dsn, connectionTimeoutMillis: 5000, query_timeout: 125000 },
    ctx.signal,
    async (client) => {
      await assertOwnedDatabase(client, ctx.dsn, ctx.proofPath);
      return work(client);
    },
  );
}
function nextMigrationDirectory(ctx) {
  // The existing environment runner owns and cleans this entire private temporary directory.
  const copy = mkdtempSync(path.join(ctx.tempDir, 'migration-format-'));
  cpSync(DIR, copy, { recursive: true });
  const journalPath = path.join(copy, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
  journal.entries.push({
    idx: 4,
    version: '7',
    tag: '0004_transaction_contract',
    when: 1796256000002,
    breakpoints: true,
  });
  writeFileSync(journalPath, JSON.stringify(journal));
  cpSync(path.join(copy, 'meta/0003_snapshot.json'), path.join(copy, 'meta/0004_snapshot.json'));
  return copy;
}

async function constraintSemantics() {
  await withEnvironment('integration', async (ctx) => {
    await runOwnedMigrations(ctx.signal, '0001');
    await owner(ctx, async (client) => {
      async function rejectChange(
        change,
        restore,
        reason,
        expectedRows,
        tryNext = () => runOwnedMigrations(ctx.signal),
      ) {
        await client.query(change);
        await assert.rejects(tryNext(), { message: reason });
        assert.equal(
          (await client.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n,
          expectedRows,
        );
        await client.query(restore);
        await runOwnedMigrations(ctx.signal, String(expectedRows - 1).padStart(4, '0'));
      }
      const roleUnique =
        'ALTER TABLE user_role DROP CONSTRAINT user_role_name_unique, ADD CONSTRAINT user_role_name_unique UNIQUE(name)';
      await rejectChange(
        roleUnique + ' DEFERRABLE INITIALLY IMMEDIATE',
        roleUnique,
        'HISTORY_SCHEMA_MISMATCH user_role_name_unique',
        2,
      );
      const userRoleFk = 'ALTER TABLE "user" ALTER CONSTRAINT "user_roleId_user_role_id_fk" ';
      await rejectChange(
        userRoleFk + 'DEFERRABLE INITIALLY DEFERRED',
        userRoleFk + 'NOT DEFERRABLE',
        'HISTORY_SCHEMA_MISMATCH user_roleId_user_role_id_fk',
        2,
      );
      const accessLogPk =
        'ALTER TABLE access_log DROP CONSTRAINT access_log_pkey, ADD CONSTRAINT access_log_pkey PRIMARY KEY(id)';
      await rejectChange(
        accessLogPk + ' DEFERRABLE',
        accessLogPk,
        'HISTORY_SCHEMA_MISMATCH public.access_log.primaryKey',
        2,
      );
      const trackingPk =
        'ALTER TABLE drizzle.__drizzle_migrations DROP CONSTRAINT __drizzle_migrations_pkey, ADD CONSTRAINT __drizzle_migrations_pkey PRIMARY KEY(id)';
      await rejectChange(trackingPk + ' DEFERRABLE', trackingPk, 'MIGRATION_TRACKING_SHAPE_INVALID', 2);
      const refreshIndex =
        'DROP INDEX "UQ_refresh_digest"; CREATE UNIQUE INDEX "UQ_refresh_digest" ON refresh("tokenDigest")';
      await rejectChange(
        refreshIndex + ' NULLS NOT DISTINCT',
        refreshIndex,
        'HISTORY_SCHEMA_MISMATCH UQ_refresh_digest',
        2,
      );
      assert.equal((await client.query("SELECT to_regclass('drizzle.__m3_upgrade') AS marker")).rows[0].marker, null);
      await runOwnedMigrations(ctx.signal);
      const directory = nextMigrationDirectory(ctx);
      writeFileSync(path.join(directory, '0004_transaction_contract.sql'), 'CREATE TABLE m3_future_probe(id integer);');
      const tryNext = () =>
        runMigrations(client, { directory, database: ctx.dsn.database, signal: ctx.signal, maintenance: true });
      const templateUnique =
        'ALTER TABLE mail_template DROP CONSTRAINT "mail_template_systemKey_unique", ADD CONSTRAINT "mail_template_systemKey_unique" UNIQUE ';
      await rejectChange(
        templateUnique + 'NULLS NOT DISTINCT ("systemKey")',
        templateUnique + '("systemKey")',
        'HISTORY_SCHEMA_MISMATCH mail_template_systemKey_unique',
        4,
        tryNext,
      );
      assert.equal((await client.query("SELECT to_regclass('public.m3_future_probe') AS marker")).rows[0].marker, null);
      // The reference contract may intentionally require NULLS NOT DISTINCT in a later project.
      // Exercise both directions using only the disposable projection of the snapshot.
      const snapshotPath = path.join(directory, 'meta/0003_snapshot.json');
      const original = readFileSync(snapshotPath);
      const snapshot = JSON.parse(original.toString('utf8'));
      snapshot.tables['public.mail_template'].uniqueConstraints.mail_template_systemKey_unique.nullsNotDistinct = true;
      writeFileSync(snapshotPath, JSON.stringify(snapshot));
      const verifyReference = () =>
        runMigrations(client, { directory, database: ctx.dsn.database, signal: ctx.signal, through: '0003' });
      await assert.rejects(verifyReference(), { message: 'HISTORY_SCHEMA_MISMATCH mail_template_systemKey_unique' });
      await client.query(templateUnique + 'NULLS NOT DISTINCT ("systemKey")');
      await verifyReference();
      await client.query(templateUnique + '("systemKey")');
      writeFileSync(snapshotPath, original);
      await tryNext();
      assert.equal((await client.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n, 5);
      assert.equal(
        (await client.query("SELECT to_regclass('public.m3_future_probe') IS NOT NULL AS applied")).rows[0].applied,
        true,
      );
    });
  });
}
async function protocol() {
  await constraintSemantics();
  await withEnvironment('integration', async (ctx) => {
    await owner(ctx, async (client) => {
      assert.equal((await client.query("SELECT to_regclass('public.refresh') AS object")).rows[0].object, null);
    });
    await runNode([path.join(ROOT, 'apps/backend/scripts/migrate.cjs')], ctx.env, 120000, ctx.children, ctx.signal);
    await runOwnedMigrations(ctx.signal);
    await owner(ctx, async (client) => {
      assert.equal((await client.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n, 4);
      assert.equal((await client.query('SELECT mode FROM template_seed_state WHERE id')).rows[0].mode, 'fresh_pending');
    });
  });
  await withEnvironment('integration', async (ctx) => {
    for (const point of ['before_tracking', 'before_commit']) {
      await runChild(ctx, point, '0000');
      await owner(ctx, async (client) => {
        const r = await client.query(
          "SELECT to_regclass('public.refresh') AS object,to_regclass('drizzle.__drizzle_migrations') AS history",
        );
        assert.deepEqual(r.rows[0], { object: null, history: null });
      });
    }
    await runChild(ctx, 'after_commit', '0000');
    await owner(ctx, async (c) =>
      assert.equal((await c.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n, 1),
    );
    await Promise.all([runChild(ctx, 'none'), runChild(ctx, 'none')]);
    await owner(ctx, async (c) => {
      const hashes = await c.query('SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id');
      assert.equal(hashes.rowCount, 4);
      const old = hashes.rows[0];
      await c.query("UPDATE drizzle.__drizzle_migrations SET hash='invalid' WHERE created_at=$1", [old.created_at]);
      await assert.rejects(runOwnedMigrations(ctx.signal), /MIGRATION_HISTORY_INVALID/);
      await c.query('UPDATE drizzle.__drizzle_migrations SET hash=$1 WHERE created_at=$2', [old.hash, old.created_at]);
      await c.query('SELECT pg_advisory_lock(1314018132,1296648018)');
      const start = performance.now();
      try {
        await assert.rejects(runChild(ctx, 'none'), /MIGRATION_BUSY/);
      } finally {
        await c.query('SELECT pg_advisory_unlock(1314018132,1296648018)');
      }
      assert(performance.now() - start >= 29000 && performance.now() - start < 55000);
    });
    const copy = nextMigrationDirectory(ctx);
    for (const statement of ['SELECT 1/0;', 'COMMIT;', 'VACUUM;']) {
      writeFileSync(
        path.join(copy, '0004_transaction_contract.sql'),
        'CREATE TABLE m3_rollback_probe(id integer);\n--> statement-breakpoint\n' + statement,
      );
      await owner(ctx, async (c) => {
        await assert.rejects(
          runMigrations(c, { directory: copy, database: ctx.dsn.database, signal: ctx.signal, maintenance: true }),
        );
        assert.equal((await c.query("SELECT to_regclass('public.m3_rollback_probe') AS obj")).rows[0].obj, null);
        assert.equal((await c.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n, 4);
      });
    }
    const initial = path.join(copy, '0000_initial.sql');
    writeFileSync(initial, readFileSync(initial, 'utf8') + '\n-- changed bytes for the isolated contract test');
    await owner(ctx, (c) =>
      assert.rejects(
        runMigrations(c, { directory: copy, database: ctx.dsn.database, signal: ctx.signal }),
        /LEGACY_CHECKSUM/,
      ),
    );
  });
  await withEnvironment('integration', async (ctx) => {
    await runOwnedMigrations(ctx.signal, '0000');
    await owner(ctx, async (c) => {
      // Re-create the existing legacy operational outcome using its immutable, explicit transaction.
      const legacy = readFileSync(path.join(DIR, '0001_auth_sessions.sql'), 'utf8');
      await c.query(legacy);
      await assert.rejects(runOwnedMigrations(ctx.signal), /HISTORY_SCHEMA_MISMATCH/);
      assert.equal((await c.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n, 1);
    });
  });
}

async function legacyConversion() {
  await withEnvironment('integration', async (ctx) => {
    await runOwnedMigrations(ctx.signal, '0001');
    await owner(ctx, async (c) => {
      const roleId = randomUUID(),
        userId = randomUUID(),
        templateId = randomUUID(),
        grantKeep = randomUUID(),
        grantDrop = randomUUID();
      const captchaTemplate = randomUUID(),
        config1 = randomUUID(),
        config2 = randomUUID(),
        asset = randomUUID(),
        challenge = randomUUID();
      const sentinel = 'https://fixture.invalid/reset?token=' + randomBytes(32).toString('hex');
      await c.query('INSERT INTO user_role(id,name,type) VALUES ($1,$2,$3)', [roleId, 'Imported', 'user']);
      await c.query('INSERT INTO "user"(id,email,name,surname,"roleId",verified) VALUES ($1,$2,$3,$3,$4,true)', [
        userId,
        userId + '@example.invalid',
        'fixture',
        roleId,
      ]);
      await c.query('INSERT INTO mail_template(id,name,subject) VALUES ($1,$2,$3)', [
        templateId,
        'reset-password',
        'fixture',
      ]);
      await c.query(
        "INSERT INTO captcha_template(id,code,name,status,generator) VALUES ($1,'owned','owned','active','svg_text')",
        [captchaTemplate],
      );
      await c.query(
        'INSERT INTO captcha_config(id,"templateId",version,status,"configJson") VALUES ($1,$3,1,\'active\',$4),($2,$3,2,\'active\',$5)',
        [config1, config2, captchaTemplate, JSON.stringify({ variant: 1 }), JSON.stringify({ variant: 2 })],
      );
      await c.query(
        'INSERT INTO captcha_asset(id,"expiresAt","templateId","configId","storageKey","answerHash","answerNormalizedHash",status) VALUES ($1,now()+interval \'1 hour\',$2,$3,$4,$5,$5,\'reserved\')',
        [asset, captchaTemplate, config2, 'owned-fixture-key', randomBytes(32).toString('hex')],
      );
      await c.query(
        'INSERT INTO captcha_challenge(id,"expiresAt","assetId","subjectHash") VALUES ($1,now()+interval \'1 hour\',$2,$3)',
        [challenge, asset, randomBytes(32).toString('hex')],
      );
      await c.query(
        'INSERT INTO captcha_proof("challengeId","tokenDigest",context,"subjectHash","expiresAt") VALUES ($1,$2,\'login\',$3,now()+interval \'1 hour\')',
        [challenge, randomBytes(32).toString('hex'), randomBytes(32).toString('hex')],
      );
      for (const status of ['pending', 'sent', 'failed']) {
        await c.query(
          'INSERT INTO mail("to",subject,"templateId",variables,status,"errorMessage") VALUES ($1,$2::text,$3,$4,$5,$2::text)',
          ['fixture@example.invalid', sentinel, templateId, JSON.stringify({ resetUrl: sentinel }), status],
        );
        await c.query(
          'INSERT INTO notification ("userId",title,content,channel,status,"errorMessage") VALUES ($1,$2::text,$2::text,$3,$4,$5)',
          [userId, 'fixture', 'email', status, sentinel],
        );
      }
      await c.query(
        'INSERT INTO role_permission(id,"roleType",action,subject,"isActive",description,"createdAt") VALUES ($1,$3,$4,$5,false,$6,now()-interval \'1 day\'),($2,$3,$4,$5,true,$6,now())',
        [grantKeep, grantDrop, 'user', 'read', 'User', 'fixture'],
      );
      for (const [channel, status] of [
        ['sms', 'sent'],
        ['telegram', 'sent'],
        ['in_app', 'sent'],
        ['in_app', 'failed'],
      ]) {
        await c.query(
          'INSERT INTO notification ("userId",title,content,channel,status,"isRead") VALUES ($1,$2::text,$2::text,$3,$4,true)',
          [userId, 'owned business history', channel, status],
        );
      }
      await runOwnedMigrations(ctx.signal, '0002');
      await assert.rejects(runOwnedMigrations(ctx.signal), /M3_UPGRADE_GRANT_CONFLICT/);
      await c.query('UPDATE role_permission SET "isActive"=false WHERE id=$1', [grantDrop]);
      await assert.rejects(runOwnedMigrations(ctx.signal), /M3_UPGRADE_GRANT_OWNERSHIP_REQUIRED/);
      await c.query('CREATE TABLE m3_permission_ref(target uuid REFERENCES role_permission(id))');
      await c.query('INSERT INTO m3_permission_ref VALUES ($1)', [grantDrop]);
      /** @type {ReturnType<typeof import('../../apps/backend/scripts/migration-conversion.cjs').loadMapping>} */
      const map = { activeByTemplate: {}, permissionIdsLocal: true, permissionReport: path.join(ctx.tempDir, 'merge') };
      const migrate = () =>
        runMigrations(c, {
          directory: DIR,
          database: ctx.dsn.database,
          signal: ctx.signal,
          maintenance: true,
          captchaMap: map,
        });
      await assert.rejects(migrate(), /M3_UPGRADE_GRANT_REFERENCED/);
      await c.query('DELETE FROM m3_permission_ref WHERE target=$1', [grantDrop]);
      await assert.rejects(migrate(), /M3_UPGRADE_CAPTCHA_MAP_REQUIRED/);
      map.pepperId = 'fixture-v1';
      await assert.rejects(migrate(), /M3_UPGRADE_CAPTCHA_DRAIN_REQUIRED/);
      assert.equal(
        (await c.query('SELECT status FROM captcha_challenge WHERE id=$1', [challenge])).rows[0].status,
        'pending',
      );
      await c.query('UPDATE captcha_challenge SET status=\'passed\',"completedAt"=now() WHERE id=$1', [challenge]);
      await assert.rejects(migrate(), /M3_UPGRADE_CAPTCHA_DRAIN_REQUIRED/);
      assert.equal(
        (await c.query('SELECT "consumedAt" FROM captcha_proof WHERE "challengeId"=$1', [challenge])).rows[0]
          .consumedAt,
        null,
      );
      await c.query('UPDATE captcha_proof SET "consumedAt"=now() WHERE "challengeId"=$1', [challenge]);
      await assert.rejects(migrate(), /M3_UPGRADE_CAPTCHA_SELECTION_REQUIRED/);
      // Intentionally choose the older version. An implicit max(version) winner would be wrong.
      map.activeByTemplate[captchaTemplate] = config1;
      await c.query(
        "CREATE FUNCTION m3_interrupt_conversion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_BATCH_ABORT'; END $$",
      );
      await c.query(
        'CREATE TRIGGER m3_interrupt_conversion BEFORE UPDATE ON notification FOR EACH ROW EXECUTE FUNCTION m3_interrupt_conversion()',
      );
      await assert.rejects(migrate(), /MIGRATION_SQL_P0001/);
      assert.equal((await c.query('SELECT count(*)::int n FROM mail WHERE state IS NOT NULL')).rows[0].n, 3);
      assert.equal((await c.query('SELECT count(*)::int n FROM notification WHERE state IS NOT NULL')).rows[0].n, 0);
      assert.equal((await c.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n, 3);
      await c.query('DROP TRIGGER m3_interrupt_conversion ON notification');
      map.activeByTemplate[captchaTemplate] = config2;
      await assert.rejects(migrate(), /M3_UPGRADE_CAPTCHA_SELECTION_CHANGED/);
      map.activeByTemplate[captchaTemplate] = config1;
      await migrate();
      const grants = await c.query('SELECT id,"isActive" AS enabled,"systemKey" AS owner FROM role_permission');
      assert.deepEqual(grants.rows, [{ id: grantKeep, enabled: false, owner: null }]);
      const mail = await c.query(
        "SELECT state, COUNT(*)::int n FROM mail WHERE variables='{}'::jsonb AND subject='' AND \"errorMessage\" IS NULL GROUP BY state ORDER BY state",
      );
      assert.deepEqual(mail.rows, [
        { state: 'legacy_hold', n: 2 },
        { state: 'legacy_reported', n: 1 },
      ]);
      const notifications = await c.query(
        'SELECT state, COUNT(*)::int n FROM notification WHERE "errorMessage" IS NULL GROUP BY state ORDER BY state',
      );
      assert.deepEqual(notifications.rows, [
        { state: 'legacy_hold', n: 5 },
        { state: 'legacy_reported', n: 1 },
        { state: 'visible', n: 1 },
      ]);
      assert.deepEqual((await c.query('SELECT content,"isRead" FROM notification WHERE state=\'visible\'')).rows[0], {
        content: 'owned business history',
        isRead: true,
      });
      assert.equal((await c.query('SELECT COUNT(*)::int n FROM delivery_outbox')).rows[0].n, 0);
      assert.equal((await c.query('SELECT COUNT(*)::int n FROM mail_attempt')).rows[0].n, 0);
      const configs = await c.query('SELECT id,version,state,"configJson" FROM captcha_config ORDER BY version');
      assert.deepEqual(
        configs.rows.slice(0, 2).map((row) => [row.id, row.state]),
        [
          [config1, 'retired'],
          [config2, 'retired'],
        ],
      );
      assert.equal(configs.rowCount, 3);
      assert.equal(configs.rows[2].version, 3);
      assert.equal(configs.rows[2].state, 'draft');
      assert.deepEqual(configs.rows[2].configJson, { variant: 1 });
      assert.deepEqual(
        (await c.query('SELECT state,"identityVersion","gcDueAt" FROM captcha_asset WHERE id=$1', [asset])).rows[0],
        { state: 'archived', identityVersion: 'legacy', gcDueAt: null },
      );
      await migrate();
    });
  });
}
module.exports = { protocol, legacyConversion, constraintSemantics };
if (require.main === module)
  (async () => {
    await protocol();
    await legacyConversion();
    console.log('M3 migration protocol and legacy conversion PASS');
  })().catch((error) => {
    const code =
      error instanceof Error && /^(?:MIGRATION_|M3_UPGRADE_|HISTORY_SCHEMA_MISMATCH)[\w .-]*$/.test(error.message)
        ? error.message
        : error.code || 'M3_MIGRATION_VERIFICATION_FAILED';
    console.error(code);
    process.exitCode = 1;
  });
