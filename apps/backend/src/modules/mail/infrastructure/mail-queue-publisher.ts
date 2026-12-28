import { Injectable, OnApplicationShutdown, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, type JobsOptions, type JobState } from 'bullmq';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { closeRedis } from '@/options/redis-connection';
import { bullClient, QueueRedis, queueConnection } from '@/options/queue-redis';
import type { MailJob } from './delivery-outcome';

export interface PublicationQueue {
  add(name: string, data: MailJob, options: JobsOptions): Promise<unknown>;
  getJobState(id: string): Promise<JobState | 'unknown'>;
}
class PublisherQueue extends Queue<MailJob> {
  constructor(private readonly redis: QueueRedis) {
    super('mail-v2', { connection: bullClient(redis), skipMetasUpdate: true });
  }

  async abort(): Promise<void> {
    // Keep BullMQ error listeners attached while an interrupted INFO / AUTH settles.
    await Promise.all([closeRedis(this.redis), this.client.catch(() => undefined)]);
    await this.close();
  }
}

/** The publisher must fail within its PG lease even while a worker's blocking Redis connection waits. */
@Injectable()
export class MailQueuePublisher implements PublicationQueue, OnApplicationShutdown {
  private broker?: PublisherQueue;
  private closing = false;
  private closed?: Promise<void>;
  constructor(
    private readonly config: ConfigService,
    @Optional() lifecycle?: RuntimeLifecycle,
  ) {
    const close = () => this.onApplicationShutdown();
    lifecycle?.onClose(close);
    lifecycle?.signal.addEventListener('abort', () => void close().catch(() => undefined), { once: true });
  }

  private connect(): PublisherQueue {
    if (this.closing) throw new Error('delivery.publisher_stopped');
    if (this.broker) return this.broker;
    const queue = new PublisherQueue(
      new QueueRedis({
        ...queueConnection(this.config, 'publisher'),
        disconnectTimeout: 250,
        maxRetriesPerRequest: 0,
        retryStrategy: () => null,
        connectTimeout: 2000,
        commandTimeout: 4000,
      }),
    );
    // The failed operation records the enumerated outage in PostgreSQL.
    queue.on('error', () => undefined);
    this.broker = queue;
    return queue;
  }
  private async release(queue: PublisherQueue): Promise<void> {
    if (this.broker !== queue) return;
    this.broker = undefined;
    await queue.abort();
  }
  private async execute<T>(operation: (queue: PublisherQueue) => Promise<T>): Promise<T> {
    const queue = this.connect();
    let cancellation: Promise<void> | undefined;
    const timeout = setTimeout(() => {
      cancellation = this.release(queue).catch(() => undefined);
    }, 6000);
    try {
      return await operation(queue);
    } catch {
      await this.release(queue);
      throw new Error('delivery.broker_unavailable');
    } finally {
      clearTimeout(timeout);
      await cancellation;
    }
  }
  add(name: string, data: MailJob, options: JobsOptions): Promise<unknown> {
    return this.execute((queue) => queue.add(name, data, options));
  }
  getJobState(id: string): Promise<JobState | 'unknown'> {
    return this.execute((queue) => queue.getJobState(id));
  }
  onApplicationShutdown(): Promise<void> {
    this.closing = true;
    return (this.closed ??= this.broker ? this.release(this.broker) : Promise.resolve());
  }
}
