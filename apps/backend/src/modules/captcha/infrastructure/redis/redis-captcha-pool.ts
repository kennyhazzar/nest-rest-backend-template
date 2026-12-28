import Redis from 'ioredis';
import { Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { ConfigService } from '@nestjs/config';
import { closeRedis, redisConnection } from '@/options/redis-connection';
import { CaptchaPoolPort, PopCaptchaAssetInput, PushCaptchaAssetInput } from '../../application/ports/captcha.ports';

@Injectable()
export class RedisCaptchaPool extends CaptchaPoolPort implements OnModuleDestroy {
  private readonly redis: Redis;
  private readonly prefix: string;

  constructor(config: ConfigService, @Optional() lifecycle?: RuntimeLifecycle) {
    super();
    this.redis = new Redis({
      ...redisConnection(config, 'captcha'),
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      commandTimeout: 500,
      connectTimeout: 1000,
      disconnectTimeout: 250,
      retryStrategy: (attempt) => (lifecycle?.signal.aborted ? null : Math.min(attempt * 100, 1000)),
    });
    this.redis.on('error', () => {
      /* Redis membership is advisory; reads fall back to PostgreSQL. */
    });
    this.prefix = config.get<string>('captcha.redisPrefix', 'captcha');
    lifecycle?.onClose(() => closeRedis(this.redis));
    lifecycle?.signal.addEventListener('abort', () => void closeRedis(this.redis), { once: true });
  }

  onModuleDestroy(): Promise<void> {
    return closeRedis(this.redis);
  }

  async pushAsset(input: PushCaptchaAssetInput): Promise<void> {
    const key = this.key(input);
    await this.redis
      .multi()
      .sadd(key, input.assetId)
      .expire(key, 86400)
      .exec()
      .catch(() => undefined);
  }

  async popAsset(input: PopCaptchaAssetInput): Promise<string | null> {
    const value = await this.redis.spop(this.key(input)).catch(() => null);
    // A corrupted cache value must not fail the PostgreSQL UUID cast.
    return value && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : null;
  }

  getPoolSize(input: PopCaptchaAssetInput): Promise<number> {
    return this.redis.scard(this.key(input)).catch(() => 0);
  }

  private key({ templateId, configId, difficulty }: PopCaptchaAssetInput): string {
    return [this.prefix, 'pool', 'v2', templateId, configId, difficulty].join(':');
  }
}
