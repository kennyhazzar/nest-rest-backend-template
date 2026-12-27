import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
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
  function fixture() {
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
