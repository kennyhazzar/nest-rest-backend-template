import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, RedisConnection, type QueueOptions, type JobsOptions, type JobState } from 'bullmq';
import { BullmqModuleOptions } from '@/options/bullmq.module.options';
import type { MailJob } from './delivery-outcome';

export interface PublicationQueue {
  add(name: string, data: MailJob, options: JobsOptions): Promise<unknown>;
  getJobState(id: string): Promise<JobState | 'unknown'>;
}
class PublisherConnection extends RedisConnection {
  async abort(): Promise<void> {
    // Interrupt initial INFO/AUTH as well. Keep BullMQ's error listeners until its initialization promise settles.
    this._client.disconnect();
    await this.client.then(
      () => undefined,
      () => undefined,
    );
    await this.close(true);
  }
}
class PublisherQueue extends Queue<MailJob> {
  constructor(options: QueueOptions) {
    super('mail-v2', options, PublisherConnection);
  }
  async abort(): Promise<void> {
    if (this.connection instanceof PublisherConnection) await this.connection.abort();
    await this.close();
  }
}

/** The publisher must fail within its PG lease even while a worker's blocking Redis connection waits. */
@Injectable()
export class MailQueuePublisher implements PublicationQueue, OnApplicationShutdown {
  private broker?: PublisherQueue;
  private closing = false;
  constructor(private readonly config: ConfigService) {}

  private connect(): PublisherQueue {
    if (this.closing) throw new Error('delivery.publisher_stopped');
    if (this.broker) return this.broker;
    const shared = BullmqModuleOptions(this.config).connection;
    if (!shared || !('db' in shared)) throw new Error('delivery.broker_configuration');
    const queue = new PublisherQueue({
      connection: {
        host: this.config.getOrThrow<string>('redis.host'),
        port: this.config.getOrThrow<number>('redis.port'),
        password: this.config.get<string>('redis.password') || undefined,
        db: shared.db,
        maxRetriesPerRequest: 0,
        retryStrategy: () => null,
        connectTimeout: 2000,
        commandTimeout: 4000,
      },
      skipMetasUpdate: true,
    });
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
  async onApplicationShutdown(): Promise<void> {
    this.closing = true;
    if (this.broker) await this.release(this.broker);
  }
}
