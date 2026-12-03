import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { createHash, randomUUID } from 'node:crypto';
import { CaptchaAnswerNormalizer } from '../../domain/services/captcha-answer-normalizer.service';
import {
  CaptchaAssetStoragePort,
  CaptchaGeneratorPort,
  CaptchaHashingPort,
  CaptchaPoolPort,
} from '../../application/ports/captcha.ports';
import { PostgresCaptchaPool, BuildSlot, Candidate } from '../repositories/captcha-pool.drizzle';

@Injectable()
export class CaptchaGenerationProcessor implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CaptchaGenerationProcessor.name);
  private running: Promise<void> | null = null;
  private refill: Promise<void> | null = null;
  private stopped = false;
  constructor(
    private readonly slots: PostgresCaptchaPool,
    private readonly generator: CaptchaGeneratorPort,
    private readonly storage: CaptchaAssetStoragePort,
    private readonly cache: CaptchaPoolPort,
    private readonly hashing: CaptchaHashingPort,
    private readonly normalizer: CaptchaAnswerNormalizer,
  ) {}

  async onApplicationBootstrap() {
    await this.refillAndRebuild();
  }
  @Interval(30_000)
  async refillAndRebuild() {
    if (this.stopped || this.refill) return;
    this.refill = this.slots.replenish().then(async () => {
      const hints = await this.slots.hints();
      await Promise.all(hints.map((h) => this.cache.pushAsset(h)));
    });
    try {
      await this.refill;
    } catch {
      this.logger.warn('captcha.pool.rebuildDeferred');
    } finally {
      this.refill = null;
    }
  }

  @Interval(5_000)
  async poll() {
    if (this.running || this.stopped) return;
    this.running = Promise.allSettled([this.work(), this.work()]).then((result) => {
      if (result.some((r) => r.status === 'rejected')) this.logger.warn('captcha.generation.deferred');
    });
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  private async work() {
    const deadline = performance.now() + 2000;
    for (let i = 0; i < 50 && !this.stopped && performance.now() < deadline; i++) {
      const slot = await this.slots.claim();
      if (!slot) return;
      try {
        await this.generate(slot);
      } catch (e) {
        const terminal =
          e instanceof Error &&
          [
            'captcha.storage.integrity',
            'captcha.storage.conditionalWriteUnsupported',
            'captcha.storage.unowned',
            'captcha.storage.versioningSuspended',
          ].includes(e.message);
        await this.slots.retry(slot, terminal);
        this.logger.warn(terminal ? 'captcha.generation.quarantined' : 'captcha.generation.retry');
      }
    }
  }

  private async generate(slot: BuildSlot) {
    const prior = await this.slots.previous(slot);
    if (prior) {
      const found = await this.storage.inspect(prior.storageKey, prior.contentSHA256, prior.objectVersionId);
      if (found) {
        await this.publish(slot, prior, found.version);
        return;
      }
    }
    if (slot.attemptCount > 5) {
      await this.slots.retry(slot, true);
      return;
    }
    const generated = await this.generator.generate({ config: slot.configJson, difficulty: slot.difficulty });
    const id = randomUUID();
    const candidate = {
      id,
      storageKey: this.storage.objectKey(id),
      contentSHA256: createHash('sha256').update(generated.image).digest('hex'),
      objectVersionId: null,
    };
    const staged = await this.slots.stage(slot, candidate, {
      answerHash: this.hashing.hashAnswer(generated.answer),
      answerNormalizedHash: this.hashing.hashAnswer(this.normalizer.normalize(generated.answer)),
    });
    if (!staged) return;
    const receipt = await this.storage.putObject({
      key: candidate.storageKey,
      body: generated.image,
      contentType: generated.contentType,
    });
    const confirmed = await this.storage.inspect(candidate.storageKey, candidate.contentSHA256, receipt.version);
    if (!confirmed) throw new Error('captcha.storage.putUnconfirmed');
    await this.publish(slot, candidate, confirmed.version);
  }

  private async publish(slot: BuildSlot, candidate: Candidate, version: string | null) {
    if (await this.slots.finish(slot, candidate, version)) {
      await this.cache.pushAsset({
        templateId: slot.templateId,
        configId: slot.configId,
        difficulty: slot.difficulty,
        assetId: candidate.id,
      });
    }
  }

  async onModuleDestroy() {
    this.stopped = true;
    await Promise.allSettled([this.refill, this.running]);
  }
}
