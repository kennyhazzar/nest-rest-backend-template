import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { PayloadVault } from '@libs/delivery/payload-vault';
import type { MailDeliveryStore } from '@/modules/mail/infrastructure/mail-delivery.store';
import { MailProcessor } from '@/modules/mail/infrastructure/processors/mail.processor';
import { MailService } from '@/modules/mail/infrastructure/services/mail.service';
import { SmtpEmailProvider } from '@/modules/mail/infrastructure/smtp-email.provider';
import { SmtpFixture } from '../fixtures/smtp-fixture';

it('drains after SMTP DATA without a reply, recording the unknown outcome before transport teardown', async () => {
  const smtp = await new SmtpFixture({ finalReply: 'stall' }).start();
  const sendTimeoutMs = 1500;
  const config = new ConfigService({
    mailer: { host: '127.0.0.1', port: smtp.port, secure: false, from: 'sender@example.test', sendTimeoutMs },
    delivery: { payload: { activeKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } } },
  });
  const lifecycle = new RuntimeLifecycle();
  lifecycle.configure(sendTimeoutMs, 5000);
  const provider = new SmtpEmailProvider(config);
  const send = jest.spyOn(provider, 'send');
  const close = jest.fn(() => provider.onModuleDestroy());
  const writing = Promise.withResolvers<void>();
  const recorded = Promise.withResolvers<void>();
  const ref = { v: 1 as const, eventId: randomUUID(), generation: 1 };
  const store = {
    activeKeys: async () => [],
    recoverAbandoned: async () => undefined,
    duePublications: async () => [],
    claim: jest.fn().mockResolvedValue({
      owner: randomUUID(),
      mail: {
        id: randomUUID(),
        purpose: 'notice_optional',
        templateKey: 'notification',
        to: 'recipient@example.test',
        expiresAt: new Date(Date.now() + 60_000),
      },
    }),
    beginSend: jest.fn().mockResolvedValue(true),
    finish: jest.fn(() => {
      writing.resolve();
      return recorded.promise;
    }),
  };
  try {
    const service = new MailService(
      { add: jest.fn(), getJobState: jest.fn() },
      store as unknown as MailDeliveryStore,
      provider,
      { render: async () => ({ subject: 'Fixture', html: '<p>Fixture</p>' }) },
      new PayloadVault(config),
      config,
      lifecycle,
    );
    const processor = new MailProcessor(service, config, lifecycle);
    lifecycle.serve();
    await service.tick();
    const active = processor.process({ name: 'submit', data: ref } as Job);
    await Promise.race([smtp.waitForData(), active]);
    expect(store.finish).not.toHaveBeenCalled();
    const stopping = lifecycle.stop(close);
    expect(lifecycle.signal.aborted).toBe(false);
    await Promise.race([writing.promise, active]);
    expect(store.finish).toHaveBeenCalledTimes(1);
    expect(store.finish).toHaveBeenCalledWith(expect.anything(), 'dispatching', {
      state: 'outcome_unknown',
      reason: 'timeout',
    });
    await smtp.waitForNoConnections();
    expect(lifecycle.activeCount).toBe(1);
    expect(close).not.toHaveBeenCalled();
    recorded.resolve();
    await active;
    expect(await stopping).toEqual({ failed: false, timedOut: false, activeCount: 0 });
    expect(close).toHaveBeenCalledTimes(1);
    expect(await service.process(ref)).toBe('defer');
    expect(store.claim).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(smtp.recipientCount).toBe(1);
  } finally {
    recorded.resolve();
    await lifecycle.stop(close);
    await smtp.close();
  }
}, 10000);
