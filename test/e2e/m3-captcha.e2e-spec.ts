import { createHash, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { S3, PutObjectCommand } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@/common/drizzle/schema';
import { FileAdapter } from '@/modules/file/infrastructure/adapters/s3.adapter';
import { RetentionService } from '@/modules/retention/retention.service';
import { CaptchaSettings } from '@/modules/captcha/infrastructure/captcha-settings';
import { CaptchaGenerationProcessor } from '@/modules/captcha/infrastructure/processors/captcha-generation.processor';
import { CaptchaGarbageCollector } from '@/modules/captcha/infrastructure/storage/captcha-garbage-collector';
import { S3CaptchaAssetStorage } from '@/modules/captcha/infrastructure/storage/s3-captcha-asset-storage';
import { PostgresCaptchaPool, BuildSlot } from '@/modules/captcha/infrastructure/repositories/captcha-pool.drizzle';
import { CaptchaRepositoryDrizzle } from '@/modules/captcha/infrastructure/repositories/captcha.repository.drizzle';
import { RedisCaptchaPool } from '@/modules/captcha/infrastructure/redis/redis-captcha-pool';
import { HmacCaptchaHashingService } from '@/modules/captcha/infrastructure/hashing/captcha-hashing.service';
import { SvgTextCaptchaGenerator } from '@/modules/captcha/infrastructure/generators/svg-text-captcha.generator';
import { CaptchaAnswerNormalizer } from '@/modules/captcha/domain/services/captcha-answer-normalizer.service';
import { CaptchaChallengeContext, CaptchaDifficulty } from '@/modules/captcha/domain/captcha.types';
import { createEnvironment, waitFor } from '../infrastructure/environment.cjs';
import {
  assertOwnedDatabase,
  OWNER_LABEL,
  RUN_LABEL,
  ROLE_LABEL,
  NONCE_LABEL,
  OWNER,
  nonceHash,
} from '../infrastructure/ownership.cjs';
import { redisReady } from '../infrastructure/readiness.cjs';
import { runOwnedMigrations } from '../infrastructure/migrations.cjs';

const easy = CaptchaDifficulty.EASY;
const difficulties = Object.values(CaptchaDifficulty);
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const subject = digest(randomUUID());
type Fixture = Awaited<ReturnType<typeof createEnvironment>>;

describe('versioned CAPTCHA on owned PostgreSQL, Redis and MinIO', () => {
  let ctx: Fixture,
    pool: Pool,
    db: NodePgDatabase<typeof schema>,
    client: S3,
    cache: RedisCaptchaPool,
    config: ConfigService;
  let settings: CaptchaSettings,
    store: PostgresCaptchaPool,
    storage: S3CaptchaAssetStorage,
    files: FileAdapter,
    gc: CaptchaGarbageCollector;
  let hashing: HmacCaptchaHashingService, worker: CaptchaGenerationProcessor, second: CaptchaGenerationProcessor;
  const normalizer = new CaptchaAnswerNormalizer();
  const generator = new SvgTextCaptchaGenerator();
  // A known synthetic answer lets the real M2 verification transaction run without retaining it in diagnostics.
  const generatorConfig = { alphabet: 'AAAAAAAA', length: 4 };
  beforeAll(async () => {
    ctx = await createEnvironment('e2e');
    pool = new Pool({ ...ctx.dsn, connectionTimeoutMillis: 5000, query_timeout: 15000 });
    const pg = await pool.connect();
    try {
      await assertOwnedDatabase(pg, ctx.dsn, ctx.proofPath);
    } finally {
      pg.release();
    }
    await runOwnedMigrations(ctx.signal);
    db = drizzle(pool, { schema });
    config = new ConfigService(ctx.config);
    settings = new CaptchaSettings(config);
    const s = ctx.config.s3;
    client = new S3({
      endpoint: s.endpoint,
      region: s.region,
      forcePathStyle: true,
      credentials: { accessKeyId: s.accessKey, secretAccessKey: s.secretKey },
    });
    files = new FileAdapter(config, client);
    storage = new S3CaptchaAssetStorage(files, settings, db);
    store = new PostgresCaptchaPool(db, settings);
    hashing = new HmacCaptchaHashingService(config);
    cache = new RedisCaptchaPool(config);
    gc = new CaptchaGarbageCollector(db, storage, settings, config);
    worker = new CaptchaGenerationProcessor(store, generator, storage, cache, hashing, normalizer);
    second = new CaptchaGenerationProcessor(
      new PostgresCaptchaPool(db, settings),
      generator,
      storage,
      cache,
      hashing,
      normalizer,
    );
    await pool.query('INSERT INTO captcha_policy(context,"poolLowWatermark","poolTargetSize") VALUES(\'login\',1,2)');
  });
  afterAll(async () => {
    await Promise.all([worker?.onModuleDestroy(), second?.onModuleDestroy(), gc?.onModuleDestroy()]);
    await cache?.onModuleDestroy();
    client?.destroy();
    await pool?.end();
    await ctx?.cleanup();
  });

  async function template() {
    return (
      await pool.query<{ id: string }>(
        "INSERT INTO captcha_template(code,name,status,generator) VALUES($1,$1,'active','svg_text') RETURNING id",
        [randomUUID()],
      )
    ).rows[0].id;
  }
  async function ready(id: string, settingsStore = store, builder = worker) {
    for (const difficulty of difficulties) await settingsStore.prepare(id, 2, difficulty);
    for (let i = 0; i < 8; i++) {
      await builder.poll();
      await settingsStore.replenish();
      if ((await pool.query('SELECT state FROM captcha_config WHERE id=$1', [id])).rows[0].state === 'ready') return;
    }
    throw new Error('OWNED_POOL_NOT_READY');
  }
  async function resetLease(slot: BuildSlot) {
    await pool.query(
      'UPDATE captcha_build_slot SET "leaseUntil"=now()-interval \'1 minute\',"nextCheckAt"=now()-interval \'1 minute\' WHERE id=$1',
      [slot.id],
    );
  }
  async function pending(templateId: string, hint: string | null = null, issuer = store) {
    const value = await issuer.issue({
      templateId,
      hint,
      subjectHash: subject,
      riskScore: 0,
      context: CaptchaChallengeContext.LOGIN,
      difficulty: easy,
    });
    if (!value) throw new Error('OWNED_ISSUE_EXPECTED');
    return value;
  }
  async function image(id: string) {
    const {
      rows: [asset],
    } = await pool.query<{ storageKey: string; objectVersionId: string; contentSHA256: string }>(
      `SELECT a."storageKey",a."objectVersionId",a."contentSHA256" FROM captcha_asset a JOIN captcha_challenge h ON h."assetId"=a.id WHERE h.id=$1`,
      [id],
    );
    const object = await storage.getObjectStream(asset.storageKey, asset.objectVersionId);
    return digest(await FileAdapter.streamToBuffer(object.stream)) === asset.contentSHA256;
  }

  it('adopts a confirmed PUT after a lost acknowledgment and fences a late worker before PUT', async () => {
    const templateId = await template();
    const c = await store.createDraft(templateId, generatorConfig);
    for (const uploadFirst of [true, false]) {
      const request = randomUUID();
      await Promise.all([store.prepare(c.id, 1, easy, request), store.prepare(c.id, 1, easy, request)]);
      await expect(store.prepare(c.id, 2, easy, request)).rejects.toThrow('captcha.config.changed');
      const old = await store.claim();
      if (!old) throw new Error('OWNED_SLOT_MISSING');
      const body = Buffer.from('<svg></svg>');
      const id = randomUUID(),
        key = storage.objectKey(id);
      const candidate = { id, storageKey: key, objectVersionId: null, contentSHA256: digest(body) };
      expect(
        await store.stage(old, candidate, {
          answerHash: hashing.hashAnswer('AAAA'),
          answerNormalizedHash: hashing.hashAnswer('aaaa'),
        }),
      ).toBe(true);
      const put = () => storage.putObject({ key, body, contentType: 'image/svg+xml' });
      const receipt = uploadFirst ? await put() : null;
      await resetLease(old);
      await Promise.all([worker.poll(), second.poll()]);
      const row = (
        await pool.query<{ winnerAssetId: string; state: string }>(
          'SELECT state,"winnerAssetId" FROM captcha_build_slot WHERE id=$1',
          [old.id],
        )
      ).rows[0];
      expect(row.state).toBe('done');
      expect(row.winnerAssetId === id).toBe(uploadFirst);
      expect(await store.finish(old, candidate, receipt?.version ?? null)).toBe(false);
      if (uploadFirst) {
        expect(Boolean(receipt?.version)).toBe(true);
        await expect(put()).rejects.toMatchObject({ $metadata: { httpStatusCode: 412 } });
      } else {
        await put(); // A delayed network write can only create the superseded candidate's own immutable key.
        expect((await pool.query('SELECT state FROM captcha_asset WHERE id=$1', [id])).rows[0].state).toBe('abandoned');
      }
      const valid = await pool.query(
        'SELECT count(*)::int AS n FROM captcha_asset WHERE "slotId"=$1 AND state=\'available\' AND "objectVersionId" IS NOT NULL',
        [old.id],
      );
      expect(valid.rows[0].n).toBe(1);
    }
    await pool.query('UPDATE captcha_config SET state=\'retired\',"retiredAt"=now() WHERE id=$1', [c.id]);
  });

  it('atomically prepares and switches versions, rolls back failures, and drains a live previous challenge and proof', async () => {
    const templateId = await template();
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => store.createDraft(templateId, generatorConfig)));
    expect(new Set([a.version, b.version, c.version]).size).toBe(3);
    await expect(store.activate(a.id, null)).rejects.toThrow('captcha.config.changed');
    await ready(a.id);
    await store.activate(a.id, null);
    await ready(b.id);
    await ready(c.id);
    // Exercise a failed transaction between retirement and activation of its replacement.
    await pool.query(`CREATE FUNCTION m3_fail_activation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.state='active' THEN RAISE EXCEPTION 'fixture_activation'; END IF; RETURN NEW; END $$`);
    await pool.query(
      'CREATE TRIGGER m3_fail_activation BEFORE UPDATE ON captcha_config FOR EACH ROW EXECUTE FUNCTION m3_fail_activation()',
    );
    try {
      await expect(store.activate(b.id, a.id)).rejects.toThrow();
    } finally {
      await pool.query('DROP TRIGGER m3_fail_activation ON captcha_config');
    }
    expect(
      (await pool.query('SELECT id FROM captcha_config WHERE state=\'active\' AND "templateId"=$1', [templateId]))
        .rows[0].id,
    ).toBe(a.id);
    const old = await pending(templateId);
    const race = await Promise.allSettled([store.activate(b.id, a.id), store.activate(c.id, a.id)]);
    expect(race.filter((v) => v.status === 'fulfilled')).toHaveLength(1);
    const active = (
      await pool.query<{ id: string }>('SELECT id FROM captcha_config WHERE state=\'active\' AND "templateId"=$1', [
        templateId,
      ])
    ).rows;
    expect(active).toHaveLength(1);
    const losing = active[0].id === b.id ? c : b;
    await pool.query(
      'UPDATE captcha_asset SET "expiresAt"=now()+ interval \'1 second\' WHERE "configId"=$1 AND difficulty=\'hard\'',
      [losing.id],
    );
    await expect(store.activate(losing.id, active[0].id)).rejects.toThrow('captcha.config.poolNotReady');
    expect(await image(old.id)).toBe(true);
    const pausedSettings = new CaptchaSettings(
      new ConfigService({
        ...ctx.config,
        captcha: { ...ctx.config.captcha, pepperId: 'replacement', issuanceEnabled: false },
      }),
    );
    const rotating = new PostgresCaptchaPool(db, pausedSettings);
    await expect(rotating.onApplicationBootstrap()).rejects.toThrow('captcha.pepper.drainRequired');
    const proofDigest = digest(randomUUID());
    const verify = new CaptchaRepositoryDrizzle(db);
    const verified = await verify.verifyChallengeAttempt({
      challengeId: old.id,
      answerHash: hashing.hashAnswer('aaaa'),
      proofDigest,
      proofExpiresAt: new Date(Date.now() + 60_000),
      maxAttempts: 2,
      ipHash: null,
      userAgentHash: null,
    });
    expect(verified).toMatchObject({ status: 'verified', success: true });
    await gc.sweep();
    expect(await image(old.id)).toBe(true);
    await expect(rotating.onApplicationBootstrap()).rejects.toThrow('captcha.pepper.drainRequired');
    await pool.query('UPDATE captcha_proof SET "consumedAt"=now() WHERE "challengeId"=$1', [old.id]);
    await rotating.onApplicationBootstrap();
    const nextConfig = new ConfigService({
      ...ctx.config,
      captcha: { ...ctx.config.captcha, pepperId: 'replacement', hashPepper: randomUUID() + randomUUID() },
    });
    const nextSettings = new CaptchaSettings(nextConfig),
      nextStore = new PostgresCaptchaPool(db, nextSettings);
    await expect(nextStore.onApplicationBootstrap()).rejects.toThrow('captcha.pepper.drainRequired');
    const nextHash = new HmacCaptchaHashingService(nextConfig);
    const replacement = await nextStore.createDraft(templateId, generatorConfig);
    const nextWorker = new CaptchaGenerationProcessor(nextStore, generator, storage, cache, nextHash, normalizer);
    try {
      await ready(replacement.id, nextStore, nextWorker);
      await nextStore.activate(replacement.id, active[0].id);
      await nextStore.onApplicationBootstrap();
      const challenge = await pending(templateId, null, nextStore);
      expect(await image(challenge.id)).toBe(true);
      expect(
        await verify.verifyChallengeAttempt({
          challengeId: challenge.id,
          answerHash: nextHash.hashAnswer('aaaa'),
          proofDigest: digest(randomUUID()),
          proofExpiresAt: new Date(Date.now() + 60_000),
          maxAttempts: 2,
          ipHash: null,
          userAgentHash: null,
        }),
      ).toMatchObject({ status: 'verified', success: true });
    } finally {
      await nextWorker.onModuleDestroy();
    }
  });

  it('recovers cache misses and stale hints, rolls back reservation failures and removes only eligible owned objects', async () => {
    const templateId = await template();
    const c = await store.createDraft(templateId, generatorConfig);
    await ready(c.id);
    await store.activate(c.id, null);
    const cacheKey = { templateId, configId: c.id, difficulty: easy };
    await worker.refillAndRebuild();
    const stale = (
      await pool.query<{ id: string }>(
        `SELECT id FROM captcha_asset WHERE "configId"=$1 AND difficulty='hard' AND state='available' LIMIT 1`,
        [c.id],
      )
    ).rows[0].id;
    const before = (await store.stock(c.id)).find((x) => x.difficulty === easy)?.size;
    await pool.query(
      `CREATE FUNCTION m3_fail_issue() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture_issue'; END $$`,
    );
    await pool.query(
      'CREATE TRIGGER m3_fail_issue BEFORE INSERT ON captcha_challenge FOR EACH ROW EXECUTE FUNCTION m3_fail_issue()',
    );
    try {
      await expect(pending(templateId, stale)).rejects.toThrow();
    } finally {
      await pool.query('DROP TRIGGER m3_fail_issue ON captcha_challenge');
    }
    expect((await store.stock(c.id)).find((x) => x.difficulty === easy)?.size).toBe(before);
    const challenge = await pending(templateId, stale);
    expect(await image(challenge.id)).toBe(true);
    expect((await pool.query('SELECT state FROM captcha_asset WHERE id=$1', [stale])).rows[0].state).toBe('available');
    const redisId = ctx.containers.redis.id;
    const labels = JSON.parse(
      await ctx.docker(['inspect', '--type', 'container', '--format', '{{json .Config.Labels}}', redisId]),
    ) as Record<string, string>;
    expect(
      labels[OWNER_LABEL] === OWNER &&
        labels[RUN_LABEL] === ctx.runId &&
        labels[ROLE_LABEL] === 'redis' &&
        labels[NONCE_LABEL] === nonceHash(ctx.nonce),
    ).toBe(true);
    expect(await cache.getPoolSize(cacheKey)).toBeGreaterThan(0);
    await ctx.docker(['restart', redisId], 30000);
    const binding = (await ctx.docker(['port', redisId, '6379/tcp'])).trim().match(/^127\.0\.0\.1:(\d+)$/);
    if (!binding) throw new Error('OWNED_REDIS_BINDING');
    // Docker may assign a fresh ephemeral loopback port on restart. Reconnect using the verified container binding.
    const url = new URL(ctx.env.TEST_REDIS_URL);
    url.port = binding[1];
    await waitFor(
      (signal) => redisReady(url.toString(), ctx.runId + ':owner', ctx.nonce, signal),
      'owned Redis restart',
      15000,
      ctx.signal,
    );
    const recovered = new RedisCaptchaPool(
      new ConfigService({ ...ctx.config, redis: { ...ctx.config.redis, port: Number(binding[1]) } }),
    );
    const rebuilding = new CaptchaGenerationProcessor(store, generator, storage, recovered, hashing, normalizer);
    try {
      expect(await recovered.popAsset(cacheKey)).toBeNull();
      expect(await image((await pending(templateId, null)).id)).toBe(true);
      const hardKey = { ...cacheKey, difficulty: CaptchaDifficulty.HARD };
      await waitFor(
        async (signal) => {
          signal.throwIfAborted();
          await rebuilding.refillAndRebuild();
          if ((await recovered.getPoolSize(hardKey)) < 1) throw new Error('OWNED_CACHE_REBUILD_PENDING');
        },
        'owned Redis stock rebuild',
        10_000,
        ctx.signal,
      );
    } finally {
      await rebuilding.onModuleDestroy();
      await recovered.onModuleDestroy();
    }
    const orphan = storage.objectKey(randomUUID()),
      recent = storage.objectKey(randomUUID()),
      foreign = 'unbound/captcha/v2/' + randomUUID() + '.svg';
    const body = Buffer.from('<svg/>');
    const orphanReceipt = await storage.putObject({ key: orphan, body, contentType: 'image/svg+xml' });
    await storage.putObject({ key: recent, body, contentType: 'image/svg+xml' });
    const foreignReceipt = await client.send(
      new PutObjectCommand({ Bucket: ctx.config.s3.bucket, Key: foreign, Body: body }),
    );
    // Advance only the owned synthetic orphan's reported age. MinIO supplies the actual keys and version IDs.
    const realList = storage.list.bind(storage);
    const oldDate = new Date(Date.now() - 2 * 86_400_000);
    const ages = jest.spyOn(storage, 'list').mockImplementation(async (cursor) => {
      const page = await realList(cursor);
      return { ...page, objects: page.objects.map((o) => (o.key === orphan ? { ...o, modified: oldDate } : o)) };
    });
    try {
      await gc.sweep();
      await gc.sweep();
    } finally {
      ages.mockRestore();
    }
    expect(await storage.inspect(orphan, digest(body), orphanReceipt.version)).toBeNull();
    expect(Boolean(await storage.inspect(recent, digest(body)))).toBe(true);
    expect(Boolean((await files.head(foreign, foreignReceipt.VersionId)).VersionId)).toBe(true);
    expect(await image(challenge.id)).toBe(true);
    const wrongSettings = new CaptchaSettings(
      new ConfigService({ ...ctx.config, captcha: { ...ctx.config.captcha, storageNamespace: 'unbound' } }),
    );
    const unowned = new S3CaptchaAssetStorage(files, wrongSettings, db);
    await expect(unowned.list({})).rejects.toThrow('captcha.storage.unowned');
  });

  it('retries the same physical version after DELETE succeeds but PostgreSQL finalization fails', async () => {
    const templateId = await template();
    const c = await store.createDraft(templateId, generatorConfig);
    const bytes = Buffer.from('<svg/>'),
      id = randomUUID(),
      key = storage.objectKey(id);
    const receipt = await storage.putObject({ key, body: bytes, contentType: 'image/svg+xml' });
    await pool.query(
      `INSERT INTO captcha_asset(id,"templateId","configId","identityVersion",state,"storageKey","contentSHA256","objectVersionId","answerHash","answerNormalizedHash","expiresAt","gcDueAt")
      VALUES($1,$2,$3,'v2','abandoned',$4,$5,$6,'fixture','fixture',now()-interval '3 days',now()-interval '2 days')`,
      [id, templateId, c.id, key, digest(bytes), receipt.version],
    );
    await pool.query(
      `CREATE FUNCTION m3_fail_gc() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF OLD.id='` +
        id +
        `'::uuid THEN RAISE EXCEPTION 'fixture_gc'; END IF; RETURN OLD; END $$`,
    );
    await pool.query(
      'CREATE TRIGGER m3_fail_gc BEFORE DELETE ON captcha_asset FOR EACH ROW EXECUTE FUNCTION m3_fail_gc()',
    );
    try {
      await gc.sweep();
    } finally {
      await pool.query('DROP TRIGGER m3_fail_gc ON captcha_asset');
    }
    expect((await pool.query('SELECT state FROM captcha_asset WHERE id=$1', [id])).rows[0].state).toBe('gc_pending');
    expect(await storage.inspect(key, digest(bytes), receipt.version)).toBeNull();
    await pool.query('UPDATE captcha_asset SET "gcDueAt"=now() WHERE id=$1', [id]);
    await gc.sweep();
    expect((await pool.query('SELECT id FROM captcha_asset WHERE id=$1', [id])).rowCount).toBe(0);
  });

  it('replays the original batch receipt across partial object and slot cleanup, with no new work', async () => {
    const templateId = await template();
    const candidate = await store.createDraft(templateId, generatorConfig);
    const another = await store.createDraft(templateId, generatorConfig);
    const key = randomUUID();
    const receipt = await store.prepare(candidate.id, 2, easy, key);
    expect(await store.prepare(candidate.id, 2, easy, key.toUpperCase(), false)).toEqual(receipt);
    const read = async () =>
      (
        await pool.query<{ id: string; ordinal: number; state: string; batchSize: number; retryFailed: boolean }>(
          'SELECT id,ordinal,state,"batchSize","retryFailed" FROM captcha_build_slot WHERE "batchId"=$1 ORDER BY ordinal',
          [key],
        )
      ).rows;
    for (let i = 0; i < 8; i++) {
      await worker.poll();
      if ((await read()).every((r) => r.state === 'done')) break;
    }
    const batch = await read();
    expect(batch).toHaveLength(2);
    expect(batch.every((r) => r.state === 'done' && r.batchSize === 2 && r.retryFailed === false)).toBe(true);
    const { rows: objects } = await pool.query<{
      id: string;
      storageKey: string;
      objectVersionId: string;
      contentSHA256: string;
    }>(
      `SELECT a.id,a."storageKey",a."objectVersionId",a."contentSHA256" FROM captcha_asset a JOIN captcha_build_slot b ON a.id=b."winnerAssetId" WHERE b."batchId"=$1 ORDER BY b.ordinal`,
      [key],
    );
    expect(objects).toHaveLength(2);
    expect(objects.every((o) => Boolean(o.objectVersionId))).toBe(true);
    const retention = new RetentionService(db, config);
    async function expireAndCollect(index: number) {
      await pool.query(`UPDATE captcha_asset SET "expiresAt"=now()-interval '8 days' WHERE id=$1`, [objects[index].id]);
      await pool.query(`UPDATE captcha_build_slot SET "finishedAt"=now()-interval '9 days' WHERE id=$1`, [
        batch[index].id,
      ]);
      for (let i = 0; i < 5; i++) {
        await gc.sweep();
        await retention.sweep();
      }
    }
    try {
      await expireAndCollect(0);
      expect(await read()).toEqual([batch[1]]);
      expect(
        await storage.inspect(objects[0].storageKey, objects[0].contentSHA256, objects[0].objectVersionId),
      ).toBeNull();
      expect(
        await storage.inspect(objects[1].storageKey, objects[1].contentSHA256, objects[1].objectVersionId),
      ).toEqual({ version: objects[1].objectVersionId });
      expect(
        await Promise.all([
          store.prepare(candidate.id, 2, easy, key, false),
          store.prepare(candidate.id, 2, easy, key),
        ]),
      ).toEqual([receipt, receipt]);
      await expect(store.prepare(candidate.id, 1, easy, key)).rejects.toMatchObject({ status: 409 });
      await expect(store.prepare(candidate.id, 2, easy, key, true)).rejects.toMatchObject({ status: 409 });
      await expect(store.prepare(candidate.id, 2, CaptchaDifficulty.HARD, key)).rejects.toMatchObject({ status: 409 });
      await expect(store.prepare(another.id, 2, easy, key)).rejects.toMatchObject({ status: 409 });
      expect(await read()).toEqual([batch[1]]);
      await expireAndCollect(1);
      expect(await read()).toHaveLength(0);
      // The bounded receipt horizon ends only after the final slot is eligible and has actually gone.
      await store.prepare(candidate.id, 2, easy, key);
      const replacement = await read();
      expect(replacement).toHaveLength(2);
      expect(replacement.every((r) => r.state === 'pending' && !batch.some((original) => original.id === r.id))).toBe(
        true,
      );
    } finally {
      await retention.onModuleDestroy();
    }
  });
});
