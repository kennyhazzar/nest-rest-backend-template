import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { CommandBus } from '@nestjs/cqrs';
import { getTestApp, TestApp } from '../setup/app';
import { EmailProvider } from '../../apps/backend/src/modules/mail/application/ports/email-provider';
import { EmailTemplateRenderer } from '../../apps/backend/src/modules/mail/application/ports/email-template-renderer';
import { SendMailCommand } from '../../apps/backend/src/modules/mail/application/commands/send-mail.command';
import {
  MailRepository,
  MailStatus,
  MailTemplateType,
  TemplateRepository,
} from '../../apps/backend/src/modules/mail/domain';
import { waitFor } from '../infrastructure/readiness.cjs';

interface MailpitMessage {
  ID: string;
  Subject: string;
  From: { Address: string; Name: string };
  To: Array<{ Address: string }>;
  Cc: Array<{ Address: string }>;
  Bcc: Array<{ Address: string }>;
  ReplyTo: Array<{ Address: string }>;
  HTML: string;
  Text: string;
  Attachments: Array<{ PartID: string; FileName: string; ContentType: string; Size: number }>;
}

describe('Independent mail subsystem with owned Mailpit (E2E)', () => {
  let testApp: TestApp;
  let provider: EmailProvider;
  let renderer: EmailTemplateRenderer;
  let base: string;

  const json = async <T>(path: string, signal: AbortSignal): Promise<T> => {
    const response = await fetch(`${base}${path}`, { signal });
    if (!response.ok) throw new Error('Owned Mailpit request failed');
    return (await response.json()) as T;
  };
  const received = async (subject: string): Promise<MailpitMessage> => {
    let identifier: string | undefined;
    await waitFor(
      async (signal) => {
        const list = await json<{ messages: Array<{ ID: string; Subject: string }> }>('/api/v1/messages', signal);
        identifier = list.messages.find((item) => item.Subject === subject)?.ID;
        if (!identifier) throw new Error('Owned SMTP message is not present yet');
      },
      'owned Mailpit message',
      15000,
    );
    return json<MailpitMessage>(`/api/v1/message/${encodeURIComponent(identifier!)}`, AbortSignal.timeout(3000));
  };

  beforeAll(async () => {
    base = process.env.TEST_MAILPIT_HTTP_URL ?? '';
    if (!/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(base)) throw new Error('Owned Mailpit fixture URL is required');
    testApp = await getTestApp();
    provider = testApp.app.get(EmailProvider);
    renderer = testApp.app.get(EmailTemplateRenderer);
  });
  afterAll(async () => {
    await testApp?.close();
  });

  it('delivers HTML/text, named sender, multiple To, CC/BCC, Reply-To and exact attachment bytes', async () => {
    const subject = `mail-contract-${randomUUID()}`;
    const content = Buffer.from('Controlled attachment\u0000bytes');
    const result = await provider.send({
      from: { address: 'author@example.test', name: 'Author' },
      to: [{ address: 'one@example.test' }, { address: 'two@example.test' }],
      cc: [{ address: 'copy@example.test' }],
      bcc: [{ address: 'blind@example.test' }],
      replyTo: [{ address: 'reply@example.test' }],
      subject,
      html: '<p>Controlled HTML body</p>',
      text: 'Controlled plain text body',
      attachments: [{ filename: 'report.bin', content, contentType: 'application/octet-stream' }],
      correlationId: randomUUID(),
    });
    expect(result).toMatchObject({ outcome: 'accepted', delivery: 'unconfirmed', rejected: [] });
    const mail = await received(subject);
    expect(mail.From).toEqual({ Address: 'author@example.test', Name: 'Author' });
    expect(mail.To.map((value) => value.Address)).toEqual(['one@example.test', 'two@example.test']);
    expect(mail.Cc.map((value) => value.Address)).toEqual(['copy@example.test']);
    expect(mail.Bcc.map((value) => value.Address)).toEqual(['blind@example.test']);
    expect(mail.ReplyTo.map((value) => value.Address)).toEqual(['reply@example.test']);
    expect(mail.HTML.includes('Controlled HTML body')).toBe(true);
    expect(mail.Text.includes('Controlled plain text body')).toBe(true);
    expect(mail.Attachments).toHaveLength(1);
    expect(mail.Attachments[0]).toMatchObject({
      FileName: 'report.bin',
      ContentType: 'application/octet-stream',
      Size: content.length,
    });
    const part = await fetch(
      `${base}/api/v1/message/${encodeURIComponent(mail.ID)}/part/${encodeURIComponent(mail.Attachments[0].PartID)}`,
      { signal: AbortSignal.timeout(3000) },
    );
    expect(part.ok).toBe(true);
    expect(Buffer.from(await part.arrayBuffer()).equals(content)).toBe(true);
    // Mailpit reconstructs envelope-only recipients in stored Bcc metadata.
    // Privacy of the actual transmitted DATA headers is verified by the controlled SMTP fixture.
  });

  it('renders the packaged Handlebars welcome template and receives escaped HTML', async () => {
    const subject = `mail-hbs-${randomUUID()}`;
    const rendered = await renderer.render({
      identifier: 'welcome',
      variables: { appName: 'Fixture', userName: '<em>User</em>', loginUrl: 'https://example.test/login', year: 2026 },
    });
    expect(await provider.send({ to: [{ address: 'hbs@example.test' }], subject, html: rendered.html })).toMatchObject({
      outcome: 'accepted',
    });
    const mail = await received(subject);
    expect(mail.HTML.includes('&lt;em&gt;User&lt;/em&gt;')).toBe(true);
  });

  it('renders stored Handlebars/MJML through the independent renderer and real SMTP', async () => {
    const templates = testApp.app.get(TemplateRepository);
    const original = await templates.findByName(MailTemplateType.CONTACT_FORM);
    if (!original) throw new Error('Seeded disposable template is required');
    try {
      await templates.update(original.id, {
        content:
          '<mjml><mj-body><mj-section><mj-column><mj-text>{{value}}</mj-text></mj-column></mj-section></mj-body></mjml>',
      });
      const rendered = await renderer.render({
        identifier: 'contact-form',
        variables: { value: '<b>MJML fixture</b>' },
      });
      const subject = `mail-mjml-${randomUUID()}`;
      const submitted = await provider.send({ to: [{ address: 'mjml@example.test' }], subject, html: rendered.html });
      if (submitted.outcome !== 'accepted') {
        // Closed provider codes diagnose the fixture without printing MIME, recipients or SDK errors.
        throw new Error(`MAIL_E2E_SUBMISSION_${submitted.outcome}_${submitted.code}`.toUpperCase());
      }
      const mail = await received(subject);
      expect(mail.HTML.includes('<html')).toBe(true);
      expect(mail.HTML.includes('&lt;b&gt;MJML fixture&lt;/b&gt;')).toBe(true);
    } finally {
      await templates.update(original.id, { content: original.content ?? '' });
    }
  });

  it.each(['content', 'message'] as const)(
    'renders the supported direct notification context with %s through a reference-only job',
    async (field) => {
      const subject = `mail-queue-${randomUUID()}`;
      const commands = testApp.app.get(CommandBus);
      const id = await commands.execute(
        new SendMailCommand({
          to: 'notification@example.test',
          subject,
          template: MailTemplateType.NOTIFICATION,
          context: { title: 'Title', [field]: 'Legacy notification body' },
        }),
      );
      const mail = await received(subject);
      expect(mail.HTML.includes('Legacy notification body')).toBe(true);
      await waitFor(
        async () => {
          const row = await testApp.app.get(MailRepository).findById(id);
          if (row?.status !== MailStatus.SMTP_ACCEPTED)
            throw new Error('Transport acceptance has not been persisted yet');
        },
        'mail acceptance status',
        5000,
      );
    },
  );

  it('preserves the auth-service ForgotPassword producer, BullMQ worker and reset template flow', async () => {
    const config = testApp.app.get(ConfigService);
    const response = await testApp.request
      .post('/api/v1/auth/forgot-password')
      .send({ email: config.getOrThrow<string>('admin.email') })
      .timeout({ response: 5000, deadline: 10000 })
      .expect(201);
    expect(Boolean((response.body as { data?: { success?: boolean } }).data?.success)).toBe(true);
    const mail = await received('Сброс пароля');
    // The generated runtime token and complete body stay in memory and never enter snapshots/logs.
    expect(/reset-password\?token&#x3D;[a-f0-9]{64}/.test(mail.HTML)).toBe(true);
    expect(mail.HTML.includes('60 minutes')).toBe(true);
  });
});
