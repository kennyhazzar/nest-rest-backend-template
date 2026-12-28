import { createIORedisClient, RedisConnection, type RedisOptions as BullRedisOptions } from 'bullmq';
import Redis, { type Command, type RedisOptions } from 'ioredis';
import type { ConfigService } from '@nestjs/config';
import { redisConnection } from './redis-connection';

/**
 * ioredis can emit a SELECT error and still pass its INFO ready check in database zero.
 * Hold that check (which releases offline and replayed commands) until the very same
 * socket confirms the requested database. A reconnect always needs its own confirmation.
 */
export class QueueRedis extends Redis {
  private selected?: Redis['stream'];
  private selection?: Promise<void>;

  constructor(
    options: RedisOptions,
    private readonly owner?: (client: QueueRedis) => void,
  ) {
    super(options);
    owner?.(this);
  }

  override duplicate(options?: Partial<RedisOptions>): QueueRedis {
    return new QueueRedis({ ...this.options, ...options, db: this.options.db, enableReadyCheck: true }, this.owner);
  }

  override sendCommand(command: Command, stream?: Parameters<Redis['sendCommand']>[1]): unknown {
    const db = this.options.db;
    const socket = this.stream;
    const refuse = () => {
      // ioredis treats NOPERM from INFO as permission to skip readiness. Use a distinct local error.
      command.reject(new Error('redis.databaseUnverified'));
      return command.promise;
    };
    if (command.name === 'select' && String(command.args[0]) !== String(db)) return refuse();
    if (db && this.status === 'connect') {
      if (command.name === 'select') {
        this.selected = undefined;
        this.selection = command.promise.then(
          (reply: unknown) => {
            if (reply === 'OK' && socket === this.stream) this.selected = socket;
          },
          () => undefined,
        );
      } else if (command.name === 'info') {
        if (!this.selection) return refuse();
        void this.selection.then(() => {
          if (this.status !== 'connect' || socket !== this.stream || this.selected !== socket) {
            void refuse();
            return;
          }
          try {
            super.sendCommand(command, stream);
          } catch {
            void refuse();
          }
        });
        return command.promise;
      } else if (!['auth', 'client', 'quit'].includes(command.name)) return refuse();
    }
    if (db && this.status === 'ready' && this.selected !== socket) return refuse();
    return super.sendCommand(command, stream);
  }
}

// The publisher and one-shot purge keep their own connection policies.
function createQueueClient(options: BullRedisOptions) {
  if (options.url) throw new Error('redis.unexpectedQueueUrl');
  const {
    host,
    port,
    username,
    password,
    db,
    tls,
    connectionName,
    maxRetriesPerRequest,
    retryStrategy,
    commandTimeout,
    connectTimeout,
  } = options;
  const redis = new QueueRedis({
    host,
    port,
    username,
    password,
    db,
    tls,
    connectionName,
    maxRetriesPerRequest,
    retryStrategy,
    commandTimeout,
    connectTimeout,
    enableReadyCheck: true,
  });
  return bullClient(redis);
}
export function bullClient(redis: QueueRedis) {
  // BullMQ types refer to its private ioredis 5.10 copy. Our direct ioredis 5.11 has the same
  // public client API but distinct private members. Keep that bridge at the driver's adapter only.
  return createIORedisClient(redis as unknown as Parameters<typeof createIORedisClient>[0]);
}
export function queueConnection(config: ConfigService, purpose: 'worker' | 'publisher' | 'purge') {
  if (RedisConnection.clientFactory && RedisConnection.clientFactory !== createQueueClient)
    throw new Error('redis.unexpectedQueueDriver');
  RedisConnection.clientFactory = createQueueClient;
  return redisConnection(config, purpose);
}
