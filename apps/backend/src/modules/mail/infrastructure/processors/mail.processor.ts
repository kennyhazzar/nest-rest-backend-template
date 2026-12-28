import { BullRegistrar, getSharedConfigToken, OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, OnApplicationBootstrap, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DelayedError, Job } from 'bullmq';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { workerSignal } from '@libs/observability/logger';
import type { WorkerOptions } from '@/options/bullmq.module.options';
import { mailJob, type MailJob } from '../delivery-outcome';
import { MailService } from '../services/mail.service';

@Processor('mail-v2', { autorun: false, runRetryDelay: 250, drainDelay: 0.5 })
export class MailProcessor extends WorkerHost implements OnModuleInit, OnApplicationBootstrap {
  private change = Promise.resolve();
  private accepting = false;

  constructor(
    private readonly service: MailService,
    private readonly config: ConfigService,
    @Optional() private readonly lifecycle?: RuntimeLifecycle,
    @Optional() private readonly registrar?: BullRegistrar,
    @Optional() @Inject(getSharedConfigToken()) private readonly options?: WorkerOptions,
  ) {
    super();
  }

  onModuleInit(): void {
    if (this.config.get('delivery.workersEnabled') === false) {
      workerSignal('CONSUMER_DISABLED');
      return;
    }
    if (!this.lifecycle || this.lifecycle.drainingSignal.aborted) return;
    if (!this.registrar || !this.options?.owner) throw new Error('delivery.missing_worker_owner');
    this.registrar.register();
    this.options.owner.attach(this.worker);
  }

  @OnWorkerEvent('error')
  onWorkerError(): void {
    if (!this.lifecycle?.drainingSignal.aborted) workerSignal('WORKER_UNAVAILABLE');
  }

  async onApplicationBootstrap(): Promise<void> {
    if (this.config.get('delivery.workersEnabled') === false) return;
    if (this.lifecycle?.drainingSignal.aborted) return;
    await this.service.watchConsumer((accepting) => this.setAccepting(accepting));
  }

  private setAccepting(accepting: boolean): Promise<void> {
    this.accepting = accepting;
    this.change = this.change
      .then(async () => {
        if (!this.accepting || this.lifecycle?.accepting === false) {
          workerSignal('CONSUMER_PAUSED');
          if (!this.worker.isPaused()) await this.worker.pause(true);
        } else if (!this.worker.closing) {
          if (this.worker.isPaused()) this.worker.resume();
          else if (!this.worker.isRunning()) void this.worker.run().catch(() => this.onWorkerError());
          this.options?.owner?.reportReady();
        }
      })
      .catch(() => this.onWorkerError());
    return this.change;
  }

  async process(job: Job<unknown>, token?: string): Promise<void> {
    const ref = mailJob(job.data);
    if (!ref || job.name !== 'submit') throw new Error('delivery.invalid_job');
    // A moveToActive already in flight at T0 can return after admission closes.
    // WorkerConnections owns the run loop through this lock handoff. No new SQL
    // work or lifecycle task is permitted on this path.
    if (this.lifecycle?.drainingSignal.aborted) return this.defer(job, token);
    const run = () => this.consume(ref, job, token);
    return this.lifecycle ? this.lifecycle.track('mail.process', run) : run();
  }

  private async consume(ref: MailJob, job: Job<unknown>, token?: string): Promise<void> {
    let result: void | 'defer';
    try {
      result = await this.service.process(ref);
    } catch {
      throw new Error('delivery.process_unavailable');
    }
    if (result === 'defer') return this.defer(job, token);
  }

  private async defer(job: Job<unknown>, token?: string): Promise<never> {
    const lockToken = token ?? job.token;
    if (!lockToken) throw new Error('delivery.job_lock_missing');
    // Keep exactly this generation. BullMQ moveToDelayed skips the attempt counter;
    // DelayedError tells the Worker that the lock has already been released.
    try {
      await job.moveToDelayed(Date.now() + 1000, lockToken);
    } catch {
      throw new Error('delivery.job_deferral_unavailable');
    }
    throw new DelayedError();
  }
}
