import Redis from 'ioredis';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CaptchaPoolPort, PopCaptchaAssetInput, PushCaptchaAssetInput } from '../../application/ports/captcha.ports';

@Injectable()
export class RedisCaptchaPool extends CaptchaPoolPort implements OnModuleDestroy {
  private readonly redis: Redis;
  private readonly prefix: string;

  constructor(config: ConfigService) {
    super();
    this.redis = new Redis({
      host: config.getOrThrow<string>('redis.host'),
      port: Number(config.getOrThrow('redis.port')),
      password: config.get<string>('redis.password') || undefined,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      commandTimeout: 500,
    });
    this.redis.on('error', () => {
      /* Redis membership is advisory; reads fall back to PostgreSQL. */
    });
    this.prefix = config.get<string>('captcha.redisPrefix', 'captcha');
  }

  onModuleDestroy(): void {
    this.redis.disconnect();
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
