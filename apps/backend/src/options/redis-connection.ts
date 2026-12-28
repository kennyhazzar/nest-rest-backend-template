import type { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import type { RedisOptions } from 'ioredis';
import { tlsOptions } from '@libs/common/tls-material.cjs';

type RedisPurpose = 'worker' | 'publisher' | 'captcha' | 'purge' | 'quota';

const closures = new WeakMap<Redis, Promise<void>>();

/** Observe both the ioredis terminal event and the actual socket, including a half-open peer. */
export function closeRedis(client: Redis): Promise<void> {
  const pending = closures.get(client);
  if (pending) return pending;
  const socket = client.stream;
  const closed = new Promise<void>((resolve) => {
    if (!socket || ('closed' in socket && socket.closed)) resolve();
    else socket.once('close', resolve);
  });
  const ended = new Promise<void>((resolve) => {
    if (client.status === 'end') resolve();
    else {
      client.once('end', resolve);
      // Disconnecting during backoff cancels the retry, but leaves queued commands
      // unresolved. Interrupt the scheduled connect before it creates a new socket.
      if (client.status === 'reconnecting') client.once('connecting', () => client.disconnect());
      else client.disconnect();
    }
  });
  const stopped = Promise.all([closed, ended]).then(() => undefined);
  closures.set(client, stopped);
  return stopped;
}

/** Transport settings only. Blocking workers and deadline-bound clients have distinct retry policies. */
export function redisConnection(config: ConfigService, purpose: RedisPurpose): RedisOptions {
  const environment = config.getOrThrow<string>('host.environment');
  if (!['development', 'test', 'production'].includes(environment)) throw new Error('redis.invalidProfile');
  const production = environment === 'production';
  const section = purpose === 'quota' ? 'throttle.redis' : 'redis.' + purpose;
  const path = production || config.get(section) !== undefined ? section : 'redis';
  const host = config.getOrThrow<string>(path + '.host');
  const port = config.getOrThrow<number>(path + '.port');
  const username = config.get<string>(path + '.username');
  const password = config.get<string>(path + '.password');
  const secure = config.get<unknown>(path + '.tls');
  const caFile = config.get<string>(path + '.caFile');
  if (!host || typeof host !== 'string' || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('redis.invalidEndpoint');
  if ((secure !== undefined && typeof secure !== 'boolean') || ((production || caFile !== undefined) && !secure))
    throw new Error('redis.invalidTransport');
  if (
    production &&
    (typeof username !== 'string' ||
      !/^[a-zA-Z0-9._-]{1,128}$/.test(username) ||
      username === 'default' ||
      typeof password !== 'string' ||
      !password.trim())
  )
    throw new Error('redis.invalidIdentity');
  const queueDb = environment === 'production' ? 1 : environment === 'test' ? 2 : 0;
  return {
    host,
    port,
    db: purpose === 'captcha' || purpose === 'quota' ? 0 : queueDb,
    username,
    password: password || undefined,
    tls: secure ? tlsOptions(host, caFile) : undefined,
  };
}
