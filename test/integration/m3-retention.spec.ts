import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@/common/drizzle/schema';
import { RetentionService } from '@/modules/retention/retention.service';
import { CaptchaSettings } from '@/modules/captcha/infrastructure/captcha-settings';
import { PostgresCaptchaPool } from '@/modules/captcha/infrastructure/repositories/captcha-pool.drizzle';
import { CaptchaDifficulty } from '@/modules/captcha/domain/captcha.types';
import { createEnvironment } from '../infrastructure/environment.cjs';
import { assertOwnedDatabase } from '../infrastructure/ownership.cjs';
import { runOwnedMigrations } from '../infrastructure/migrations.cjs';

describe('bounded history retention on owned PostgreSQL', () => {
  let ctx: Awaited<ReturnType<typeof createEnvironment>>, pool: Pool, first: RetentionService, second: RetentionService;
  let user: string;
  let deferred: jest.SpyInstance;
  beforeAll(async () => {
    ctx = await createEnvironment('integration');
    pool = new Pool({ ...ctx.dsn, connectionTimeoutMillis: 5000, query_timeout: 15000 });
    const client = await pool.connect();
    try {
      await assertOwnedDatabase(client, ctx.dsn, ctx.proofPath);
    } finally {
      client.release();
    }
    await runOwnedMigrations(ctx.signal);
    const db = drizzle(pool, { schema }),
      config = new ConfigService(ctx.config);
    first = new RetentionService(db, config);
    second = new RetentionService(db, config);
    const role = (await pool.query("INSERT INTO user_role(name,type) VALUES('fixture','user') RETURNING id")).rows[0]
      .id;
    user = (
      await pool.query(
        'INSERT INTO "user"(email,name,surname,"roleId",verified) VALUES($1,\'fixture\',\'fixture\',$2,true) RETURNING id',
        [randomUUID() + '@example.invalid', role],
      )
    ).rows[0].id;
  });
  beforeEach(() => {
    deferred = jest.spyOn(Logger.prototype, 'warn');
  });
  afterEach(() => {
    try {
      expect(
        deferred.mock.calls.filter((v) => (v[0] as { operation?: string })?.operation === 'retention_batch_deferred'),
      ).toHaveLength(0);
    } finally {
      deferred.mockRestore();
    }
  });
  afterAll(async () => {
    await Promise.all([first?.onModuleDestroy(), second?.onModuleDestroy()]);
    await pool?.end();
    await ctx?.cleanup();
  });
  async function completeRound(replicas = [first, second]) {
    for (let i = 0; i < 5; i++) await Promise.all(replicas.map((service) => service.sweep()));
  }

  it('retains the live replay window, protects a session with a live child and caps each refresh batch', async () => {
    const s = await pool.query<{ id: string }>(
      `INSERT INTO auth_session("userId","tokenVersion","createdAt","expiresAt")
      SELECT $1,1,now()-interval '14 days',now()-interval '10 days' FROM generate_series(1,2) RETURNING id`,
      [user],
    );
    const [guard, old] = s.rows;
    await pool.query(
      `INSERT INTO refresh("userId","sessionId","tokenDigest","consumedAt","expiresAt",fingerprint,"userAgent")
      SELECT $1,$2,md5(i::text)||md5(i::text),now()-interval '4 days',now()-interval '3 days','fixture','fixture' FROM generate_series(1,245) i`,
      [user, old.id],
    );
    await pool.query(
      `INSERT INTO refresh("userId","sessionId","tokenDigest","consumedAt","expiresAt",fingerprint,"userAgent")
      SELECT $1,$2,md5(i::text)||md5(i::text),now(),now()+offsets.duration,'fixture','fixture'
      FROM (VALUES(8001,interval '2 seconds'),(8002,-interval '1 day 2 minutes'),(8003,interval '2 days')) AS offsets(i,duration)`,
      [user, guard.id],
    );
    await first.sweep();
    expect((await pool.query('SELECT count(*)::int AS n FROM refresh WHERE "sessionId"=$1', [old.id])).rows[0].n).toBe(
      145,
    );
    expect(
      (await pool.query('SELECT count(*)::int AS n FROM auth_session WHERE id=ANY($1::uuid[])', [[old.id, guard.id]]))
        .rows[0].n,
    ).toBe(2);
    await completeRound();
    expect((await pool.query('SELECT id FROM auth_session WHERE id=$1', [old.id])).rowCount).toBe(0);
    expect((await pool.query('SELECT id FROM refresh WHERE "sessionId"=$1', [guard.id])).rowCount).toBe(3);
    expect((await pool.query('SELECT id FROM auth_session WHERE id=$1', [guard.id])).rowCount).toBe(1);
  });

  it('retains a passed challenge behind a fresh proof and drains old attempts ahead of its parent', async () => {
    const template = (
      await pool.query(
        "INSERT INTO captcha_template(code,name,status,generator) VALUES('history','history','active','svg_text') RETURNING id",
      )
    ).rows[0].id;
    const cfg = (
      await pool.query(
        `INSERT INTO captcha_config("templateId",version,state,"pepperId") VALUES($1,1,'retired','fixture') RETURNING id`,
        [template],
      )
    ).rows[0].id;
    const asset = (
      await pool.query(
        `INSERT INTO captcha_asset("templateId","configId","identityVersion",state,"storageKey","answerHash","answerNormalizedHash","expiresAt")
      VALUES($1,$2,'legacy','used','unowned-legacy-key','fixture','fixture',now()-interval '10 days') RETURNING id`,
        [template, cfg],
      )
    ).rows[0].id;
    const h = (
      await pool.query(
        `INSERT INTO captcha_challenge("assetId","subjectHash",status,"expiresAt") VALUES($1,repeat('b',64),'passed',now()-interval '8 days') RETURNING id`,
        [asset],
      )
    ).rows[0].id;
    const p = (
      await pool.query(
        `INSERT INTO captcha_proof("challengeId","tokenDigest",context,"subjectHash","expiresAt")
      VALUES($1,repeat('a',64),'login',repeat('b',64),now()+interval '10 minutes') RETURNING id`,
        [h],
      )
    ).rows[0].id;
    await pool.query(
      `INSERT INTO captcha_attempt("challengeId","answerHash") SELECT $1,'fixture' FROM generate_series(1,230)`,
      [h],
    );
    await completeRound();
    expect((await pool.query('SELECT id FROM captcha_attempt WHERE "challengeId"=$1', [h])).rowCount).toBe(0);
    expect((await pool.query('SELECT id FROM captcha_challenge WHERE id=$1', [h])).rowCount).toBe(1);
    expect((await pool.query('SELECT id FROM captcha_proof WHERE id=$1 AND "consumedAt" IS NULL', [p])).rowCount).toBe(
      1,
    );
    await pool.query(
      `UPDATE captcha_proof SET "consumedAt"=now()-interval '2 days',"expiresAt"=now()-interval '2 days' WHERE id=$1`,
      [p],
    );
    await completeRound();
    expect((await pool.query('SELECT id FROM captcha_challenge WHERE id=$1', [h])).rowCount).toBe(0);
    expect((await pool.query('SELECT id FROM captcha_asset WHERE id=$1', [asset])).rowCount).toBe(1);
  });

  it('respects delivery FK ordering, recent recovery, parked delivery, in-app windows and retained tombstones', async () => {
    const tokens = await pool.query<{ id: string }>(
      `INSERT INTO password_reset_token("userId","tokenDigest","tokenVersion","expiresAt")
      SELECT $1,md5(i::text)||md5(i::text),1,now()+delta FROM (VALUES(1,-interval '8 days'),(2,-interval '8 days'),(3,interval '5 minutes')) t(i,delta) RETURNING id`,
      [user],
    );
    const [guard, eligible, live] = tokens.rows;
    const queued = (
      await pool.query(
        `INSERT INTO mail("to",subject,origin,"intentKey",purpose,state,"recoveryId","recipientUserId","expectedEpoch","expiresAt")
      VALUES('fixture@example.invalid','fixture','recovery',$1,'recovery_user','queued',$2,$3,1,now()+interval '1 day') RETURNING id`,
        [randomUUID(), guard.id, user],
      )
    ).rows[0].id;
    await pool.query(`INSERT INTO delivery_outbox("mailId",cycle,state) VALUES($1,1,'parked')`, [queued]);
    const rows = await pool.query<{ id: string }>(
      `INSERT INTO notification("userId",title,content,channel,state,"createdAt","updatedAt","isRead","deletedAt")
      SELECT $1,'fixture','fixture',c::"NotificationChannel",st,now()-age,now()-age,rd,now()-del FROM (VALUES
      ('in_app','visible',interval '100 days',true,null::interval),('in_app','visible',interval '100 days',false,null),
      ('in_app','visible',interval '181 days',false,null),('in_app','visible',interval '31 days',false,interval '31 days'),
      ('email','linked',interval '91 days',false,null),('email','legacy_hold',interval '100 days',false,null)) n(c,st,age,rd,del) RETURNING id`,
      [user],
    );
    const [read, unread, aged, deleted, linked, legacy] = rows.rows;
    const terminal = (
      await pool.query(
        `INSERT INTO mail("to",subject,origin,"intentKey",purpose,state,"terminalAt","notificationId","expiresAt")
      VALUES('fixture@example.invalid','fixture','notification',$1,'notice_optional','smtp_accepted',now()-interval '91 days',$2,now()-interval '92 days') RETURNING id`,
        [randomUUID(), linked.id],
      )
    ).rows[0].id;
    await pool.query(
      `INSERT INTO delivery_outbox("mailId",cycle,state,"closedAt") VALUES($1,1,'consumed',now()-interval '8 days')`,
      [terminal],
    );
    await pool.query(
      `INSERT INTO mail_attempt("mailId",cycle,"workerIncarnation",outcome,"finishedAt") VALUES($1,1,gen_random_uuid(),'smtp_accepted',now()-interval '32 days')`,
      [terminal],
    );
    await pool.query(`UPDATE notification SET "terminalAt"=now()-interval '3 days' WHERE id=$1`, [legacy.id]);
    const tomb = (
      await pool.query(
        `INSERT INTO user_role(name,type,"deletedAt","systemKey") VALUES('tomb','user',now()-interval '1 year','fixture.tomb') RETURNING id`,
      )
    ).rows[0].id;
    await completeRound();
    expect(
      (
        await pool.query('SELECT id FROM password_reset_token WHERE id=ANY($1::uuid[]) ORDER BY id', [
          [guard.id, eligible.id, live.id],
        ])
      ).rows
        .map((r) => r.id)
        .sort(),
    ).toEqual([guard.id, live.id].sort());
    expect((await pool.query('SELECT id FROM delivery_outbox WHERE "mailId"=$1', [queued])).rowCount).toBe(1);
    expect((await pool.query('SELECT id FROM mail WHERE id=$1', [terminal])).rowCount).toBe(0);
    expect(
      (
        await pool.query('SELECT id FROM notification WHERE id=ANY($1::uuid[])', [
          [read.id, unread.id, aged.id, deleted.id, linked.id, legacy.id],
        ])
      ).rows
        .map((r) => r.id)
        .sort(),
    ).toEqual([unread.id, legacy.id].sort());
    expect(
      (await pool.query('SELECT id FROM user_role WHERE id=$1 AND "deletedAt" IS NOT NULL', [tomb])).rowCount,
    ).toBe(1);
  });

  it('starts failed history at each failure, preserves explicit retry, then collects slots before the parent', async () => {
    const db = drizzle(pool, { schema });
    const config = new ConfigService({ ...ctx.config, retention: { configHistoryDays: 45, buildHistoryDays: 9 } });
    const repository = new PostgresCaptchaPool(db, new CaptchaSettings(config));
    const retention = [new RetentionService(db, config), new RetentionService(db, config)];
    const {
      rows: [template],
    } = await pool.query<{ id: string }>(
      "INSERT INTO captcha_template(code,name,status,generator) VALUES('failure-clock','fixture','active','svg_text') RETURNING id",
    );
    const candidate = await repository.createDraft(template.id, {});
    const id = candidate.id;
    const failure = async () =>
      (
        await pool.query<{ state: string; failedAt: Date | null }>(
          `SELECT state,"failedAt" FROM captcha_config WHERE id=$1`,
          [id],
        )
      ).rows[0];
    const slots = async () =>
      (
        await pool.query<{ state: string }>(`SELECT state FROM captcha_build_slot WHERE "configId"=$1 ORDER BY state`, [
          id,
        ])
      ).rows.map((r) => r.state);
    async function failNext() {
      const job = await repository.claim();
      if (!job || job.configId !== id) throw new Error('OWNED_FAILURE_SLOT_EXPECTED');
      await repository.retry(job, true);
    }
    try {
      await pool.query(`UPDATE captcha_config SET "createdAt"=now()-interval '120 days' WHERE id=$1`, [id]);
      const firstRequest = randomUUID();
      await repository.prepare(id, 1, CaptchaDifficulty.EASY, firstRequest);
      await repository.prepare(id, 1, CaptchaDifficulty.MEDIUM);
      await repository.prepare(id, 1, CaptchaDifficulty.HARD);
      for (let i = 0; i < 3; i++) await failNext();
      await repository.replenish();
      expect((await failure()).state).toBe('failed');
      expect(
        (
          await pool.query(
            `SELECT "failedAt" BETWEEN now()-interval '1 minute' AND now() AS recent FROM captcha_config WHERE id=$1`,
            [id],
          )
        ).rows[0].recent,
      ).toBe(true);
      await pool.query(`UPDATE captcha_build_slot SET "finishedAt"=now()-interval '60 days' WHERE "configId"=$1`, [id]);
      await completeRound(retention);
      expect(await slots()).toEqual(['failed', 'failed', 'failed']);
      await expect(repository.prepare(id, 1, CaptchaDifficulty.EASY, firstRequest, true)).rejects.toMatchObject({
        status: 409,
      });
      expect((await failure()).state).toBe('failed');
      expect(await slots()).toHaveLength(3);

      const previous = (
        await pool.query<{ failedAt: Date }>(
          `UPDATE captcha_config SET "failedAt"=now()-interval '40 days' WHERE id=$1 RETURNING "failedAt"`,
          [id],
        )
      ).rows[0].failedAt;
      await completeRound(retention);
      expect(await slots()).toHaveLength(3);
      const retryRequest = randomUUID();
      await repository.prepare(id, 1, CaptchaDifficulty.EASY, retryRequest, true);
      expect(await failure()).toEqual({ state: 'preparing', failedAt: null });
      await expect(repository.prepare(id, 1, CaptchaDifficulty.EASY, retryRequest, false)).rejects.toMatchObject({
        status: 409,
      });
      await failNext();
      await repository.replenish();
      const again = await failure();
      expect(again.state).toBe('failed');
      expect(again.failedAt?.getTime()).toBeGreaterThan(previous.getTime());
      await pool.query(`UPDATE captcha_build_slot SET "finishedAt"=now()-interval '60 days' WHERE "configId"=$1`, [id]);
      await completeRound(retention);
      expect(await slots()).toEqual(['failed', 'failed', 'failed']);

      await pool.query(`UPDATE captcha_config SET "failedAt"=now()-interval '61 days' WHERE id=$1`, [id]);
      await pool.query(`UPDATE captcha_build_slot SET "finishedAt"=now()-interval '8 days' WHERE "batchId"=$1`, [
        retryRequest,
      ]);
      await completeRound(retention);
      expect(await slots()).toEqual(['failed']);
      expect((await failure()).state).toBe('failed');
      await pool.query(`UPDATE captcha_build_slot SET "finishedAt"=now()-interval '10 days' WHERE "batchId"=$1`, [
        retryRequest,
      ]);
      await completeRound(retention);
      expect(await slots()).toHaveLength(0);
      expect(await failure()).toBeUndefined();
    } finally {
      await Promise.all(retention.map((service) => service.onModuleDestroy()));
    }
  });

  it('keeps failure guards for active, ready and preparing versions, and never collects an in-use failed asset', async () => {
    const {
      rows: [template],
    } = await pool.query<{ id: string }>(
      "INSERT INTO captcha_template(code,name,generator) VALUES('retained-guards','fixture','svg_text') RETURNING id",
    );
    const guards: string[] = [];
    for (const state of ['active', 'ready', 'preparing', 'failed']) {
      const {
        rows: [cfg],
      } = await pool.query<{ id: string }>(
        `INSERT INTO captcha_config("templateId",version,state,"pepperId","failedAt") VALUES($1,$2,$3,'fixture',CASE WHEN $3='failed' THEN now()-interval '61 days' END) RETURNING id`,
        [template.id, guards.length + 1, state],
      );
      guards.push(cfg.id);
      const {
        rows: [slot],
      } = await pool.query<{ id: string }>(
        `INSERT INTO captcha_build_slot("configId","batchId",ordinal,difficulty,state,"finishedAt") VALUES($1,gen_random_uuid(),0,'easy','failed',now()-interval '61 days') RETURNING id`,
        [cfg.id],
      );
      if (state === 'failed') {
        const {
          rows: [asset],
        } = await pool.query<{ id: string }>(
          `INSERT INTO captcha_asset("templateId","configId","slotId","identityVersion",state,"storageKey","answerHash","answerNormalizedHash","expiresAt")
          VALUES($1,$2,$3,'legacy','used','retained-failure-fixture','fixture','fixture',now()+interval '1 day') RETURNING id`,
          [template.id, cfg.id, slot.id],
        );
        const {
          rows: [challenge],
        } = await pool.query<{ id: string }>(
          `INSERT INTO captcha_challenge("assetId","subjectHash",status,"expiresAt") VALUES($1,repeat('c',64),'passed',now()-interval '8 days') RETURNING id`,
          [asset.id],
        );
        await pool.query(
          `INSERT INTO captcha_proof("challengeId","tokenDigest",context,"subjectHash","expiresAt") VALUES($1,repeat('d',64),'login',repeat('c',64),now()+interval '5 minutes')`,
          [challenge.id],
        );
        await completeRound();
        expect(
          (
            await pool.query('SELECT id FROM captcha_proof WHERE "challengeId"=$1 AND "consumedAt" IS NULL', [
              challenge.id,
            ])
          ).rowCount,
        ).toBe(1);
      }
    }
    expect((await pool.query('SELECT id FROM captcha_config WHERE id=ANY($1::uuid[])', [guards])).rowCount).toBe(4);
    expect(
      (await pool.query('SELECT id FROM captcha_build_slot WHERE "configId"=ANY($1::uuid[])', [guards])).rowCount,
    ).toBe(4);
  });

  it('skips a busy or concurrently locked failed parent and reclaims at most 50 terminal slots per sweep', async () => {
    const template = (
      await pool.query<{ id: string }>(
        "INSERT INTO captcha_template(code,name,generator) VALUES('bounded-failure','fixture','svg_text') RETURNING id",
      )
    ).rows[0];
    const cfg = (
      await pool.query<{ id: string }>(
        `INSERT INTO captcha_config("templateId",version,state,"pepperId","failedAt") VALUES($1,1,'failed','fixture',now()-interval '61 days') RETURNING id`,
        [template.id],
      )
    ).rows[0];
    const batch = randomUUID();
    await pool.query(
      `INSERT INTO captcha_build_slot("configId","batchId","batchSize",ordinal,difficulty,state,"finishedAt") SELECT $1,$2,60,i,'easy','failed',now()-interval '61 days' FROM generate_series(0,59) i`,
      [cfg.id, batch],
    );
    const busy = (
      await pool.query<{ id: string }>(
        `INSERT INTO captcha_build_slot("configId","batchId",ordinal,difficulty,state) VALUES($1,gen_random_uuid(),0,'easy','pending') RETURNING id`,
        [cfg.id],
      )
    ).rows[0];
    const remaining = async () =>
      (
        await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM captcha_build_slot WHERE "configId"=$1', [
          cfg.id,
        ])
      ).rows[0].n;
    await completeRound();
    expect(await remaining()).toBe(61);
    await pool.query(
      `UPDATE captcha_build_slot SET state='cancelled',"finishedAt"=now()-interval '61 days' WHERE id=$1`,
      [busy.id],
    );
    // The operator owns the config lock before changing the failed-difficulty guard inside its transaction.
    const operator = await pool.connect();
    try {
      await operator.query('BEGIN');
      await operator.query('SELECT id FROM captcha_config WHERE id=$1 FOR UPDATE', [cfg.id]);
      await completeRound();
      expect(await remaining()).toBe(61);
    } finally {
      try {
        await operator.query('ROLLBACK');
      } finally {
        operator.release();
      }
    }
    let before = 61;
    for (let i = 0; i < 8 && before; i++) {
      await first.sweep();
      const after = await remaining();
      expect(before - after).toBeLessThanOrEqual(50);
      before = after;
    }
    expect(before).toBe(0);
    await completeRound();
    expect((await pool.query('SELECT id FROM captcha_config WHERE id=$1', [cfg.id])).rowCount).toBe(0);
  });
});
