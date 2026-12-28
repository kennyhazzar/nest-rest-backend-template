// @ts-check
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const https = require('node:https');
const { setTimeout: delay } = require('node:timers/promises');
const { ConfigService } = require('@nestjs/config');
const { Redis } = require('ioredis');
const { Worker, RedisConnection } = require('bullmq');
const {
  S3,
  PutObjectCommand,
  GetObjectCommand,
  GetBucketVersioningCommand,
  DeleteObjectCommand,
} = require('@aws-sdk/client-s3');
const { issueAuthority } = require('./tls-fixture.cjs');
const { checkSmtp } = require('./secure-io-smtp.cjs');
const { runEdgeChecks } = require('./secure-io-edge.cjs');

/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Context */
/** @typedef {ReturnType<Awaited<ReturnType<typeof import('./secure-services.cjs').secureServices>>['config']>} Services */
const dist = join(__dirname, '../../dist/apps/backend/apps/backend/src');

/** Only use endpoints issued for this disposable network.
 * @param {Context} context @param {Services} config
 */
function assertLocal(context, config) {
  const { containers } = context;
  const { worker, publisher, captcha, purge, denied } = config.redis;
  assert(purge && denied && config.throttle.namespace === context.runId);
  for (const entry of [worker, publisher, captcha, purge, denied]) {
    assert(entry.host === 'localhost' && entry.port === containers.broker.ports['6379']);
  }
  assert(config.throttle.redis.host === 'localhost' && config.throttle.redis.port === containers.quota.ports['6379']);
  assert(config.mailer.host === 'localhost' && config.mailer.port === containers.smtp.ports['1025']);
  assert(
    config.s3.endpoint === 'https://localhost:' + containers.objects.ports['9000'] &&
      config.s3.bucket === context.config.s3.bucket,
  );
}

/** @param {Context} context @param {ConfigService} config @param {string} wrongCa */
async function checkRedis(context, config, wrongCa) {
  const { redisConnection } = require(join(dist, 'options/redis-connection.js'));
  const { QUOTA_SCRIPT, AuthQuotaStorage } = require(join(dist, 'common/throttle/auth-quota.js'));
  const { MailQueuePublisher } = require(join(dist, 'modules/mail/infrastructure/mail-queue-publisher.js'));
  const { purgeLegacyQueues } = require(join(dist, 'modules/mail/infrastructure/legacy-queue-purge.js'));
  /** @param {'worker'|'publisher'|'captcha'|'purge'|'quota'} purpose @param {'ca'|'name'} [negative] */
  async function connect(purpose, negative) {
    /** @type {import('ioredis').RedisOptions} */
    const options = redisConnection(config, purpose);
    assert(options.tls && options.tls.rejectUnauthorized && options.tls.servername === 'localhost');
    if (negative === 'ca') options.tls.ca = readFileSync(wrongCa);
    if (negative === 'name') options.tls.servername = 'untrusted.invalid';
    const redis = new Redis({
      ...options,
      lazyConnect: true,
      connectTimeout: 3000,
      commandTimeout: 3000,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    let tlsFailure = false;
    redis.on('error', (error) => {
      if (/TLS_IDENTITY_INVALID|certificate|unable to verify/i.test(error.message)) tlsFailure = true;
    });
    try {
      if (negative) {
        await assert.rejects(redis.connect());
        assert(tlsFailure, 'Failure must be from peer validation');
        return;
      }
      await redis.connect();
      assert.equal(await redis.ping(), 'PONG');
      await assert.rejects(redis.get('other:' + context.runId), /NOPERM/);
      if (purpose === 'worker') {
        assert.equal(await redis.select(1), 'OK');
        await redis.get('bull:mail-v2:' + randomUUID());
      } else if (purpose === 'captcha') {
        const asset = randomUUID(),
          key = 'captcha:pool:v2:' + randomUUID();
        await redis.multi().sadd(key, asset).expire(key, 10).exec();
        assert.equal(await redis.scard(key), 1);
        assert.equal(await redis.spop(key), asset);
      } else if (purpose === 'quota') {
        const key = 'quota:v1:' + context.runId + ':probe:' + randomUUID();
        const take = () => redis.eval(QUOTA_SCRIPT, 1, key, 800, 2);
        // Same millisecond admissions are separate entries even if their wall-clock times coincide.
        const first = await Promise.all([take(), take(), take()]);
        assert.deepEqual(
          first.map((row) => Array.isArray(row) && row[0]),
          [1, 2, 3],
        );
        const original = await redis.get(key);
        const before = await redis.pttl(key);
        assert(before > 0 && before <= 800);
        await take();
        assert((await redis.get(key)) === original && (await redis.pttl(key)) <= before);
        await delay(850, undefined, { signal: context.signal });
        assert.equal(await redis.pttl(key), -2);
        assert.deepEqual(await take(), [1, 800]);
        await redis.set(key, 'invalid', 'PX', 5000);
        await assert.rejects(take(), /INVALID_QUOTA_STATE/);
      } else if (purpose === 'purge') {
        const request = {
          action: 'purge_legacy_queues',
          deploymentId: randomUUID(),
          database: 1,
          prefix: 'bull',
          exclusiveNamespaceConfirmed: true,
          allLegacyProcessesStopped: true,
        };
        await assert.rejects(purgeLegacyQueues(config, request), /legacy_purge_guard/);
        assert((await redis.set('bull:m3-cutover-owner', request.deploymentId, 'NX')) === 'OK');
        assert.deepEqual(await purgeLegacyQueues(config, request), { removed: 0, queues: 3 });
      }
    } finally {
      redis.disconnect();
    }
  }
  for (const purpose of /** @type {const} */ (['worker', 'publisher', 'captcha', 'purge', 'quota'])) {
    context.signal.throwIfAborted();
    await connect(purpose);
    await connect(purpose, 'ca');
    await connect(purpose, 'name');
  }
  const digest = randomBytes(32).toString('hex');
  for (const restart of [false, true]) {
    const connection = new Redis({
      ...redisConnection(config, 'quota'),
      lazyConnect: true,
      connectTimeout: 3000,
      commandTimeout: 3000,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    connection.on('error', () => undefined);
    const storage = new AuthQuotaStorage(connection, context.runId);
    const take = () => storage.increment('quota:v1:forgot:' + digest, 900_000, 3, 900_000, 'default');
    try {
      await connection.connect();
      if (!restart) for (let count = 1; count <= 3; count++) assert.equal((await take()).totalHits, count);
      assert((await take()).isBlocked, 'An active block must survive a new backend client');
      if (restart) {
        await connection.set('quota:v1:' + context.runId + ':forgot:' + digest, 'corrupt', 'PX', 5000);
        await assert.rejects(take(), (e) => !!e && typeof e === 'object' && 'status' in e && e.status === 503);
      }
    } finally {
      await storage.onApplicationShutdown();
    }
  }
  const publisher = new MailQueuePublisher(config);
  try {
    assert.equal(await publisher.getJobState(randomUUID()), 'unknown');
  } finally {
    await publisher.onApplicationShutdown();
  }
  const blocked = config.getOrThrow('redis.denied');
  const denied = new ConfigService({
    host: { environment: 'production' },
    delivery: { workersEnabled: false },
    redis: { worker: blocked, publisher: blocked, purge: blocked },
  });
  const { queueConnection } = require(join(dist, 'options/queue-redis.js'));
  const options = { ...queueConnection(denied, 'worker'), retryStrategy: () => null, connectTimeout: 3000 };
  const probe = new Redis({ ...options, db: 0, lazyConnect: true, commandTimeout: 3000 });
  probe.on('error', () => undefined);
  const refused = new MailQueuePublisher(denied);
  try {
    await probe.connect();
    assert((await probe.info()).includes('redis_version:'));
    await assert.rejects(probe.select(1), /NOPERM/);
    const eventId = randomUUID();
    await assert.rejects(
      refused.add('submit', { v: 1, eventId, generation: 1 }, { jobId: eventId }),
      /broker_unavailable/,
    );
    assert.equal(
      await probe.exists('bull:mail-v2:' + eventId),
      0,
      'The failed publisher must never write to database zero',
    );
    await assert.rejects(
      purgeLegacyQueues(denied, {
        action: 'purge_legacy_queues',
        deploymentId: randomUUID(),
        database: 1,
        prefix: 'bull',
        exclusiveNamespaceConfirmed: true,
        allLegacyProcessesStopped: true,
      }),
    );
    const worker = new Worker('mail-v2', undefined, { autorun: false, connection: options });
    worker.on('error', () => undefined);
    try {
      // Check each connection independently. waitUntilReady short-circuits on a failed primary.
      const blocking = Reflect.get(worker, 'blockingConnection');
      assert(blocking instanceof RedisConnection);
      const results = await Promise.allSettled([worker.client, blocking.client]);
      assert(
        results.every((result) => result.status === 'rejected'),
        'Both worker sockets must refuse a failed SELECT',
      );
    } finally {
      await worker.close(true);
    }
  } finally {
    probe.disconnect();
    await refused.onApplicationShutdown();
  }
}

/** @param {Context} context @param {Services['s3']} settings @param {string} wrongCa */
async function checkObjectStorage(context, settings, wrongCa) {
  const { S3ModuleFuncOptions } = require(join(dist, 'options/s3.module.options.js'));
  /** @param {string} caFile @param {boolean} forcePathStyle @param {string} [bucket]
   * @returns {import('@aws-sdk/client-s3').S3ClientConfig} */
  const configuration = (caFile, forcePathStyle, bucket = settings.bucket) =>
    S3ModuleFuncOptions(
      new ConfigService({
        host: { environment: 'production' },
        s3: { ...settings, caFile, forcePathStyle, bucket },
      }),
    ).config;
  const Bucket = settings.bucket;
  const Key = context.runId + '/captcha/v2/' + randomUUID() + '.svg';
  const client = new S3(configuration(settings.caFile, true));
  const options = () => ({ abortSignal: AbortSignal.any([context.signal, AbortSignal.timeout(10000)]) });
  /** @param {number} expectStatus */
  const status = (expectStatus) => (/** @type {unknown} */ e) =>
    !!e &&
    typeof e === 'object' &&
    '$metadata' in e &&
    /** @type {{httpStatusCode?:number}} */ (e.$metadata).httpStatusCode === expectStatus;
  try {
    assert.equal((await client.send(new GetBucketVersioningCommand({ Bucket }), options())).Status, 'Enabled');
    const { FileAdapter } = require(join(dist, 'modules/file/infrastructure/adapters/s3.adapter.js'));
    const { S3CaptchaAssetStorage } = require(
      join(dist, 'modules/captcha/infrastructure/storage/s3-captcha-asset-storage.js'),
    );
    const files = new FileAdapter(new ConfigService({ host: { environment: 'production' }, s3: settings }), client);
    // The full ownership transaction with PostgreSQL is covered in m3-captcha.e2e-spec.
    // Here both owner checks use the real adapter and a real private, versioned marker.
    const ownerId = randomUUID();
    const marker = context.runId + '/captcha/owner-v2';
    const { VersionId: markerVersion } = await client.send(
      new PutObjectCommand({ Bucket, Key: marker, Body: Buffer.from(ownerId), IfNoneMatch: '*' }),
      options(),
    );
    assert(markerVersion && markerVersion !== 'null');
    /** @param {string} expected */
    const storage = (expected) =>
      new S3CaptchaAssetStorage(
        files,
        { namespace: context.runId },
        {
          execute: async () => ({ rows: [{ ownerId: expected }] }),
        },
      );
    const body = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const write = () => client.send(new PutObjectCommand({ Bucket, Key, Body: body, IfNoneMatch: '*' }), options());
    const input = { key: Key, body, contentType: 'image/svg+xml' };
    await assert.rejects(storage(randomUUID()).putObject(input), /captcha.storage.unowned/);
    const owned = storage(ownerId);
    const { version: VersionId } = await owned.putObject(input);
    assert(VersionId && VersionId !== 'null');
    try {
      await assert.rejects(write(), status(412));
      const { objects } = await owned.list({});
      assert(objects.length === 1 && objects[0].key === Key && objects[0].version === VersionId);
      await assert.rejects(owned.remove({ key: Key, version: null }), /captcha.storage.versionRequired/);
      const object = await client.send(new GetObjectCommand({ Bucket, Key, VersionId }), options());
      assert(object.Body && object.VersionId === VersionId && body.equals(await object.Body.transformToByteArray()));
      await assert.rejects(
        client.send(new GetObjectCommand({ Bucket, Key: 'outside/' + randomUUID() }), options()),
        status(403),
      );
      // Resolve only the owned bucket on this client. The SDK must derive the actual
      // virtual hostname, TLS identity, signed Host header and request path itself.
      const virtual = configuration(settings.caFile, false);
      const handler = virtual.requestHandler;
      assert(handler && 'httpsAgent' in handler && handler.httpsAgent instanceof https.Agent);
      let lookedUp = false;
      /** @type {import('node:net').LookupFunction} */
      const lookup = (host, _options, callback) => {
        assert.equal(host, Bucket + '.localhost');
        lookedUp = true;
        callback(null, '127.0.0.1', 4);
      };
      Object.assign(handler.httpsAgent.options, { family: 4, lookup });
      const virtualClient = new S3({ ...virtual, maxAttempts: 1 });
      try {
        const reply = await virtualClient.send(new GetObjectCommand({ Bucket, Key, VersionId }), options());
        assert(reply.Body && body.equals(await reply.Body.transformToByteArray()));
        assert(lookedUp && reply.VersionId === VersionId);
      } finally {
        virtualClient.destroy();
      }
      // Anonymous reads must fail on both permitted names. A foreign SAN fails in TLS.
      for (const [pathStyle, bucket] of /** @type {const} */ ([
        [true, Bucket],
        [false, Bucket],
        [false, 'foreign-' + randomUUID()],
      ])) {
        const handler = configuration(settings.caFile, pathStyle, bucket).requestHandler;
        assert(handler && 'httpsAgent' in handler && handler.httpsAgent instanceof https.Agent);
        const agent = handler.httpsAgent;
        try {
          const code = new Promise((resolve, reject) => {
            const req = https.get(
              settings.endpoint + '/' + Bucket + '/' + Key,
              {
                agent,
                servername: pathStyle ? 'localhost' : bucket + '.localhost',
                signal: options().abortSignal,
              },
              (res) => {
                res.on('error', reject);
                res.on('end', () => resolve(res.statusCode));
                res.resume();
              },
            );
            req.on('error', reject);
          });
          if (bucket !== Bucket) await assert.rejects(code, /TLS_IDENTITY_INVALID/);
          else assert.equal(await code, 403, 'Uncredentialed reads must be refused');
        } finally {
          agent.destroy();
        }
      }
    } finally {
      await owned.remove({ key: Key, version: VersionId });
      assert.equal((await owned.list({})).objects.length, 0, 'No orphaned object or delete marker');
      await client.send(new DeleteObjectCommand({ Bucket, Key: marker, VersionId: markerVersion }), options());
    }
    await assert.rejects(
      client.send(new GetObjectCommand({ Bucket, Key, VersionId }), options()),
      (e) => status(404)(e) || status(403)(e),
    );
  } finally {
    client.destroy();
  }
  const invalid = new S3({ ...configuration(wrongCa, true), maxAttempts: 1 });
  try {
    await assert.rejects(
      invalid.send(new GetBucketVersioningCommand({ Bucket }), options()),
      /certificate|unable to verify/i,
    );
  } finally {
    invalid.destroy();
  }
}

/** @param {Context} context @param {Services} settings */
async function runClientChecks(context, settings) {
  assertLocal(context, settings);
  const { caFile } = issueAuthority(context.tempDir, 'foreign-io-ca');
  const config = new ConfigService({
    ...settings,
    host: { environment: 'production' },
    delivery: { workersEnabled: false },
  });
  const { SmtpEmailProvider } = require(join(dist, 'modules/mail/infrastructure/smtp-email.provider.js'));
  await checkRedis(context, config, caFile);
  await checkObjectStorage(context, settings.s3, caFile);
  const smtp = new SmtpEmailProvider(config);
  try {
    const result = await smtp.send(
      { to: [{ address: 'fixture@example.test' }], subject: 'TLS probe', text: 'synthetic test' },
      { signal: context.signal },
    );
    assert.equal(result.outcome, 'accepted', 'The owned STARTTLS relay must accept one synthetic message');
  } finally {
    await smtp.onModuleDestroy();
  }
  await checkSmtp(context, SmtpEmailProvider, caFile);
}
module.exports = { runClientChecks, runEdgeChecks };
