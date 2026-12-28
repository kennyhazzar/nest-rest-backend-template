import type { Worker } from 'bullmq';
import type { RedisOptions } from 'ioredis';
import type { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { workerSignal } from '@libs/observability/logger';
import { bullClient, QueueRedis } from '@/options/queue-redis';
import { closeRedis } from '@/options/redis-connection';

/** Per Worker, never keyed by host. BullMQ borrows the first client and duplicates it for blocking reads. */
export class WorkerConnections {
  readonly connection;
  private readonly clients = new Set<QueueRedis>();
  private worker?: Worker;
  private ready = false;
  private initialized?: Promise<void>;
  private loop?: Promise<void>;
  private closing?: Promise<void>;
  private stopped = false;

  constructor(
    options: RedisOptions,
    private readonly lifecycle: RuntimeLifecycle,
  ) {
    const client = new QueueRedis(
      {
        ...options,
        maxRetriesPerRequest: null,
        connectTimeout: 2000,
        disconnectTimeout: 250,
        enableReadyCheck: true,
        retryStrategy: (attempt) => (this.stopped ? null : Math.min(attempt * 100, 1000)),
      },
      (redis) => {
        this.clients.add(redis);
        redis.on('error', () => this.failure());
        redis.on('close', () => this.failure());
        redis.on('ready', () => this.reportReady());
      },
    );
    this.connection = bullClient(client);
    lifecycle.onDrain(() => {
      const worker = this.worker;
      if (!worker) return;
      if (!worker.isPaused()) void worker.pause(true).catch(() => this.failure());
      // BullMQ schedules one last sleep *after* a stalled-check command settles,
      // even if pause/close ran while the command was in flight. Bound only that
      // retiring sleep. The running worker always uses the normal stalled interval.
      worker.opts.stalledInterval = 1;
    });
    lifecycle.onClose(() => this.close());
    lifecycle.onForce(() => {
      this.stopped = true;
      for (const redis of this.clients) void closeRedis(redis);
    });
  }

  private failure() {
    if (!this.lifecycle.drainingSignal.aborted) workerSignal('WORKER_UNAVAILABLE');
  }

  reportReady() {
    if (
      this.ready &&
      this.lifecycle.accepting &&
      this.worker?.isRunning() &&
      !this.worker.isPaused() &&
      [...this.clients].every((redis) => redis.status === 'ready')
    )
      workerSignal('CONSUMER_READY');
  }

  attach(worker: Worker) {
    if (this.worker || this.clients.size !== 2) throw new Error('delivery.invalid_worker_connections');
    this.worker = worker;
    const initialized = worker.waitUntilReady().then(
      () => {
        this.ready = true;
        this.reportReady();
      },
      () => this.failure(),
    );
    this.initialized = initialized;

    // resume() also calls the public run() but does not expose its promise. Observe the
    // loop itself, including the final acknowledgement after the processor has returned.
    const run: () => Promise<void> = worker.run.bind(worker);
    worker.run = () => {
      if (this.loop) return this.loop;
      const current = initialized.then(() => {
        if (!this.ready || !this.lifecycle.accepting || worker.isPaused() || worker.closing) return;
        const active = run();
        this.reportReady();
        return active;
      });
      const observed = current
        .then(
          () => {
            if (!worker.isPaused() && !worker.closing) this.failure();
          },
          () => this.failure(),
        )
        .finally(() => {
          this.loop = undefined;
        });
      this.loop = observed;
      return observed;
    };
  }

  close(): Promise<void> {
    return (this.closing ??= this.finish());
  }

  private async finish() {
    if (this.ready && this.loop) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.loop,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.min(2000, this.lifecycle.remaining()));
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    this.stopped = true;
    const closeClients = () => Promise.all(Array.from(this.clients, closeRedis));
    // Keep BullMQ error listeners attached while a pending SELECT / INFO rejects.
    if (!this.ready || [...this.clients].some((redis) => redis.status === 'reconnecting')) {
      await closeClients();
      await this.initialized;
    }
    // The first close is sticky. Never start a graceful QUIT against a muted broker.
    const closing = this.worker?.close(true);
    await closeClients();
    await Promise.all([closing, this.initialized, this.loop]);
  }
}
