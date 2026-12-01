import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { SmtpEmailProvider } from '../../apps/backend/src/modules/mail/infrastructure/smtp-email.provider';
import { EmailMessage } from '../../apps/backend/src/modules/mail/application/ports/email-provider';
import { SmtpFixture } from '../fixtures/smtp-fixture';

const message: EmailMessage = {
  to: [{ address: 'one@example.test' }],
  subject: 'Controlled fixture',
  html: '<p>Body</p>',
  text: 'Body',
};
const configuration = (port: number, sendTimeoutMs = 3000) =>
  new ConfigService({
    mailer: { host: '127.0.0.1', port, secure: false, from: 'sender@example.test', sendTimeoutMs },
  });

describe('Real SMTP failures, cancellation and connection ownership', () => {
  it('sends BCC through the SMTP envelope while excluding it from transmitted MIME headers', async () => {
    const fixture = await new SmtpFixture().start();
    const provider = new SmtpEmailProvider(configuration(fixture.port));
    try {
      expect(await provider.send({ ...message, bcc: [{ address: 'blind@example.test' }] })).toMatchObject({
        outcome: 'accepted',
        rejected: [],
      });
      expect(fixture.recipientCount).toBe(2);
      expect(fixture.sawBccHeader).toBe(false);
      await fixture.waitForNoConnections();
    } finally {
      await provider.onModuleDestroy();
      await fixture.close();
    }
  });

  it.each([450, 550] as const)('normalizes an actual %s recipient response', async (status) => {
    const fixture = await new SmtpFixture({ rejectRecipient: { address: 'one@example.test', status } }).start();
    const provider = new SmtpEmailProvider(configuration(fixture.port));
    try {
      expect(await provider.send(message)).toEqual({
        outcome: 'rejected',
        kind: status === 450 ? 'temporary' : 'permanent',
        code: 'provider_rejected',
      });
      await fixture.waitForNoConnections();
    } finally {
      await provider.onModuleDestroy();
      await fixture.close();
    }
  });

  it('distinguishes partial recipient acceptance from complete success', async () => {
    const fixture = await new SmtpFixture({ rejectRecipient: { address: 'bad@example.test', status: 550 } }).start();
    const provider = new SmtpEmailProvider(configuration(fixture.port));
    try {
      const result = await provider.send({ ...message, to: [...message.to, { address: 'bad@example.test' }] });
      expect(result).toMatchObject({
        outcome: 'accepted',
        delivery: 'unconfirmed',
        accepted: ['one@example.test'],
        rejected: [{ address: 'bad@example.test', kind: 'permanent' }],
      });
      await fixture.waitForNoConnections();
    } finally {
      await provider.onModuleDestroy();
      await fixture.close();
    }
  });

  it('bounds a stalled final DATA reply, returns UNKNOWN and closes the actual connection', async () => {
    const fixture = await new SmtpFixture({ finalReply: 'stall' }).start();
    const provider = new SmtpEmailProvider(configuration(fixture.port, 500));
    try {
      const started = Date.now();
      const sending = provider.send(message);
      await fixture.waitForData();
      expect(await sending).toEqual({ outcome: 'unknown', code: 'timeout' });
      expect(Date.now() - started < 3000).toBe(true);
      await fixture.waitForNoConnections();
    } finally {
      await provider.onModuleDestroy();
      await fixture.close();
    }
  });

  it('bounds a stalled server greeting using the whole-send deadline', async () => {
    const fixture = await new SmtpFixture({ stallGreeting: true }).start();
    const provider = new SmtpEmailProvider(configuration(fixture.port, 500));
    try {
      expect(await provider.send(message)).toEqual({ outcome: 'unknown', code: 'timeout' });
      await fixture.waitForNoConnections();
    } finally {
      await provider.onModuleDestroy();
      await fixture.close();
    }
  });

  it('cancels the owned SMTP connection without asserting that DATA was not accepted', async () => {
    const fixture = await new SmtpFixture({ finalReply: 'stall' }).start();
    const provider = new SmtpEmailProvider(configuration(fixture.port));
    const controller = new AbortController();
    try {
      const sending = provider.send(message, { signal: controller.signal });
      await fixture.waitForData();
      controller.abort(new Error('Untrusted cancellation reason'));
      expect(await sending).toEqual({ outcome: 'unknown', code: 'cancelled' });
      await fixture.waitForNoConnections();
    } finally {
      await provider.onModuleDestroy();
      await fixture.close();
    }
  });

  it('reports a lost final response as UNKNOWN instead of silently resending', async () => {
    const fixture = await new SmtpFixture({ finalReply: 'disconnect' }).start();
    const provider = new SmtpEmailProvider(configuration(fixture.port));
    try {
      expect(await provider.send(message)).toEqual({ outcome: 'unknown', code: 'connection_lost' });
      await fixture.waitForNoConnections();
    } finally {
      await provider.onModuleDestroy();
      await fixture.close();
    }
  });

  it('uses the real Nest shutdown lifecycle to abort and await an in-flight SMTP send', async () => {
    const fixture = await new SmtpFixture({ finalReply: 'stall' }).start();
    const module = await Test.createTestingModule({
      providers: [SmtpEmailProvider, { provide: ConfigService, useValue: configuration(fixture.port) }],
    }).compile();
    await module.init();
    const provider = module.get(SmtpEmailProvider);
    try {
      const sending = provider.send(message);
      await fixture.waitForData();
      await module.close();
      expect(await sending).toEqual({ outcome: 'unknown', code: 'shutdown' });
      await fixture.waitForNoConnections();
      expect(await provider.send(message)).toMatchObject({ outcome: 'rejected', code: 'shutdown' });
    } finally {
      await module.close();
      await fixture.close();
    }
  });
});
