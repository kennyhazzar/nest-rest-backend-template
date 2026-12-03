import { randomUUID, createHash } from 'node:crypto';
import { CaptchaDifficulty } from '../../domain/captcha.types';
import { CaptchaAnswerNormalizer } from '../../domain/services/captcha-answer-normalizer.service';
import { CaptchaGenerationProcessor } from './captcha-generation.processor';
import { PostgresCaptchaPool, BuildSlot } from '../repositories/captcha-pool.drizzle';

function worker() {
  const slot: BuildSlot = {
    id: randomUUID(),
    configId: randomUUID(),
    templateId: randomUUID(),
    owner: randomUUID(),
    difficulty: CaptchaDifficulty.EASY,
    generation: 1,
    attemptCount: 1,
    configJson: {},
  };
  const slots = {
    claim: jest.fn().mockResolvedValue(null),
    previous: jest.fn().mockResolvedValue(null),
    stage: jest.fn().mockResolvedValue(true),
    finish: jest.fn().mockResolvedValue(true),
    retry: jest.fn().mockResolvedValue(undefined),
    replenish: jest.fn(),
    hints: jest.fn().mockResolvedValue([]),
  };
  slots.claim.mockResolvedValueOnce(slot);
  slots.replenish.mockResolvedValue(undefined);
  const bytes = Buffer.from('<svg/>');
  const generator = {
    code: 'test',
    generate: jest
      .fn()
      .mockResolvedValue({ image: bytes, answer: 'EXAMPLE', contentType: 'image/svg+xml', metadata: {} }),
    preview: jest.fn(),
    validateConfig: jest.fn(),
  };
  const storage = {
    objectKey: jest.fn((id: string) => 'owned/' + id),
    putObject: jest.fn().mockResolvedValue({ version: 'v1' }),
    inspect: jest.fn().mockResolvedValue({ version: 'v1' }),
    getObjectStream: jest.fn(),
    remove: jest.fn(),
    list: jest.fn(),
  };
  const cache = { pushAsset: jest.fn().mockResolvedValue(undefined), popAsset: jest.fn(), getPoolSize: jest.fn() };
  const hashing = {
    hashAnswer: jest.fn((s: string) => createHash('sha256').update(s).digest('hex')),
    compareAnswer: jest.fn(),
    hashLookup: jest.fn(),
  };
  const w = new CaptchaGenerationProcessor(
    slots as unknown as PostgresCaptchaPool,
    generator,
    storage,
    cache,
    hashing,
    new CaptchaAnswerNormalizer(),
  );
  return { slot, slots, bytes, storage, cache, generator, w };
}
describe('durable CAPTCHA build ownership', () => {
  it('stages the exact digest before PUT and only hints after PG winner confirmation', async () => {
    const { w, slots, storage, cache, bytes } = worker();
    await w.poll();
    const candidate = slots.stage.mock.calls[0][1] as { contentSHA256: string; storageKey: string };
    expect(candidate.contentSHA256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(slots.stage.mock.invocationCallOrder[0]).toBeLessThan(storage.putObject.mock.invocationCallOrder[0]);
    expect(storage.inspect).toHaveBeenCalledWith(candidate.storageKey, candidate.contentSHA256, 'v1');
    expect(slots.finish.mock.invocationCallOrder[0]).toBeLessThan(cache.pushAsset.mock.invocationCallOrder[0]);
  });
  it('recovers a staged receipt without generating again or rewriting its version', async () => {
    const { w, slots, storage, generator, slot } = worker();
    const previous = { id: randomUUID(), storageKey: 'existing', contentSHA256: 'digest', objectVersionId: 'prior' };
    slots.previous.mockResolvedValue(previous);
    await w.poll();
    expect(storage.inspect).toHaveBeenCalledWith(previous.storageKey, previous.contentSHA256, previous.objectVersionId);
    expect(slots.finish).toHaveBeenCalledWith(slot, previous, 'v1');
    expect(generator.generate).not.toHaveBeenCalled();
    expect(storage.putObject).not.toHaveBeenCalled();
  });
  it.each([
    'captcha.storage.integrity',
    'captcha.storage.conditionalWriteUnsupported',
    'captcha.storage.unowned',
    'transient',
  ])('classifies %s without log payloads', async (reason) => {
    const { w, slots, slot, storage } = worker();
    storage.inspect.mockRejectedValue(new Error(reason));
    await w.poll();
    expect(slots.retry).toHaveBeenCalledWith(slot, reason !== 'transient');
    expect(slots.finish).not.toHaveBeenCalled();
  });
  it('honors stale owners before writing and after confirmation, and stops after the retry budget', async () => {
    const a = worker();
    a.slots.stage.mockResolvedValue(false);
    await a.w.poll();
    expect(a.storage.putObject).not.toHaveBeenCalled();
    const b = worker();
    b.slots.finish.mockResolvedValue(false);
    await b.w.poll();
    expect(b.cache.pushAsset).not.toHaveBeenCalled();
    const c = worker();
    c.slot.attemptCount = 6;
    await c.w.poll();
    expect(c.slots.retry).toHaveBeenCalledWith(c.slot, true);
    expect(c.generator.generate).not.toHaveBeenCalled();
    const d = worker();
    d.storage.inspect.mockResolvedValue(null);
    await d.w.poll();
    expect(d.slots.retry).toHaveBeenCalledWith(d.slot, false);
  });
  it('rebuilds hints from PostgreSQL and closes in-flight work during shutdown', async () => {
    const f = worker();
    const hint = {
      assetId: randomUUID(),
      configId: f.slot.configId,
      templateId: f.slot.templateId,
      difficulty: f.slot.difficulty,
    };
    f.slots.hints.mockResolvedValue([hint]);
    await f.w.onApplicationBootstrap();
    expect(f.cache.pushAsset).toHaveBeenCalledWith(hint);
    let release!: () => void;
    f.slots.finish.mockImplementation(
      () =>
        new Promise<boolean>((r) => {
          release = () => r(true);
        }),
    );
    const poll = f.w.poll();
    while (!release) await new Promise((r) => setImmediate(r));
    const done = f.w.onModuleDestroy();
    release();
    await Promise.all([done, poll]);
    const calls = f.slots.claim.mock.calls.length;
    await f.w.poll();
    await f.w.refillAndRebuild();
    expect(f.slots.claim).toHaveBeenCalledTimes(calls);
  });
});
