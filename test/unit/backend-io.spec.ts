import { ConfigService } from '@nestjs/config';
import { S3 } from '@aws-sdk/client-s3';
import { redisConnection } from '@/options/redis-connection';
import { BullmqModuleOptions } from '@/options/bullmq.module.options';
import { S3ModuleFuncOptions, readS3Configuration } from '@/options/s3.module.options';
import { validateBackendIO } from '@/options/validate-backend-io';

function endpoint(username: string, host = 'broker.example.test') {
  return { host, port: 6380, username, password: 'fixture-' + username, tls: true };
}
function production() {
  return {
    host: { environment: 'production' },
    auth: { mode: 'HYBRID' },
    redis: {
      worker: endpoint('worker'),
      publisher: endpoint('publisher'),
      captcha: endpoint('captcha'),
      purge: endpoint('purge'),
    },
    throttle: { namespace: 'one', redis: endpoint('quota', 'quota.example.test') },
    mailer: { host: 'smtp.example.test', port: 587, from: 'noreply@example.test' },
    s3: {
      accessKey: 'fixture',
      secretKey: 'synthetic',
      region: 'us-east-1',
      forcePathStyle: false,
      endpoint: 'https://storage.example.test:9000/',
      bucket: 'test-bucket',
    },
  };
}

describe('Production startup I/O contract', () => {
  it('checks every Redis connection without opening any sockets', () => {
    const config = new ConfigService(production());
    expect(() => validateBackendIO(config)).not.toThrow();
    for (const purpose of ['worker', 'publisher', 'captcha', 'purge', 'quota'] as const) {
      const host = purpose === 'quota' ? 'quota.example.test' : 'broker.example.test';
      const settings = redisConnection(config, purpose);
      expect(settings).toMatchObject({
        host,
        port: 6380,
        db: ['captcha', 'quota'].includes(purpose) ? 0 : 1,
        username: purpose,
        tls: {
          rejectUnauthorized: true,
          servername: host,
          minVersion: 'TLSv1.2',
          checkServerIdentity: expect.any(Function),
        },
      });
    }
    expect(BullmqModuleOptions(config).connection).toMatchObject({ db: 1, username: 'worker' });
    expect(() =>
      redisConnection(new ConfigService({ host: { environment: 'production' }, redis: endpoint('legacy') }), 'worker'),
    ).toThrow();
  });

  it('retains explicit local database assignments and rejects unsafe Redis options', () => {
    const local = { redis: { host: '127.0.0.1', port: 6379 } };
    expect(redisConnection(new ConfigService({ ...local, host: { environment: 'development' } }), 'worker').db).toBe(0);
    expect(redisConnection(new ConfigService({ ...local, host: { environment: 'test' } }), 'publisher').db).toBe(2);
    expect(redisConnection(new ConfigService({ ...local, host: { environment: 'test' } }), 'captcha').db).toBe(0);
    expect(() => redisConnection(new ConfigService({ ...local, host: { environment: 'wrong' } }), 'purge')).toThrow(
      'redis.invalidProfile',
    );
    for (const invalid of [
      { host: '127.0.0.1' },
      { port: 0 },
      { port: 65536 },
      { tls: false },
      { tls: 'true' },
      { username: 'default' },
      { password: '' },
      { caFile: '' },
    ]) {
      const base = production();
      Object.assign(base.redis.publisher, invalid);
      expect(() => validateBackendIO(new ConfigService(base))).toThrow();
    }
  });

  it('rejects broker drift, role overlap, an unisolated quota or an inadmissible HTTP policy', () => {
    const base = production();
    for (const invalid of [
      { redis: { ...base.redis, publisher: endpoint('publisher', 'foreign.example.test') } },
      { redis: { ...base.redis, captcha: endpoint('worker') } },
      { throttle: { ...base.throttle, redis: endpoint('quota') } },
      { swagger: { enabled: true } },
      { cors: { credentials: false } },
      { cors: { methods: ['*'] } },
      { cors: { allowedHeaders: ['*'] } },
      { cors: { allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Auth-Transport'] } },
    ])
      expect(() => validateBackendIO(new ConfigService({ ...base, ...invalid }))).toThrow();
    expect(() =>
      validateBackendIO(
        new ConfigService({
          ...base,
          cors: { allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Auth-Transport', 'X-Request-ID'] },
        }),
      ),
    ).not.toThrow();
  });

  it('supports either S3 addressing mode and binds the SDK transport to the actual host', () => {
    for (const forcePathStyle of [false, true]) {
      const base = production();
      const config = new ConfigService({ ...base, s3: { ...base.s3, forcePathStyle } });
      const client = new S3(S3ModuleFuncOptions(config).config);
      try {
        expect(client.config.forcePathStyle).toBe(forcePathStyle);
        expect(client.config.requestHandler.metadata?.handlerProtocol).toBe('http/1.1');
      } finally {
        client.destroy();
      }
    }
  });

  it.each([
    'http://storage.example.test',
    'xxhttps://storage.test',
    'https://storage.test:0',
    'https://storage.test:65536',
    'https://storage.test:/',
    'https://storage.test/..',
    'https://storage.test/./',
    'https://storage.test/%2e',
    'https://storage.test?',
    'https://storage.test/#',
    'https://user@storage.test',
    'https://storage.test/path',
    'https://storage.test//',
    'https://storage.test/\\',
    'https://storage.test.\n',
    'https://[::1]',
    'https://127.0.0.1',
    'https://0x7f000001',
    'https://127.1',
    'https://storage.test.',
  ])('rejects an unsafe or ambiguous S3 endpoint %j', (target) => {
    const base = production();
    base.s3.endpoint = target;
    expect(() => readS3Configuration(new ConfigService(base))).toThrow();
  });
});
