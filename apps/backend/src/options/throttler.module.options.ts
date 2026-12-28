import { ThrottlerModuleOptions } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { AuthQuotaStorage, quotaNamespace } from '@/common/throttle/auth-quota';
import { redisConnection } from './redis-connection';

function sharedQuota(config: ConfigService) {
  const namespace = quotaNamespace(config.get('throttle.namespace'));
  const client = new Redis({
    ...redisConnection(config, 'quota'),
    connectTimeout: 1000,
    commandTimeout: 250,
    socketTimeout: 1000,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    retryStrategy: (attempt) => Math.min(attempt * 250, 5000),
  });
  // A failed command surfaces through the guard as a 503. Reconnection is for future requests only.
  client.on('error', () => undefined);
  return new AuthQuotaStorage(client, namespace);
}

export const ThrottlerOptions = (configService: ConfigService): ThrottlerModuleOptions => ({
  storage: configService.getOrThrow('host.environment') === 'production' ? sharedQuota(configService) : undefined,
  throttlers: [
    {
      ttl: configService.get<number>('throttle.ttl', 60000), // 60 seconds
      limit: configService.get<number>('throttle.limit', 100), // 100 requests per TTL
    },
  ],
});
