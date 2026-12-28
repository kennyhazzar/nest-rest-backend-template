import { ThrottlerModuleOptions } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { AuthQuotaStorage, quotaNamespace } from '@/common/throttle/auth-quota';
import type { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { closeRedis, redisConnection } from './redis-connection';

function sharedQuota(config: ConfigService, lifecycle?: RuntimeLifecycle) {
  const namespace = quotaNamespace(config.get('throttle.namespace'));
  const client = new Redis({
    ...redisConnection(config, 'quota'),
    connectTimeout: 1000,
    commandTimeout: 250,
    disconnectTimeout: 250,
    socketTimeout: 1000,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    retryStrategy: (attempt) => (lifecycle?.signal.aborted ? null : Math.min(attempt * 250, 1000)),
  });
  // A failed command surfaces through the guard as a 503. Reconnection is for future requests only.
  client.on('error', () => undefined);
  lifecycle?.onClose(() => closeRedis(client));
  lifecycle?.signal.addEventListener('abort', () => void closeRedis(client), { once: true });
  return new AuthQuotaStorage(client, namespace);
}

export const ThrottlerOptions = (
  configService: ConfigService,
  lifecycle?: RuntimeLifecycle,
): ThrottlerModuleOptions => ({
  storage:
    configService.getOrThrow('host.environment') === 'production' ? sharedQuota(configService, lifecycle) : undefined,
  throttlers: [
    {
      ttl: configService.get<number>('throttle.ttl', 60000), // 60 seconds
      limit: configService.get<number>('throttle.limit', 100), // 100 requests per TTL
    },
  ],
});
