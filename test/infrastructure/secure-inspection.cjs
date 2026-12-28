// @ts-check
// Only the disposable runner may call these helpers. The source inventory remains in memory.
const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash, createHmac } = require('node:crypto');
const { join } = require('node:path');
const { writeFileSync } = require('node:fs');
const { ConfigService } = require('@nestjs/config');
const { drizzle } = require('drizzle-orm/node-postgres');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectVersionsCommand,
  DeleteObjectCommand,
  GetBucketVersioningCommand,
} = require('@aws-sdk/client-s3');
const {
  assertOwnedDatabase,
  OWNER_LABEL,
  RUN_LABEL,
  ROLE_LABEL,
  NONCE_LABEL,
  OWNER,
  nonceHash,
} = require('./ownership.cjs');
const { withPostgres } = require('./readiness.cjs');
const { grantInspection } = require('./pg-grants.cjs');
const { mount } = require('./secure-services.cjs');
const dist = join(__dirname, '../../dist/apps/backend/apps/backend/src');

/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Context */
/** @typedef {ReturnType<Awaited<ReturnType<typeof import('./secure-services.cjs').secureServices>>['config']>['s3']} Storage */
/** @typedef {{key:string,version:string,size:number,sha256:string}} Entry */
/** @typedef {{ownerId:string,namespace:string,pepperId:string,templateId:string,configId:string,answer:string,markerVersion:string,keyMarker:string|null,versionMarker:string|null,objects:Entry[]}} Stock */
/** @typedef {{s3:Storage,sourceRunId?:string,sourceNonce?:string}} StorageOptions */
/** @typedef {{activeKeyId:string,keys:Record<string,string>}} KeyRing */

/** The synthetic custodian retains the previous bytes in memory. The inspection
 * image receives only independent version references, never either key ring.
 * @param {KeyRing} before @param {KeyRing} after */
function assertFreshMaterial(before, after) {
  for (const { activeKeyId, keys } of [before, after]) {
    if (!Object.hasOwn(keys, activeKeyId)) throw new Error('MATERIAL_MISSING');
    for (const [id, value] of Object.entries(keys)) {
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) ||
        typeof value !== 'string' ||
        !/^[A-Za-z0-9+/]{43}=$/.test(value) ||
        Buffer.from(value, 'base64').toString('base64') !== value
      ) {
        throw new Error('MATERIAL_INVALID');
      }
    }
  }
  if (Object.hasOwn(before.keys, after.activeKeyId)) throw new Error('WRITE_KEY_REUSED');
  if (Object.values(before.keys).includes(after.keys[after.activeKeyId])) throw new Error('MATERIAL_REUSED');
  for (const [id, value] of Object.entries(before.keys)) {
    if (!Object.hasOwn(after.keys, id)) throw new Error('MATERIAL_MISSING');
    if (after.keys[id] !== value) throw new Error('MATERIAL_CHANGED');
  }
  const expected = Object.keys(before.keys).length + 1;
  if (Object.keys(after.keys).length !== expected || new Set(Object.values(after.keys)).size !== expected)
    throw new Error('MATERIAL_INVALID');
}

const secret = () => randomBytes(24).toString('hex');
/** @param {Buffer} bytes */
function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
/** @param {Context} ctx @param {StorageOptions} options */
async function ownedStorage(ctx, options) {
  const { s3, sourceRunId = ctx.runId, sourceNonce = ctx.nonce } = options;
  const objects = ctx.containers.objects;
  assert(objects?.id && s3.caFile);
  const info = JSON.parse(
    await ctx.docker(['inspect', '--type', 'container', '--format', '{{json .Config.Labels}}', objects.id]),
  );
  const ports = JSON.parse(
    await ctx.docker(['inspect', '--type', 'container', '--format', '{{json .NetworkSettings.Ports}}', objects.id]),
  );
  assert(
    info[OWNER_LABEL] === OWNER &&
      info[RUN_LABEL] === sourceRunId &&
      info[ROLE_LABEL] === 'objects' &&
      info[NONCE_LABEL] === nonceHash(sourceNonce),
    'Unowned storage',
  );
  const bindings = ports['9000/tcp'];
  assert(
    bindings?.length === 1 &&
      bindings[0].HostIp === '127.0.0.1' &&
      s3.endpoint === 'https://localhost:' + bindings[0].HostPort &&
      s3.bucket === 'm0-' + sourceRunId,
    'Unbound storage',
  );
  return storageClient(s3);
}
/** @param {Storage} s3 */
function storageClient(s3) {
  const { S3ModuleFuncOptions } = require(join(dist, 'options/s3.module.options.js'));
  return new S3Client({
    ...S3ModuleFuncOptions(new ConfigService({ host: { environment: 'production' }, s3 })).config,
    maxAttempts: 1,
  });
}
/** @param {Context} ctx */
const requestOptions = (ctx) => ({ abortSignal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10000)]) });

/** @param {Context} ctx @param {StorageOptions & {namespace:string,pepperId:string,hashPepper:string}} settings
 * @returns {Promise<Stock>} */
async function seedInspectionStock(ctx, settings) {
  const { namespace, pepperId, hashPepper, s3 } = settings;
  assert(namespace === ctx.runId && hashPepper && pepperId);
  const client = await ownedStorage(ctx, settings);
  const Bucket = s3.bucket,
    Prefix = namespace + '/captcha/';
  const answer = randomBytes(4).toString('hex');
  const answerHash = createHmac('sha256', hashPepper)
    .update('answer:' + answer)
    .digest('hex');
  try {
    const previous = await client.send(new ListObjectVersionsCommand({ Bucket, Prefix }), requestOptions(ctx));
    assert((previous.Versions?.length ?? 0) <= 1 && !previous.DeleteMarkers?.length && !previous.IsTruncated);
    return await withPostgres(ctx.dsn, ctx.signal, async (db) => {
      await assertOwnedDatabase(db, ctx.dsn, ctx.proofPath);
      const state = await db.query(
        'SELECT (SELECT count(*) FROM captcha_template)+(SELECT count(*) FROM captcha_policy) AS n',
      );
      assert(Number(state.rows[0].n) === 0);
      // The earlier smoke's scheduled GC can have bound its namespace already.
      // Reuse only a matching, otherwise empty binding after those writers stopped.
      const { rows: cursors } = await db.query(
        'SELECT namespace,"ownerId","keyMarker","versionMarker" FROM captcha_gc_cursor LIMIT 2',
      );
      const marker = previous.Versions?.[0];
      assert(cursors.length === (marker ? 1 : 0));
      const ownerId = marker ? String(cursors[0].ownerId) : randomUUID();
      const Key = Prefix + 'owner-v2';
      let markerVersion;
      if (marker) {
        assert(
          cursors[0].namespace === namespace && cursors[0].keyMarker === null && cursors[0].versionMarker === null,
        );
        assert(
          marker.Key === Key &&
            marker.IsLatest &&
            marker.VersionId &&
            marker.VersionId !== 'null' &&
            marker.Size === 36,
        );
        const check = await client.send(
          new GetObjectCommand({ Bucket, Key, VersionId: marker.VersionId }),
          requestOptions(ctx),
        );
        assert(check.Body && check.VersionId === marker.VersionId && check.ContentLength === 36);
        assert(Buffer.from(ownerId, 'ascii').equals(await check.Body.transformToByteArray()));
        markerVersion = marker.VersionId;
      } else {
        const { VersionId } = await client.send(
          new PutObjectCommand({
            Bucket,
            Key,
            Body: Buffer.from(ownerId, 'ascii'),
            IfNoneMatch: '*',
            ContentType: 'text/plain',
          }),
          requestOptions(ctx),
        );
        assert(VersionId && VersionId !== 'null');
        markerVersion = VersionId;
      }
      await assertOwnedDatabase(db, ctx.dsn, ctx.proofPath);
      await db.query('BEGIN');
      try {
        if (!marker)
          await db.query('INSERT INTO captcha_gc_cursor(namespace,"ownerId") VALUES ($1,$2)', [namespace, ownerId]);
        await db.query(`INSERT INTO captcha_policy(context,"poolLowWatermark","poolTargetSize") VALUES ('login',1,8)`);
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
      // Only the image and its answer are controlled by the fixture. The release
      // handlers and repositories own draft validation, readiness and activation.
      const captcha = join(dist, 'modules/captcha');
      const { CaptchaSettings } = require(join(captcha, 'infrastructure/captcha-settings.js'));
      const { PostgresCaptchaPool } = require(join(captcha, 'infrastructure/repositories/captcha-pool.drizzle.js'));
      const { CaptchaRepositoryDrizzle } = require(
        join(captcha, 'infrastructure/repositories/captcha.repository.drizzle.js'),
      );
      const { S3CaptchaAssetStorage } = require(join(captcha, 'infrastructure/storage/s3-captcha-asset-storage.js'));
      const { FileAdapter } = require(join(dist, 'modules/file/infrastructure/adapters/s3.adapter.js'));
      const { SvgTextCaptchaGenerator } = require(
        join(captcha, 'infrastructure/generators/svg-text-captcha.generator.js'),
      );
      const {
        CreateCaptchaTemplateHandler,
        CreateCaptchaConfigDraftHandler,
        EnqueueCaptchaGenerationBatchHandler,
        ActivateCaptchaConfigHandler,
      } = require(join(captcha, 'application/handlers/captcha.handlers.js'));
      const config = new ConfigService({
        host: { environment: 'production' },
        s3,
        captcha: { ...ctx.config.captcha, issuanceEnabled: false, generationEnabled: true },
      });
      const deployment = new CaptchaSettings(config);
      assert(
        deployment.pepperId === pepperId &&
          deployment.namespace === namespace &&
          hashPepper === ctx.config.captcha.hashPepper,
      );
      const database = drizzle(db);
      const repo = new CaptchaRepositoryDrizzle(database);
      const pool = new PostgresCaptchaPool(database, deployment);
      const storage = new S3CaptchaAssetStorage(new FileAdapter(config, client), deployment, database);
      const template = await new CreateCaptchaTemplateHandler(repo).execute({
        input: { code: 'svg-text-ru-v1', name: 'Fixture' },
      });
      const templateId = String(template.id);
      const draft = await new CreateCaptchaConfigDraftHandler(repo, new SvgTextCaptchaGenerator(), pool).execute({
        templateId,
        configJson: { length: answer.length, alphabet: '0123456789abcdef' },
      });
      const configId = String(draft.id);
      assert(draft.status === 'draft' && draft.version === 1 && !draft.activatedAt);
      const enqueue = new EnqueueCaptchaGenerationBatchHandler(pool);
      const activate = () => new ActivateCaptchaConfigHandler(pool).execute({ configId, expectedActiveConfigId: null });
      const difficulties = ['easy', 'medium', 'hard'];
      for (const difficulty of difficulties) {
        const receipt = await enqueue.execute({
          configId,
          count: 8,
          difficulty,
          requestId: randomUUID(),
          retryFailed: false,
        });
        assert(receipt.queued && receipt.count === 8 && receipt.difficulty === difficulty);
      }
      await pool.replenish();
      assert((await repo.findConfigById(configId))?.status === 'preparing');
      await assert.rejects(activate(), { message: 'captcha.config.changed' });
      assert((await repo.findActiveConfig(templateId)) === null);
      /** @type {Entry[]} */
      const objects = [];
      const body = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><text x="20" y="40">' + answer + '</text></svg>',
      );
      // Serial claims share one proven control session. Only a verified version
      // may complete a slot, with the original owner, generation and lease.
      for (let n = 0; n < 8 * difficulties.length; n++) {
        ctx.signal.throwIfAborted();
        const slot = await pool.claim();
        assert(
          slot &&
            slot.configId === configId &&
            slot.templateId === templateId &&
            difficulties.includes(slot.difficulty),
        );
        const id = randomUUID(),
          key = storage.objectKey(id),
          sha256 = digest(body);
        const candidate = { id, storageKey: key, contentSHA256: sha256, objectVersionId: null };
        assert(await pool.stage(slot, candidate, { answerHash, answerNormalizedHash: answerHash }));
        const { version } = await storage.putObject({ key, body, contentType: 'image/svg+xml' });
        assert(version && version !== 'null');
        const checked = await storage.inspect(key, sha256, version);
        assert(checked?.version === version);
        assert(await pool.finish(slot, candidate, version));
        objects.push({ key, version, size: body.length, sha256 });
      }
      const stock = await pool.stock(configId);
      assert.equal(stock.length, difficulties.length);
      for (const difficulty of difficulties) {
        assert(
          stock.some(
            (/** @type {{difficulty:string,size:number}} */ row) => row.difficulty === difficulty && row.size === 8,
          ),
        );
      }
      assert((await pool.claim()) === null);
      await pool.replenish();
      assert((await repo.findConfigById(configId))?.status === 'ready');
      await assertOwnedDatabase(db, ctx.dsn, ctx.proofPath);
      const activated = await activate();
      assert(
        activated.status === 'active' &&
          activated.activatedAt &&
          (await repo.findActiveConfig(templateId))?.id === configId,
      );
      objects.sort((a, b) => (a.key < b.key ? -1 : 1));
      return {
        ownerId,
        namespace,
        pepperId,
        templateId,
        configId,
        answer,
        markerVersion,
        objects,
        keyMarker: null,
        versionMarker: null,
      };
    });
  } finally {
    client.destroy();
  }
}

/** Read the source before freezing its external manifest. A destination cannot attest to itself.
 * @param {Context} ctx @param {StorageOptions & {stock:Stock}} options @returns {Promise<Stock>} */
async function refreshInspectionStock(ctx, options) {
  const { s3, stock } = options;
  assert(stock.namespace === ctx.runId);
  const client = await ownedStorage(ctx, options);
  const Prefix = stock.namespace + '/captcha/',
    Bucket = s3.bucket;
  try {
    const page = await client.send(new ListObjectVersionsCommand({ Bucket, Prefix }), requestOptions(ctx));
    assert(
      !page.IsTruncated &&
        !page.DeleteMarkers?.length &&
        page.Versions?.some((v) => v.Key === Prefix + 'owner-v2' && v.VersionId === stock.markerVersion),
    );
    /** @type {Entry[]} */
    const objects = [];
    for (const entry of page.Versions ?? []) {
      const { Key, VersionId } = entry;
      assert(Key && entry.IsLatest && VersionId && VersionId !== 'null');
      if (Key === Prefix + 'owner-v2') continue;
      assert(Key.startsWith(Prefix + 'v2/'));
      const read = await client.send(new GetObjectCommand({ Bucket, Key, VersionId }), requestOptions(ctx));
      assert(read.Body && read.VersionId === VersionId && entry.Size && entry.Size <= 1024 * 1024);
      const bytes = Buffer.from(await read.Body.transformToByteArray());
      assert(bytes.length === entry.Size);
      objects.push({ key: Key, version: VersionId, size: bytes.length, sha256: digest(bytes) });
    }
    const cursor = await withPostgres(ctx.dsn, ctx.signal, async (db) => {
      await assertOwnedDatabase(db, ctx.dsn, ctx.proofPath);
      const { rows } = await db.query(
        'SELECT "keyMarker","versionMarker" FROM captcha_gc_cursor WHERE namespace=$1 AND "ownerId"=$2',
        [stock.namespace, stock.ownerId],
      );
      assert(rows.length === 1);
      return rows[0];
    });
    return { ...stock, objects, keyMarker: cursor.keyMarker, versionMarker: cursor.versionMarker };
  } finally {
    client.destroy();
  }
}

/** @param {Context} ctx @param {StorageOptions & {namespace:string}} settings */
async function createReader(ctx, settings) {
  const guard = await ownedStorage(ctx, settings);
  guard.destroy();
  assert(settings.namespace === (settings.sourceRunId ?? ctx.runId));
  const bucket = 'arn:aws:s3:::' + settings.s3.bucket;
  const prefix = settings.namespace + '/captcha/';
  const policy = {
    Version: '2012-10-17',
    Statement: [
      { Effect: 'Allow', Action: ['s3:GetBucketVersioning', 's3:GetBucketLocation'], Resource: [bucket] },
      {
        Effect: 'Allow',
        Action: ['s3:ListBucket', 's3:ListBucketVersions'],
        Resource: [bucket],
        Condition: { StringLike: { 's3:prefix': [prefix + '*'] } },
      },
      {
        Effect: 'Allow',
        Action: ['s3:GetObject', 's3:GetObjectVersion'],
        Resource: [bucket + '/' + prefix + 'owner-v2', bucket + '/' + prefix + 'v2/*'],
      },
    ],
  };
  const credentials = await fixtureAccount(ctx, policy);
  const { bucket: Bucket, region, forcePathStyle } = settings.s3;
  return {
    endpoint: 'https://objects:9000',
    bucket: Bucket,
    region,
    forcePathStyle,
    ...credentials,
    caFile: '/run/secrets/template/objects.crt',
  };
}

/** @param {Context} ctx @param {object} policy */
async function fixtureAccount(ctx, policy) {
  const accessKey = 'inspect' + randomBytes(12).toString('hex'),
    secretKey = secret();
  try {
    await ctx.docker([
      'exec',
      '--env',
      'ID=' + accessKey,
      '--env',
      'SECRET=' + secretKey,
      '--env',
      'POLICY=' + JSON.stringify(policy),
      ctx.containers.objects.id,
      'sh',
      '-ec',
      'umask 077; printf "%s" "$POLICY" > "/root/.mc/$ID.json"; mc admin policy create local "$ID" "/root/.mc/$ID.json"; mc admin user add local "$ID" "$SECRET"; mc admin policy attach local "$ID" --user "$ID"',
    ]);
  } catch {
    throw new Error('INSPECTION_STORAGE_READER_FAILED');
  }
  return { accessKey, secretKey };
}

/** @param {Context} ctx @param {boolean} beforeMaintenance */
async function readers(ctx, beforeMaintenance) {
  const suffix = randomBytes(6).toString('hex');
  const snapshot = { username: 'snap_' + suffix, password: secret() };
  const recovery = { username: 'restore_' + suffix, password: secret() };
  await withPostgres(ctx.dsn, ctx.signal, async (db) => {
    await assertOwnedDatabase(db, ctx.dsn, ctx.proofPath);
    for (const login of [snapshot, recovery]) {
      assert(/^[a-z]+_[a-f0-9]{12}$/.test(login.username) && /^[a-f0-9]{48}$/.test(login.password));
      await db.query('CREATE ROLE ' + login.username + " LOGIN PASSWORD '" + login.password + "'");
    }
    await grantInspection(db, { snapshot: snapshot.username, recovery: recovery.username }, beforeMaintenance);
  });
  return { snapshot, recovery };
}

/** @typedef {StorageOptions & {namespace:string,pepperId:string,challengeTtlSeconds:number,activeKeyId:string,historicalKeyIds:string[],stock:Stock,verifyRestore:boolean,negative?:boolean,beforeMaintenance?:boolean,serviceDatabase?:{username:string,password:string}}} Inspection */
/** @typedef {{operationId:string,cut:string,pepperVersion:string,activeKeyVersion:string,historicalKeys:{id:string,version:string}[]}} Versions */
/** @type {WeakMap<Stock,{reference:string,versions:Versions}>} */
const manifests = new WeakMap();

/** A second private bucket on this run's tmpfs MinIO. Its marker and one object
 * deliberately match the source byte for byte. The other source assets stay put.
 * @param {Context} ctx @param {Inspection} settings
 * @param {Awaited<ReturnType<typeof createReader>>} reader
 * @param {(bucket:string,version:string)=>Promise<void>} rejectTarget */
async function checkBucketIsolation(ctx, settings, reader, rejectTarget) {
  const { s3, stock, sourceRunId, sourceNonce } = settings;
  assert(sourceRunId && sourceRunId !== ctx.runId && sourceNonce && stock.namespace === sourceRunId);
  assert(stock.objects.length >= 2 && reader.bucket === s3.bucket && s3.forcePathStyle);
  const Bucket = s3.bucket + '-guard-' + randomBytes(8).toString('hex');
  const Prefix = sourceRunId + '/captcha/';
  const marker = {
    key: Prefix + 'owner-v2',
    version: stock.markerVersion,
    size: 36,
    sha256: digest(Buffer.from(stock.ownerId, 'ascii')),
  };
  const [image, sourceOnly] = stock.objects;
  assert(image.key.startsWith(Prefix + 'v2/') && image.key !== sourceOnly.key);
  const runtime = await ownedStorage(ctx, settings);
  const inspection = storageClient({ ...s3, accessKey: reader.accessKey, secretKey: reader.secretKey });
  /** @param {S3Client} client @param {string} bucket @param {Entry} entry @param {boolean} [current] */
  const read = async (client, bucket, entry, current = false) => {
    const result = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: entry.key, VersionId: current ? undefined : entry.version }),
      requestOptions(ctx),
    );
    assert(
      result.Body &&
        result.VersionId === entry.version &&
        result.ContentLength === entry.size &&
        entry.size <= 1024 * 1024,
    );
    const bytes = Buffer.from(await result.Body.transformToByteArray());
    assert(bytes.length === entry.size && digest(bytes) === entry.sha256);
    return bytes;
  };
  /** @param {Promise<unknown>} request */
  const denied = async (request) => {
    try {
      await request;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === 'AccessDenied' &&
        '$metadata' in error &&
        /** @type {{httpStatusCode?:number}} */ (error.$metadata).httpStatusCode === 403
      )
        return;
    }
    throw new Error('ISOLATED_BUCKET_ACCESS_UNCONFIRMED');
  };
  let accountId;
  /** @type {S3Client | undefined} */
  let witness;
  try {
    // The local alias and the data volume belong to the verified objects
    // container. Never reuse an existing bucket or modify the source policy.
    await ctx.docker([
      'exec',
      '--env',
      'GUARD=' + Bucket,
      ctx.containers.objects.id,
      'sh',
      '-ec',
      'test "$GUARD" != "$BUCKET"; mc mb local/"$GUARD"; mc version enable local/"$GUARD"',
    ]);
    const arn = 'arn:aws:s3:::' + Bucket;
    const credentials = await fixtureAccount(ctx, {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: ['s3:GetBucketVersioning', 's3:GetBucketLocation', 's3:ListBucketVersions'],
          Resource: [arn],
        },
        {
          Effect: 'Allow',
          Action: ['s3:PutObject', 's3:GetObject', 's3:GetObjectVersion'],
          Resource: [arn + '/' + marker.key, arn + '/' + image.key],
        },
      ],
    });
    accountId = credentials.accessKey;
    const isolated = storageClient({ ...s3, ...credentials, bucket: Bucket });
    witness = isolated;
    assert((await isolated.send(new GetBucketVersioningCommand({ Bucket }), requestOptions(ctx))).Status === 'Enabled');
    /** @param {Entry} original */
    const mirror = async (original) => {
      const Body = await read(runtime, s3.bucket, original);
      const { VersionId } = await isolated.send(
        new PutObjectCommand({ Bucket, Key: original.key, Body, IfNoneMatch: '*' }),
        requestOptions(ctx),
      );
      assert(VersionId && VersionId !== 'null' && VersionId !== original.version);
      return { ...original, version: VersionId };
    };
    const newMarker = await mirror(marker);
    const newImage = await mirror(image);
    const intact = async () => {
      const list = await isolated.send(new ListObjectVersionsCommand({ Bucket, Prefix }), requestOptions(ctx));
      assert(!list.IsTruncated && !list.DeleteMarkers?.length && list.Versions?.length === 2);
      for (const entry of [newMarker, newImage]) {
        assert(list.Versions.some((v) => v.IsLatest && v.Key === entry.key && v.VersionId === entry.version));
        await read(isolated, Bucket, entry);
      }
      await read(isolated, Bucket, newMarker, true);
      for (const entry of [marker, image, sourceOnly]) await read(inspection, s3.bucket, entry);
    };
    await intact();
    // These are explicit IAM probes outside the CLI. Even an unexpected allow
    // cannot overwrite the existing key or delete a surviving version.
    for (const actor of [runtime, inspection]) {
      await denied(actor.send(new GetBucketVersioningCommand({ Bucket }), requestOptions(ctx)));
      await denied(read(actor, Bucket, newMarker, true));
      await denied(read(actor, Bucket, newImage));
      await denied(
        actor.send(
          new PutObjectCommand({ Bucket, Key: image.key, Body: Buffer.from('probe'), IfNoneMatch: '*' }),
          requestOptions(ctx),
        ),
      );
      await denied(
        actor.send(new DeleteObjectCommand({ Bucket, Key: image.key, VersionId: image.version }), requestOptions(ctx)),
      );
    }
    await rejectTarget(Bucket, newImage.version);
    await intact();
  } finally {
    runtime.destroy();
    inspection.destroy();
    witness?.destroy();
    if (accountId)
      await ctx.docker(['exec', ctx.containers.objects.id, 'mc', 'admin', 'user', 'disable', 'local', accountId]);
  }
}

/** @param {Context} ctx @param {string} backend @param {Inspection} settings */
async function runSecureInspection(ctx, backend, settings) {
  if (settings.beforeMaintenance)
    assert(settings.verifyRestore && settings.negative === false && !settings.serviceDatabase);
  const login = await readers(ctx, settings.beforeMaintenance === true);
  try {
    await inspectWithReaders(ctx, backend, settings, login);
  } finally {
    await withPostgres(ctx.dsn, ctx.signal, async (db) => {
      await assertOwnedDatabase(db, ctx.dsn, ctx.proofPath);
      for (const role of [login.recovery, login.snapshot]) await db.query('ALTER ROLE ' + role.username + ' NOLOGIN');
    });
  }
}

/** @param {Context} ctx @param {string} backend @param {Inspection} settings
 * @param {Awaited<ReturnType<typeof readers>>} login */
async function inspectWithReaders(ctx, backend, settings, login) {
  assert(ctx.pgTLS);
  const suffix = randomBytes(3).toString('hex');
  const database = {
    host: 'postgres',
    port: 5432,
    db: ctx.dsn.database,
    ssl: true,
    caFile: '/run/secrets/template/pg.crt',
  };
  const common = { role: 'inspect', host: { environment: 'production' } };
  const manifestFile = '/run/secrets/template/restore.ndjson';
  const pgCA = ctx.pgTLS.caFile;
  /** @param {string} name @param {'snapshot'|'verify-restore'} action @param {object} config @param {string} expected @param {string} [manifest] @param {string} [fault] */
  async function check(name, action, config, expected, manifest, fault) {
    const alias = 'inspect-' + suffix + '-' + name;
    const cfg = join(ctx.tempDir, alias + '.json');
    writeFileSync(cfg, JSON.stringify(config), { flag: 'wx', mode: 0o644 });
    const args = [
      '--env',
      'APP_PROFILE=production',
      '--env',
      'CONFIG_FILE=/fixture/profile.json',
      ...mount(cfg, '/fixture/profile.json'),
      ...mount(pgCA, database.caFile),
      ...mount(join(__dirname, 'secure-inspection-driver.cjs'), '/fixture/inspect.cjs'),
    ];
    if (manifest) {
      const path = join(ctx.tempDir, alias + '.ndjson');
      writeFileSync(path, manifest, { flag: 'wx', mode: 0o444 });
      args.push(...mount(path, manifestFile), ...mount(settings.s3.caFile, '/run/secrets/template/objects.crt'));
    } else args.push('--tmpfs', '/run/inspection:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700');
    const app = await ctx.addContainer(
      alias,
      backend,
      args,
      [],
      ['node', '/fixture/inspect.cjs', action, expected, ...(fault ? [fault] : [])],
    );
    const code = await ctx.docker(['wait', app.id], 70000);
    const result = await ctx.docker(['logs', app.id]);
    assert(code === '0' && result === 'INSPECTION_CONFIRMED', 'Inspection fixture failed: ' + name);
  }
  if (!settings.beforeMaintenance) {
    const snapshot = { ...common, database: { ...database, ...login.snapshot }, inspection: { action: 'snapshot' } };
    await check('snapshot', 'snapshot', snapshot, 'OK');
    await check(
      'wrong-login',
      'snapshot',
      { ...snapshot, database: { ...database, ...login.recovery } },
      'INSPECTION_UNAVAILABLE',
    );
    if (settings.serviceDatabase) {
      const { username, password } = settings.serviceDatabase;
      await check(
        'backend-login',
        'snapshot',
        { ...snapshot, database: { ...database, username, password } },
        'INSPECTION_UNAVAILABLE',
      );
    }
  }
  if (!settings.verifyRestore) return;
  const { namespace, pepperId, challengeTtlSeconds, activeKeyId, historicalKeyIds, stock } = settings;
  const storage = await ownedStorage(ctx, settings);
  let readerId;
  try {
    const s3 = await createReader(ctx, settings);
    readerId = s3.accessKey;
    const profile = {
      ...common,
      database: { ...database, ...login.recovery },
      inspection: { action: 'verify-restore', manifestFile },
      s3,
    };
    const { host, port, db } = database;
    const { endpoint, bucket, region, forcePathStyle } = s3;
    const binding = {
      v: 1,
      target: { host, port, database: db, endpoint, bucket, region, forcePathStyle },
      namespace,
      ownerId: stock.ownerId,
      markerVersion: stock.markerVersion,
      keyMarker: stock.keyMarker,
      versionMarker: stock.versionMarker,
      pepperId,
      challengeTtlSeconds,
      activeKeyId,
      configurations: [
        { id: stock.configId, templateId: stock.templateId, version: 1, difficulties: ['easy', 'hard', 'medium'] },
      ],
    };
    // The maintenance check must use the same externally held cut and secret
    // references as the first check, even though its login credentials are new.
    const reference = digest(Buffer.from(JSON.stringify([binding, historicalKeyIds, stock.objects])));
    const held = manifests.get(stock);
    if (held) assert(held.reference === reference, 'Inspection binding changed');
    const versions = held?.versions ?? {
      operationId: randomUUID(),
      cut: randomUUID(),
      pepperVersion: randomUUID(),
      activeKeyVersion: randomUUID(),
      historicalKeys: historicalKeyIds.map((id) => ({ id, version: randomUUID() })),
    };
    const header = { ...binding, ...versions };
    /** @param {string} name @param {string} result @param {object} [change] @param {Partial<Entry>} [item] @param {string} [fault] */
    const verify = (name, result, change = {}, item = {}, fault) =>
      check(
        name,
        'verify-restore',
        profile,
        result,
        [{ ...header, ...change }, { ...stock.objects[0], ...item }, ...stock.objects.slice(1)]
          .map((row) => JSON.stringify(row) + '\n')
          .join(''),
        fault,
      );
    const inventory = async () => {
      const page = await storage.send(
        new ListObjectVersionsCommand({ Bucket: bucket, Prefix: namespace + '/captcha/' }),
        requestOptions(ctx),
      );
      assert(!page.IsTruncated);
      return digest(Buffer.from(JSON.stringify([page.Versions, page.DeleteMarkers])));
    };
    assert(stock.objects.length > 0);
    const before = await inventory();
    if (settings.negative !== false) {
      await verify('target', 'TARGET_MISMATCH', { target: { ...header.target, endpoint: 'https://wrong.invalid' } });
      await verify('owner', 'STORAGE_OWNER_MISMATCH', { ownerId: randomUUID() });
      await verify('marker', 'STORAGE_OWNER_MISMATCH', { markerVersion: randomUUID() });
      await verify('pepper', 'PEPPER_MISMATCH', { pepperId: 'unavailable' });
      if (historicalKeyIds.length) await verify('reused', 'WRITE_KEY_REUSED', { activeKeyId: historicalKeyIds[0] });
      const hasHistory = await withPostgres(ctx.dsn, ctx.signal, async (db) => {
        await assertOwnedDatabase(db, ctx.dsn, ctx.proofPath);
        const row = await db.query(`SELECT EXISTS(SELECT FROM mail_payload WHERE "expiresAt">now())
          OR EXISTS(SELECT FROM mail WHERE "requestKeyId" IS NOT NULL) OR EXISTS(SELECT FROM mail_operator_action) AS present`);
        return row.rows[0].present;
      });
      if (hasHistory) await verify('missing-key', 'KEY_SET_INCOMPLETE', { historicalKeys: [] });
      if (!settings.beforeMaintenance && settings.sourceRunId && settings.sourceRunId !== ctx.runId) {
        await checkBucketIsolation(ctx, settings, s3, async (bucket, version) => {
          const target = { ...header.target, bucket };
          await verify('foreign-bucket', 'TARGET_MISMATCH', { target });
          // If both inputs were misrouted together, MinIO must still refuse
          // the real inspection login even though the destination names agree.
          await check(
            'foreign-profile',
            'verify-restore',
            { ...profile, s3: { ...s3, bucket } },
            'INSPECTION_UNAVAILABLE',
            [{ ...header, target }, ...stock.objects].map((row) => JSON.stringify(row) + '\n').join(''),
          );
          await verify('foreign-version', 'STORAGE_VERSION_MISMATCH', {}, { version });
        });
      } else {
        await verify('version', 'STORAGE_VERSION_MISMATCH', {}, { version: randomUUID() });
      }
      await verify('size', 'STORAGE_SIZE_MISMATCH', {}, { size: stock.objects[0].size + 1 });
      await verify('digest', 'STORAGE_DIGEST_MISMATCH', {}, { sha256: '0'.repeat(64) });
      for (const [fault, reason] of [
        ['missing-marker', 'STORAGE_OWNER_MISMATCH'],
        ['delete-marker', 'STORAGE_DELETE_MARKER'],
        ['source-only', 'STORAGE_EXTRA_VERSION'],
        ['historical', 'STORAGE_VERSION_MISMATCH'],
        ['suspended', 'STORAGE_VERSIONING_DISABLED'],
        ['low', 'STOCK_LOW'],
      ])
        await verify('fault-' + fault, reason, {}, {}, fault);
    }
    await verify('full', 'OK');
    assert(before === (await inventory()), 'Inspection changed storage');
    manifests.set(stock, { reference, versions });
  } finally {
    storage.destroy();
    if (readerId)
      await ctx.docker(['exec', ctx.containers.objects.id, 'mc', 'admin', 'user', 'disable', 'local', readerId]);
  }
}
module.exports = { seedInspectionStock, refreshInspectionStock, runSecureInspection, assertFreshMaterial };
