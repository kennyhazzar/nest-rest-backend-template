import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Optional,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { workerSignal } from '@libs/observability/logger';
import { ConfigService } from '@nestjs/config';
import { MailQueuePublisher, type PublicationQueue } from '../mail-queue-publisher';
import { performance } from 'node:perf_hooks';
import { digestAuthToken } from '@libs/auth/auth-token';
import { PayloadError, PayloadVault } from '@libs/delivery/payload-vault';
import { EmailProvider } from '../../application/ports/email-provider';
import { EmailTemplateError, EmailTemplateRenderer } from '../../application/ports/email-template-renderer';
import { classify, Decision, jobId, MailJob } from '../delivery-outcome';
import { Claim, MailDeliveryStore, Publication } from '../mail-delivery.store';

@Injectable()
export class MailService implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  private stopping?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private closing = false;
  private ready = false;
  private syncWorker?: (accepting: boolean) => Promise<void>;
  constructor(
    @Inject(MailQueuePublisher) private readonly queue: PublicationQueue,
    private readonly store: MailDeliveryStore,
    private readonly provider: EmailProvider,
    private readonly renderer: EmailTemplateRenderer,
    private readonly vault: PayloadVault,
    private readonly config: ConfigService,
    @Optional() private readonly lifecycle?: RuntimeLifecycle,
  ) {
    lifecycle?.onDrain(() => {
      void this.stopAdmissions().catch(() => workerSignal('WORKER_UNAVAILABLE'));
    });
  }

  private get accepting() {
    return !this.closing && this.lifecycle?.accepting !== false && this.config.get('delivery.workersEnabled') !== false;
  }

  async onApplicationBootstrap(): Promise<void> {
    if (this.closing || this.config.get('delivery.workersEnabled') === false) return;
    await this.checkKeyring();
    if (this.lifecycle) this.lifecycle.onServing(() => this.start());
    else this.start();
  }

  private start() {
    if (!this.accepting || this.timer) return;
    this.timer = setInterval(() => this.kick(), 5000);
    this.timer.unref();
    workerSignal('WORKER_ENABLED');
    this.kick();
  }

  async watchConsumer(syncWorker: (accepting: boolean) => Promise<void>): Promise<void> {
    this.syncWorker = syncWorker;
    await syncWorker(this.ready && !this.closing);
  }

  private async setReady(ready: boolean): Promise<void> {
    this.ready = ready && !this.closing && this.config.get('delivery.workersEnabled') !== false;
    await this.syncWorker?.(this.ready);
  }

  private async checkKeyring(): Promise<void> {
    let keys: string[];
    try {
      keys = await this.store.activeKeys();
    } catch {
      await this.setReady(false);
      throw new Error('delivery.keyring_check_unavailable');
    }
    const available = keys.every((id) => this.vault.hasKey(id));
    if (!available) workerSignal('KEY_UNAVAILABLE');
    await this.setReady(available);
  }

  private kick(): void {
    if (!this.accepting || this.running) return;
    const began = performance.now();
    const run = () => this.tick();
    this.running = (this.lifecycle ? this.lifecycle.track('mail.tick', run) : run())
      .then(
        () => workerSignal('TICK_COMPLETED', performance.now() - began),
        () => workerSignal('TICK_FAILED', performance.now() - began),
      )
      .finally(() => {
        this.running = undefined;
      });
  }
  private stopAdmissions(): Promise<void> {
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    return (this.stopping ??= this.setReady(false));
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stopAdmissions();
    await this.running;
  }
  async onApplicationShutdown(): Promise<void> {
    if (!this.closing) await this.beforeApplicationShutdown();
  }

  async tick(): Promise<void> {
    if (!this.accepting) return;
    await this.store.recoverAbandoned();
    if (!this.accepting) return;
    await this.checkKeyring();
    if (!this.accepting) return;
    // Publishing a reference and checking Redis do not require access to its encrypted payload.
    const work = await this.store.duePublications();
    if (!this.accepting) return;
    const results = await Promise.allSettled(work.map((job) => this.publish(job)));
    if (results.some((result) => result.status === 'rejected')) throw new Error('delivery.publication_unavailable');
  }

  private async publish(p: Publication): Promise<void> {
    const id = jobId(p.eventId, p.generation);
    if (p.kind === 'inspect') {
      const state = await this.queue.getJobState(id);
      if (['unknown', 'failed', 'completed'].includes(state)) await this.store.publicationResult(p, 'missing');
      return;
    }
    try {
      await this.queue.add(
        'submit',
        { v: 1, eventId: p.eventId, generation: p.generation },
        { jobId: id, attempts: 1, removeOnComplete: true, removeOnFail: { age: 3600, count: 1000 } },
      );
    } catch {
      workerSignal('ENQUEUE_FAILED');
      await this.store.publicationResult(p, 'enqueue_error');
      return;
    }
    await this.store.publicationResult(p, 'ack');
  }

  async process(job: MailJob): Promise<void | 'defer'> {
    if (!this.ready || !this.accepting) return 'defer';
    const claim = await this.store.claim(
      job,
      (keyId) => this.ready && this.accepting && (keyId === null || this.vault.hasKey(keyId)),
    );
    if (claim === false) {
      await this.setReady(false);
      return 'defer';
    }
    if (!claim) return;
    if (!this.accepting) return this.unsent(claim, 'preparing', 'shutdown');
    let prepared: Awaited<ReturnType<MailService['prepare']>>;
    try {
      prepared = await this.prepare(claim);
    } catch (error) {
      if (!this.accepting) return this.unsent(claim, 'preparing', 'shutdown');
      const reason =
        error instanceof PayloadError || error instanceof EmailTemplateError ? error.code : 'prepare_unavailable';
      let state: Decision['state'] =
        reason === 'configuration_unavailable' || reason === 'prepare_unavailable' ? 'retry_wait' : 'failed_permanent';
      if (
        ['template_not_found', 'template_inactive'].includes(reason) &&
        ['welcome', 'direct', 'notice_optional'].includes(claim.mail.purpose)
      )
        state = 'suppressed';
      await this.store.finish(claim, 'preparing', { state, reason });
      return;
    }
    if (!this.accepting) return this.unsent(claim, 'preparing', 'shutdown');
    const timeout = this.config.get<number>('mailer.sendTimeoutMs') ?? 10_000;
    const start = performance.now();
    // An ambiguous commit response never grants permission to call the provider.
    if (!(await this.store.beginSend(claim, timeout, prepared.digest))) return;
    if (!this.accepting) return this.unsent(claim, 'dispatching', 'shutdown');
    // Count from before BEGIN. Reserve the entire send plus 5 s for the fenced result.
    const required = timeout + 5000;
    if (
      performance.now() - start + required >= timeout + 30_000 ||
      (this.lifecycle?.remaining() ?? Infinity) < required
    )
      return this.unsent(claim, 'dispatching', 'pre_send_budget');

    // No yield between the ownership check and entering send. Even a synchronous
    // throw from this point is ambiguous and can never enter the unsent path.
    let decision: Decision;
    try {
      const result = await this.provider.send(
        {
          to: [{ address: claim.mail.to }],
          subject: prepared.subject,
          html: prepared.html,
          correlationId: claim.mail.id,
          templateIdentifier: claim.mail.templateKey ?? undefined,
        },
        { signal: this.lifecycle?.signal },
      );
      decision = classify(result, claim.mail.to);
    } catch {
      decision = { state: 'outcome_unknown', reason: 'provider_error' };
    }
    // A DB error here leaves dispatching for the deadline reconciler. Never resubmit SMTP.
    await this.store.finish(claim, 'dispatching', decision);
  }

  private async unsent(claim: Claim, phase: 'preparing' | 'dispatching', reason: 'shutdown' | 'pre_send_budget') {
    await this.store.finish(claim, phase, { state: 'retry_wait', reason });
  }

  private async prepare(c: Claim): Promise<{ subject: string; html: string; digest?: string }> {
    const m = c.mail;
    if (!m.templateKey || !m.expiresAt) throw new PayloadError('integrity_failure');
    let variables: Record<string, unknown>;
    let subject = '';
    let digest: string | undefined;
    switch (m.purpose) {
      case 'welcome':
        variables = {
          userName: [c.account?.name, c.account?.surname].filter(Boolean).join(' '),
          appName: this.config.get('app.name', 'App'),
          loginUrl: this.config.get('app.frontendUrl', this.config.get('host.origin', '')),
          year: m.createdAt.getUTCFullYear(),
        };
        break;
      case 'notice_optional':
        variables = { title: c.notice?.title ?? '', content: c.notice?.content ?? '' };
        subject = c.notice?.title ?? '';
        break;
      case 'lock_alert':
        subject = 'Security alert: account temporarily locked';
        variables = {
          title: 'Account temporarily locked',
          message: 'Too many failed login attempts. Login has been temporarily locked for security reasons.',
          lockedUntil: m.lockEpisodeUntil?.toISOString(),
        };
        break;
      case 'direct':
      case 'recovery_user':
      case 'recovery_admin': {
        const row = await this.store.readPayload(m.id);
        if (!row) throw new PayloadError('integrity_failure');
        const plain = this.vault.open(
          {
            mailId: m.id,
            purpose: m.purpose,
            recipientUserId: m.recipientUserId,
            recoveryId: m.recoveryId,
            expectedEpoch: m.expectedEpoch,
            to: m.to,
            expiresAt: m.expiresAt,
          },
          row,
        );
        try {
          if (m.origin === 'magic_link') {
            const token = plain.toString('utf8');
            digest = digestAuthToken(token);
            const url = new URL(this.config.getOrThrow<string>('magicLink.baseUrl'));
            url.searchParams.set('token', token);
            variables = {
              loginUrl: url.toString(),
              expiryMinutes: Math.max(1, Math.round((m.expiresAt.getTime() - m.createdAt.getTime()) / 60_000)),
            };
            subject = 'Your Login Link';
          } else if (m.purpose === 'direct') {
            const value = JSON.parse(plain.toString('utf8')) as { subject: string; context: Record<string, unknown> };
            subject = value.subject;
            variables = value.context;
          } else {
            const token = plain.toString('utf8');
            digest = digestAuthToken(token);
            subject = m.purpose === 'recovery_admin' ? 'Сброс пароля администратором' : 'Сброс пароля';
            const url = new URL('/reset-password', this.config.getOrThrow<string>('host.origin'));
            url.searchParams.set('token', token);
            variables = { resetUrl: url.toString(), expiryMinutes: m.purpose === 'recovery_admin' ? 1440 : 60 };
          }
        } finally {
          plain.fill(0);
        }
        break;
      }
      default:
        throw new PayloadError('integrity_failure');
    }
    const rendered = await this.renderer.render({ identifier: m.templateKey, variables });
    return { html: rendered.html, subject: subject || rendered.subject, digest };
  }
}
