import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DelayedError, Job } from 'bullmq';
import { mailJob } from '../delivery-outcome';
import { MailService } from '../services/mail.service';

@Processor('mail-v2', { autorun: false })
export class MailProcessor extends WorkerHost implements OnApplicationBootstrap {
  private readonly logger = new Logger(MailProcessor.name);
  private change = Promise.resolve();
  private accepting = false;

  constructor(
    private readonly service: MailService,
    private readonly config: ConfigService,
  ) {
    super();
  }

  @OnWorkerEvent('error')
  onWorkerError(): void {
    this.logger.error('DELIVERY_WORKER_UNAVAILABLE');
  }

  async onApplicationBootstrap(): Promise<void> {
    if (this.config.get('delivery.workersEnabled') === false) return;
    await this.service.watchConsumer((accepting) => this.setAccepting(accepting));
  }

  private setAccepting(accepting: boolean): Promise<void> {
    this.accepting = accepting;
    this.change = this.change
      .then(async () => {
        if (!this.accepting) {
          if (this.worker.isRunning() && !this.worker.isPaused()) await this.worker.pause(true);
        } else if (!this.worker.closing) {
          if (this.worker.isPaused()) this.worker.resume();
          else if (!this.worker.isRunning())
            void this.worker.run().catch(() => this.logger.error('DELIVERY_WORKER_STOPPED'));
        }
      })
      .catch(() => this.logger.error('DELIVERY_WORKER_READINESS_UNAVAILABLE'));
    return this.change;
  }

  async process(job: Job<unknown>, token?: string): Promise<void> {
    const ref = mailJob(job.data);
    if (!ref || job.name !== 'submit') throw new Error('delivery.invalid_job');
    let result: void | 'defer';
    try {
      result = await this.service.process(ref);
    } catch {
      throw new Error('delivery.process_unavailable');
    }
    if (result === 'defer') {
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
}
