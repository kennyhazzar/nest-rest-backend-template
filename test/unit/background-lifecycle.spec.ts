import { PassThrough } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import type { S3 } from 'nestjs-s3';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { CaptchaAnswerNormalizer } from '@/modules/captcha/domain/services/captcha-answer-normalizer.service';
import type { CaptchaAssetStoragePort } from '@/modules/captcha/application/ports/captcha.ports';
import { CaptchaSettings } from '@/modules/captcha/infrastructure/captcha-settings';
import { CaptchaGenerationProcessor } from '@/modules/captcha/infrastructure/processors/captcha-generation.processor';
import type { PostgresCaptchaPool } from '@/modules/captcha/infrastructure/repositories/captcha-pool.drizzle';
import { CaptchaGarbageCollector } from '@/modules/captcha/infrastructure/storage/captcha-garbage-collector';
import { FileAdapter } from '@/modules/file/infrastructure/adapters/s3.adapter';
import { RetentionService } from '@/modules/retention/retention.service';

const config = new ConfigService({
  host: { environment: 'test' },
  s3: { bucket: 'fixture' },
  captcha: { pepperId: 'p1', storageNamespace: 'sandbox' },
});

it('waits for CAPTCHA refill and existing generation while preventing new claims and hints', async () => {
  const lifecycle = new RuntimeLifecycle();
  const refill = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const image = Promise.withResolvers<{ image: Buffer }>();
  const slots = {
    replenish: jest.fn(() => refill.promise),
    hints: jest.fn(),
    stage: jest.fn(),
    claim: jest.fn().mockResolvedValueOnce({ attemptCount: 1 }).mockResolvedValue(null),
    previous: jest.fn().mockResolvedValue(null),
  };
  const generate = jest.fn().mockImplementation(() => {
    entered.resolve();
    return image.promise;
  });
  const processor = new CaptchaGenerationProcessor(
    slots as unknown as PostgresCaptchaPool,
    { code: 'test', generate, preview: jest.fn(), validateConfig: jest.fn() },
    { putObject: jest.fn() } as unknown as CaptchaAssetStoragePort,
    { pushAsset: jest.fn(), popAsset: jest.fn(), getPoolSize: jest.fn() },
    { hashAnswer: jest.fn(), compareAnswer: jest.fn(), hashLookup: jest.fn() },
    new CaptchaAnswerNormalizer(),
    lifecycle,
  );
  await processor.onApplicationBootstrap();
  await processor.poll();
  expect(slots.replenish).not.toHaveBeenCalled();
  expect(slots.claim).not.toHaveBeenCalled();
  lifecycle.serve();
  const polling = processor.poll();
  await entered.promise;
  expect(lifecycle.activeCount).toBe(2);
  const close = jest.fn();
  const stopping = lifecycle.stop(close);
  refill.resolve();
  await processor.poll();
  expect(close).not.toHaveBeenCalled();
  image.resolve({ image: Buffer.from('fixture') });
  await polling;
  expect((await stopping).failed).toBe(false);
  await processor.refillAndRebuild();
  await processor.poll();
  expect(slots.claim).toHaveBeenCalledTimes(2);
  expect(slots.replenish).toHaveBeenCalledTimes(1);
  expect(slots.hints).not.toHaveBeenCalled();
  expect(slots.stage).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

it('retires the GC before delete when an exact version inspection finishes during drain', async () => {
  const lifecycle = new RuntimeLifecycle();
  const entered = Promise.withResolvers<void>();
  const version = Promise.withResolvers<{ version: string }>();
  const execute = jest
    .fn()
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({
      rows: [{ id: 'one', storageKey: 'one.svg', objectVersionId: null, contentSHA256: 'owned', gcGeneration: 1 }],
    })
    .mockResolvedValueOnce({ rowCount: 1 });
  const storage = {
    objectKey: () => 'one.svg',
    inspect: jest.fn(() => {
      entered.resolve();
      return version.promise;
    }),
    remove: jest.fn(),
    list: jest.fn(),
  };
  const gc = new CaptchaGarbageCollector(
    { execute } as unknown as ConstructorParameters<typeof CaptchaGarbageCollector>[0],
    storage as unknown as CaptchaAssetStoragePort,
    new CaptchaSettings(config),
    config,
    lifecycle,
  );
  lifecycle.serve();
  const running = gc.sweep();
  await entered.promise;
  const stopping = lifecycle.stop();
  expect(lifecycle.activeCount).toBe(1);
  version.resolve({ version: 'generation' });
  await running;
  expect((await stopping).failed).toBe(false);
  await gc.sweep();
  expect(execute).toHaveBeenCalledTimes(3);
  expect(storage.remove).not.toHaveBeenCalled();
  expect(storage.list).not.toHaveBeenCalled();
});

it('does not request another retention transaction once drain begins', async () => {
  const lifecycle = new RuntimeLifecycle();
  const result = Promise.withResolvers<number>();
  const transaction = jest.fn(() => result.promise);
  const service = new RetentionService(
    { transaction } as unknown as ConstructorParameters<typeof RetentionService>[0],
    config,
    lifecycle,
  );
  lifecycle.serve();
  const running = service.sweep();
  const stopping = lifecycle.stop();
  expect(lifecycle.activeCount).toBe(1);
  result.resolve(0);
  await running;
  expect((await stopping).failed).toBe(false);
  await service.sweep();
  expect(transaction).toHaveBeenCalledTimes(1);
});

it.each(['deadline', 'shutdown'] as const)(
  'owns the S3 response stream beyond its headers until %s',
  async (reason) => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] });
    try {
      const lifecycle = new RuntimeLifecycle();
      lifecycle.serve();
      const local = new AbortController();
      const body = new PassThrough();
      const s3 = { send: jest.fn().mockResolvedValue({ Body: body }), destroy: jest.fn() };
      const files = new FileAdapter(config, s3 as unknown as S3, lifecycle);
      await files.download('fixture', undefined, local.signal);
      expect(lifecycle.activeCount).toBe(1);
      const stopping = lifecycle.stop(() => files.onApplicationShutdown());
      expect(body.destroyed).toBe(false);
      if (reason === 'deadline') local.abort();
      else await jest.advanceTimersByTimeAsync(15_000);
      const result = await stopping;
      expect(result.timedOut).toBe(reason === 'shutdown');
      expect(s3.send.mock.calls[0][1].abortSignal.aborted).toBe(true);
      expect(body.destroyed).toBe(true);
      expect(lifecycle.activeCount).toBe(0);
      files.onApplicationShutdown();
      expect(s3.destroy).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  },
);

it('cancels the actual SDK upload operation, even when lib-storage is awaiting a nonresponsive PUT', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick'] });
  try {
    const lifecycle = new RuntimeLifecycle();
    lifecycle.serve();
    const entered = Promise.withResolvers<void>();
    const s3 = {
      config: { requestHandler: {} },
      destroy: jest.fn(),
      send: jest.fn((_command: unknown, options: { abortSignal: AbortSignal }) => {
        entered.resolve();
        return new Promise((_resolve, reject) =>
          options.abortSignal.addEventListener('abort', () => reject(new Error('test.abort')), { once: true }),
        );
      }),
    };
    const files = new FileAdapter(config, s3 as unknown as S3, lifecycle);
    const upload = expect(files.uploadBuffer(Buffer.from('fixture'), 'fixture', 'text/plain')).rejects.toThrow(
      'test.abort',
    );
    await entered.promise;
    expect(lifecycle.activeCount).toBe(1);
    const stopping = lifecycle.stop(() => files.onApplicationShutdown());
    await jest.advanceTimersByTimeAsync(15_000);
    await upload;
    expect((await stopping).timedOut).toBe(true);
    expect(s3.destroy).toHaveBeenCalledTimes(1);
    expect(s3.send).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
