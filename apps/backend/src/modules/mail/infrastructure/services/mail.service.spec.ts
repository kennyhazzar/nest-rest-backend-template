import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { MailProcessor } from '../processors/mail.processor';
import { DelayedError, type Job } from 'bullmq';
import type { EmailSendResult, EmailProvider } from '../../application/ports/email-provider';
import { EmailTemplateError } from '../../application/ports/email-template-renderer';
import { MailService } from './mail.service';
import { MailDeliveryStore } from '../mail-delivery.store';
import { PayloadVault } from '@libs/delivery/payload-vault';
import { mailJob, jobId } from '../delivery-outcome';

describe('Durable mail worker', () => {
  const to = 'ownership@example.test';
  const ref = { v: 1 as const, eventId: randomUUID(), generation: 2 };
  const publication = { ...ref, kind: 'publish', owner: randomUUID(), count: 1 };
  function fixture(lifecycle?: RuntimeLifecycle) {
    const store = {
      activeKeys: jest.fn().mockResolvedValue([]),
      duePublications: jest.fn().mockResolvedValue([publication]),
      recoverAbandoned: jest.fn(),
      publicationResult: jest.fn(),
      claim: jest.fn().mockResolvedValue({
        owner: randomUUID(),
        mail: {
          id: randomUUID(),
          purpose: 'notice_optional',
          templateKey: 'notification',
          to,
          expiresAt: new Date(Date.now() + 60_000),
        },
        notice: { title: 'Fixture', content: 'Body' },
      }),
      beginSend: jest.fn().mockResolvedValue(true),
      finish: jest.fn(),
    };
    const queue = { add: jest.fn(), getJobState: jest.fn() };
    const provider = { send: jest.fn() };
    const renderer = { render: jest.fn().mockResolvedValue({ html: '<p>Fixture</p>', subject: 'Fallback' }) };
    const vault = { hasKey: jest.fn().mockReturnValue(true) };
    const service = new MailService(
      queue,
      store as unknown as MailDeliveryStore,
      provider as unknown as EmailProvider,
      renderer,
      vault as unknown as PayloadVault,
      new ConfigService(),
      lifecycle,
    );
    return { queue, store, provider, renderer, vault, service };
  }
  it('publishes the strict reference envelope and reconciles a disappeared acknowledged job', async () => {
    const f = fixture();
    await f.service.tick();
    expect(f.queue.add).toHaveBeenCalledWith(
      'submit',
      ref,
      expect.objectContaining({ jobId: jobId(ref.eventId, 2), attempts: 1 }),
    );
    expect(f.store.publicationResult).toHaveBeenCalledWith(publication, 'ack');
    const inspection = { ...publication, kind: 'inspect' };
    f.store.duePublications.mockResolvedValue([inspection]);
    f.queue.getJobState.mockResolvedValue('unknown');
    await f.service.tick();
    expect(f.store.publicationResult).toHaveBeenCalledWith(inspection, 'missing');
  });
  it('holds local admission while still inspecting outbox references, and recovers after the historical key becomes available', async () => {
    const f = fixture(),
      changes = jest.fn().mockResolvedValue(undefined);
    await f.service.watchConsumer(changes);
    f.store.activeKeys.mockResolvedValue(['missing']);
    f.vault.hasKey.mockReturnValue(false);
    await f.service.tick();
    expect(changes).toHaveBeenLastCalledWith(false);
    expect(f.queue.add).toHaveBeenCalled();
    expect(await f.service.process(ref)).toBe('defer');
    expect(f.store.claim).not.toHaveBeenCalled();
    f.vault.hasKey.mockReturnValue(true);
    await f.service.tick();
    expect(changes).toHaveBeenLastCalledWith(true);
    f.store.claim.mockResolvedValue(false);
    expect(await f.service.process(ref)).toBe('defer');
    expect(changes).toHaveBeenLastCalledWith(false);
    await f.service.beforeApplicationShutdown();
    await f.service.tick();
    expect(changes).toHaveBeenLastCalledWith(false);
  });
  it('treats a delayed generation as live and fails local admission closed when key enumeration is unavailable', async () => {
    const f = fixture(),
      changes = jest.fn().mockResolvedValue(undefined);
    await f.service.watchConsumer(changes);
    f.store.duePublications.mockResolvedValue([{ ...publication, kind: 'inspect' }]);
    f.queue.getJobState.mockResolvedValue('delayed');
    await f.service.tick();
    expect(f.store.publicationResult).not.toHaveBeenCalled();
    f.store.activeKeys.mockRejectedValue(new Error('fixture'));
    await expect(f.service.tick()).rejects.toThrow('delivery.keyring_check_unavailable');
    expect(changes).toHaveBeenLastCalledWith(false);
  });
  it('rejects unexpected fields and malformed reference jobs', () => {
    expect(mailJob(ref)).toEqual(ref);
    for (const entry of [
      null,
      [],
      { ...ref, generation: 0 },
      { ...ref, context: {} },
      { ...ref, eventId: 'invalid' },
      Object.create(ref),
    ])
      expect(mailJob(entry)).toBeNull();
  });
  it('records an enqueue outage for the current publisher without invoking SMTP', async () => {
    const f = fixture();
    f.queue.add.mockRejectedValue(new Error('fixture'));
    await f.service.tick();
    expect(f.store.publicationResult).toHaveBeenCalledWith(publication, 'enqueue_error');
    expect(f.provider.send).not.toHaveBeenCalled();
  });
  it.each(['claim', 'render', 'beginSend', 'budget'] as const)(
    'settles a proven unsent attempt when shutdown crosses %s',
    async (point) => {
      const lifecycle = new RuntimeLifecycle();
      lifecycle.serve();
      const f = fixture(lifecycle);
      await f.service.tick();
      if (point === 'claim') {
        const original = f.store.claim();
        f.store.claim.mockImplementationOnce(() => {
          void lifecycle.stop();
          return original;
        });
      } else if (point === 'render') {
        f.renderer.render.mockImplementationOnce(() => {
          void lifecycle.stop();
          return { subject: 'Ready', html: 'Ready' };
        });
      } else if (point === 'beginSend') {
        f.store.beginSend.mockImplementationOnce(() => {
          void lifecycle.stop();
          return true;
        });
      } else jest.spyOn(lifecycle, 'remaining').mockReturnValue(14_999);
      await lifecycle.track('mail.process', () => f.service.process(ref));
      expect(f.provider.send).not.toHaveBeenCalled();
      expect(f.store.finish).toHaveBeenCalledTimes(1);
      const preparing = point === 'claim' || point === 'render';
      expect(f.store.finish).toHaveBeenCalledWith(expect.anything(), preparing ? 'preparing' : 'dispatching', {
        state: 'retry_wait',
        reason: point === 'budget' ? 'pre_send_budget' : 'shutdown',
      });
      expect(f.store.beginSend).toHaveBeenCalledTimes(preparing ? 0 : 1);
      expect((await lifecycle.stop()).failed).toBe(false);
      expect(await f.service.process(ref)).toBe('defer');
    },
  );
  it('defers a generation fetched after drain through the existing worker lock without requesting a new admission', async () => {
    const lifecycle = new RuntimeLifecycle();
    lifecycle.serve();
    const f = fixture(lifecycle);
    const processor = new MailProcessor(f.service, new ConfigService(), lifecycle);
    await f.service.tick();
    await lifecycle.stop();
    const claim = jest.spyOn(f.service, 'process');
    const track = jest.spyOn(lifecycle, 'track');
    const delayed = Promise.withResolvers<void>();
    const moveToDelayed = jest.fn().mockReturnValue(delayed.promise);
    const job = { name: 'submit', data: ref, moveToDelayed } as unknown as Job;
    const pending = processor.process(job, 'owned-lock');
    expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'owned-lock');
    expect(claim).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
    delayed.resolve();
    await expect(pending).rejects.toBeInstanceOf(DelayedError);
    expect(job.data).toEqual(ref);
    expect(f.store.claim).not.toHaveBeenCalled();
    expect(f.provider.send).not.toHaveBeenCalled();
  });
  it('does not compensate a lost reply from either dispatch transaction', async () => {
    const f = fixture();
    await f.service.tick();
    f.store.beginSend.mockRejectedValueOnce(new Error('test.lost_begin_send'));
    await expect(f.service.process(ref)).rejects.toThrow('test.lost_begin_send');
    expect(f.store.finish).not.toHaveBeenCalled();
    f.store.beginSend.mockImplementationOnce(async () => {
      await f.service.beforeApplicationShutdown();
      return true;
    });
    f.store.finish.mockRejectedValueOnce(new Error('test.lost_finish'));
    await expect(f.service.process(ref)).rejects.toThrow('test.lost_finish');
    expect(f.store.finish).toHaveBeenCalledTimes(1);
    expect(f.provider.send).not.toHaveBeenCalled();
  });
  it('keeps processing tracked through cancellation and the final unknown outcome write', async () => {
    jest.useFakeTimers();
    try {
      const lifecycle = new RuntimeLifecycle();
      lifecycle.serve();
      const f = fixture(lifecycle);
      const processor = new MailProcessor(f.service, new ConfigService(), lifecycle);
      await f.service.tick();
      const entered = Promise.withResolvers<AbortSignal>();
      const stored = Promise.withResolvers<void>();
      f.provider.send.mockImplementationOnce((_message: unknown, { signal }: { signal: AbortSignal }) => {
        entered.resolve(signal);
        return new Promise((_ok, fail) =>
          signal.addEventListener('abort', () => fail(new Error('test.interrupted')), { once: true }),
        );
      });
      f.store.finish.mockReturnValue(stored.promise);
      const active = processor.process({ name: 'submit', data: ref } as Job);
      const signal = await entered.promise;
      const stopping = lifecycle.stop();
      await jest.advanceTimersByTimeAsync(14_999);
      expect(signal.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect(f.store.finish).toHaveBeenCalledWith(expect.anything(), 'dispatching', {
        state: 'outcome_unknown',
        reason: 'provider_error',
      });
      expect(lifecycle.activeCount).toBe(1);
      stored.resolve();
      await active;
      expect((await stopping).timedOut).toBe(true);
      expect(f.provider.send).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
  const resultCases: [EmailSendResult, string][] = [
    [
      { outcome: 'accepted', delivery: 'unconfirmed', messageId: 'synthetic', accepted: [to], rejected: [] },
      'smtp_accepted',
    ],
    [
      {
        outcome: 'accepted',
        delivery: 'unconfirmed',
        messageId: 'synthetic',
        accepted: [to],
        rejected: [{ address: to, kind: 'permanent' }],
      },
      'smtp_partial',
    ],
    [
      { outcome: 'accepted', delivery: 'unconfirmed', messageId: 'synthetic', accepted: [], rejected: [] },
      'outcome_unknown',
    ],
    [{ outcome: 'rejected', kind: 'temporary', code: 'unavailable' }, 'retry_wait'],
    [{ outcome: 'rejected', kind: 'permanent', code: 'authentication' }, 'failed_permanent'],
    [{ outcome: 'unknown', code: 'timeout' }, 'outcome_unknown'],
  ];
  it.each(resultCases)(
    'records each structured provider outcome after a confirmed dispatch boundary',
    async (result, state) => {
      const f = fixture();
      await f.service.tick();
      f.provider.send.mockResolvedValue(result);
      await f.service.process(ref);
      expect(f.provider.send).toHaveBeenCalledTimes(1);
      expect(f.store.finish).toHaveBeenCalledWith(expect.anything(), 'dispatching', expect.objectContaining({ state }));
    },
  );
  it('suppresses an inactive optional template before SMTP', async () => {
    const f = fixture();
    await f.service.tick();
    f.renderer.render.mockRejectedValue(new EmailTemplateError('template_inactive'));
    await f.service.process(ref);
    expect(f.store.finish).toHaveBeenCalledWith(
      expect.anything(),
      'preparing',
      expect.objectContaining({ state: 'suppressed' }),
    );
    expect(f.provider.send).not.toHaveBeenCalled();
  });
  it('records an unsupported format as a permanent preparation failure before dispatch', async () => {
    const f = fixture();
    await f.service.tick();
    f.renderer.render.mockRejectedValue(new EmailTemplateError('unsupported_template_format'));
    await f.service.process(ref);
    expect(f.store.finish).toHaveBeenCalledWith(expect.anything(), 'preparing', {
      state: 'failed_permanent',
      reason: 'unsupported_template_format',
    });
    expect(f.store.beginSend).not.toHaveBeenCalled();
    expect(f.provider.send).not.toHaveBeenCalled();
  });
  it('requires confirmed commit before provider I/O; lost final outcome persistence never resubmits', async () => {
    const f = fixture();
    await f.service.tick();
    f.store.beginSend.mockRejectedValueOnce(new Error('fixture.commit'));
    await expect(f.service.process(ref)).rejects.toThrow('fixture.commit');
    expect(f.provider.send).not.toHaveBeenCalled();
    f.provider.send.mockRejectedValue(new Error('fixture.unknown'));
    f.store.finish.mockRejectedValue(new Error('fixture.final'));
    await expect(f.service.process(ref)).rejects.toThrow('fixture.final');
    expect(f.provider.send).toHaveBeenCalledTimes(1);
  });
});
