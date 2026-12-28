import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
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
    @Optional() private readonly lifecycle?: RuntimeLifecycle,
  ) {
    lifecycle?.onDrain(() => {
      this.stopped = true;
    });
  }

  async onApplicationBootstrap() {
    if (this.lifecycle) this.lifecycle.onServing(() => void this.refillAndRebuild());
    else await this.refillAndRebuild();
  }
  @Interval(30_000)
  async refillAndRebuild() {
    if (this.stopped || this.refill || this.lifecycle?.accepting === false) return;
    const refill = async () => {
      await this.slots.replenish(() => !this.stopped);
      if (this.stopped) return;
      const hints = await this.slots.hints();
      if (this.stopped) return;
      const pushed = await Promise.allSettled(hints.map((h) => this.cache.pushAsset(h)));
      if (pushed.some((p) => p.status === 'rejected')) throw new Error('captcha.cache.unavailable');
    };
    this.refill = this.lifecycle ? this.lifecycle.track('captcha.refill', refill) : refill();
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
    if (this.running || this.stopped || this.lifecycle?.accepting === false) return;
    const poll = () =>
      Promise.allSettled([this.work(), this.work()]).then((result) => {
        if (result.some((r) => r.status === 'rejected')) this.logger.warn('captcha.generation.deferred');
      });
    this.running = this.lifecycle ? this.lifecycle.track('captcha.generate', poll) : poll();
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
      if (!slot || this.stopped) return;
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
    if (this.stopped) return;
    if (prior) {
      const found = await this.storage.inspect(prior.storageKey, prior.contentSHA256, prior.objectVersionId);
      if (this.stopped) return;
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
    if (this.stopped) return;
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
    if (!staged || this.stopped) return;
    const receipt = await this.storage.putObject({
      key: candidate.storageKey,
      body: generated.image,
      contentType: generated.contentType,
    });
    // A staged object is recoverable by digest. Never start a new inspection after admission closes.
    if (this.stopped) return;
    const confirmed = await this.storage.inspect(candidate.storageKey, candidate.contentSHA256, receipt.version);
    if (!confirmed) throw new Error('captcha.storage.putUnconfirmed');
    await this.publish(slot, candidate, confirmed.version);
  }

  private async publish(slot: BuildSlot, candidate: Candidate, version: string | null) {
    if (!this.stopped && (await this.slots.finish(slot, candidate, version)) && !this.stopped) {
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
