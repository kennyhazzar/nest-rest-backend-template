import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Pool } from 'pg';
import { ConfigService } from '@nestjs/config';
import { CommandBus } from '@nestjs/cqrs';
import { eq } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import { deliveryOutbox, mailAttempt, mailPayload, mailTemplate } from '@libs/database/delivery.schema';
import { MailService } from '@/modules/mail/infrastructure/services/mail.service';
import { MailRepositoryDrizzle } from '@/modules/mail/infrastructure/repositories/mail.repository.drizzle';
import { getTestApp, TestApp } from '../setup/app';
import { EmailProvider } from '../../apps/backend/src/modules/mail/application/ports/email-provider';
import { EmailTemplateRenderer } from '../../apps/backend/src/modules/mail/application/ports/email-template-renderer';
import { SendMailCommand } from '../../apps/backend/src/modules/mail/application/commands/send-mail.command';
import { MailStatus, MailTemplateType, TemplateRepository } from '../../apps/backend/src/modules/mail/domain';
import { waitFor, withPostgres } from '../infrastructure/readiness.cjs';
import { parseTestDsn } from '../infrastructure/ownership.cjs';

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

  const waitForMail = (id: string, state: MailStatus, reason?: string) =>
    waitFor(
      (signal) =>
        withPostgres(parseTestDsn(), signal, async (client) => {
          const row = await new MailRepositoryDrizzle(drizzle(client)).findById(id);
          if (row?.status !== state || (reason && row.errorMessage !== reason)) throw new Error('Pending mail outcome');
        }),
      'persisted mail outcome',
      15000,
    );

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

  it('renders a stored HTML override both directly and through the outbox and worker', async () => {
    const templates = testApp.app.get(TemplateRepository);
    const db = testApp.app.get<NodePgDatabase>(DRIZZLE_CONNECTION);
    const [original] = await db.select().from(mailTemplate).where(eq(mailTemplate.name, MailTemplateType.CONTACT_FORM));
    if (!original) throw new Error('Seeded disposable template is required');
    const fallback = `mail-fallback-${randomUUID()}`;
    try {
      await templates.update(original.id, {
        subject: fallback,
        content: '<html><body><a href="{{url}}">{{value}}</a></body></html>',
      });
      const context = { value: '<b>HTML fixture</b>', url: 'https://example.test/contact' };
      const rendered = await renderer.render({
        identifier: 'contact-form',
        variables: context,
      });
      const subject = `mail-html-${randomUUID()}`;
      const submitted = await provider.send({ to: [{ address: 'html@example.test' }], subject, html: rendered.html });
      if (submitted.outcome !== 'accepted') {
        // Closed provider codes diagnose the fixture without printing MIME, recipients or SDK errors.
        throw new Error(`MAIL_E2E_SUBMISSION_${submitted.outcome}_${submitted.code}`.toUpperCase());
      }
      const direct = await received(subject);
      expect(direct.HTML.includes('&lt;b&gt;HTML fixture&lt;/b&gt;')).toBe(true);
      const id = await testApp.app.get(CommandBus).execute(
        new SendMailCommand({
          to: 'html@example.test',
          subject: '',
          template: MailTemplateType.CONTACT_FORM,
          context,
        }),
      );
      const queued = await received(fallback);
      expect(queued.HTML === direct.HTML && queued.HTML.includes('href="https://example.test/contact"')).toBe(true);
      await waitForMail(id, MailStatus.SMTP_ACCEPTED);
      expect(await messageCount(fallback)).toBe(1);
      const events = await db
        .select({ state: deliveryOutbox.state })
        .from(deliveryOutbox)
        .where(eq(deliveryOutbox.mailId, id));
      expect(events).toEqual([{ state: 'consumed' }]);
    } finally {
      await db
        .update(mailTemplate)
        .set({ subject: original.subject, content: original.content, updatedAt: original.updatedAt })
        .where(eq(mailTemplate.id, original.id));
    }
  });

  async function messageCount(subject: string): Promise<number> {
    const list = await json<{ messages: Array<{ Subject: string }> }>('/api/v1/messages', AbortSignal.timeout(3000));
    return list.messages.filter((item) => item.Subject === subject).length;
  }

  it('runs the compiled operator preflight from an isolated directory and exposes only the closed report', async () => {
    const db = testApp.app.get<NodePgDatabase & { $client: Pool }>(DRIZZLE_CONNECTION);
    const [original] = await db.select().from(mailTemplate).where(eq(mailTemplate.name, MailTemplateType.CONTACT_FORM));
    const { host, port, database } = parseTestDsn();
    const actor = 'template_op_' + randomBytes(8).toString('hex');
    const password = randomBytes(32).toString('hex');
    const dsn = `postgresql://${actor}:${password}@${host}:${port}/${database}`;
    const entry = resolve('dist/apps/backend/apps/backend/src/modules/mail/infrastructure/operator-cli.js');
    const cwd = mkdtempSync(join(tmpdir(), 'mail-preflight-'));
    const marker = join(cwd, 'loaded');
    const sentinel = randomUUID();
    const run = (status: number) => {
      const child = spawnSync(process.execPath, [entry, '--check-templates'], {
        cwd,
        timeout: 20000,
        windowsHide: true,
        encoding: 'utf8',
        env: {
          NODE_ENV: 'test',
          APP_PROFILE: 'test',
          CONFIG_FILE: process.env.CONFIG_FILE,
          M3_OPERATOR_DSN: dsn,
          SystemRoot: process.env.SystemRoot,
        },
      });
      expect(child.status).toBe(status);
      expect(existsSync(marker)).toBe(false);
      expect(
        [sentinel, actor, password, original.subject].some((value) => (child.stdout + child.stderr).includes(value)),
      ).toBe(false);
      if (status === 1) {
        expect(child.stdout.length).toBe(0);
        expect(child.stderr.trim() === 'delivery.operator_failed').toBe(true);
      } else {
        expect(child.stderr.length).toBe(0);
        expect(child.stdout.includes('"ok":' + String(status === 0))).toBe(true);
        if (status === 2) expect(child.stdout.includes('unsupported_template_format')).toBe(true);
      }
    };
    try {
      writeFileSync(join(cwd, 'component.cjs'), "require('node:fs').writeFileSync('loaded','yes')");
      writeFileSync(join(cwd, '.mjmlconfig'), JSON.stringify({ packages: ['./component.cjs'] }));
      writeFileSync(join(cwd, '.mjmlconfig.js'), "require('./component.cjs')");
      await db.$client.query('CREATE ROLE m3_delivery_operator NOLOGIN');
      await db.$client.query('CREATE ROLE ' + actor + " LOGIN PASSWORD '" + password + "'");
      await db.$client.query('GRANT m3_delivery_operator TO ' + actor);
      run(1);
      await db.$client.query('GRANT SELECT(name,"isActive","deletedAt",content) ON mail_template TO ' + actor);
      await db.$client.query(
        'GRANT SELECT(id,"templateKey",purpose,origin,state,"expiresAt",cycle) ON mail TO ' + actor,
      );
      await db.$client.query('GRANT SELECT("mailId",cycle,state) ON delivery_outbox TO ' + actor);
      run(0);
      await db
        .update(mailTemplate)
        .set({ content: '<mjml>' + sentinel + '</mjml>' })
        .where(eq(mailTemplate.id, original.id));
      run(2);
    } finally {
      rmSync(cwd, { recursive: true });
      await db.update(mailTemplate).set({ content: original.content }).where(eq(mailTemplate.id, original.id));
    }
  });

  it('terminates legacy markup in preparation without SMTP, a retry cycle or an encrypted payload', async () => {
    const db = testApp.app.get<NodePgDatabase>(DRIZZLE_CONNECTION);
    const [original] = await db.select().from(mailTemplate).where(eq(mailTemplate.name, MailTemplateType.CONTACT_FORM));
    if (!original) throw new Error('Seeded disposable template is required');
    const subject = `mail-legacy-${randomUUID()}`;
    try {
      // Simulate content stored before the write guard existed in the runner-owned database.
      await db.update(mailTemplate).set({ content: '<mjml><mj-body/></mjml>' }).where(eq(mailTemplate.id, original.id));
      const id = await testApp.app.get(CommandBus).execute(
        new SendMailCommand({
          to: 'legacy@example.test',
          subject,
          template: MailTemplateType.CONTACT_FORM,
          context: {},
        }),
      );
      await waitForMail(id, MailStatus.FAILED_PERMANENT, 'unsupported_template_format');
      const events = await db
        .select({ eventId: deliveryOutbox.id, generation: deliveryOutbox.generation })
        .from(deliveryOutbox)
        .where(eq(deliveryOutbox.mailId, id));
      expect(events).toHaveLength(1);
      await testApp.app.get(MailService).process({ v: 1, ...events[0] });
      const attempts = await db
        .select({
          outcome: mailAttempt.outcome,
          reason: mailAttempt.reasonCode,
          dispatch: mailAttempt.dispatchStartedAt,
        })
        .from(mailAttempt)
        .where(eq(mailAttempt.mailId, id));
      expect(attempts).toEqual([
        { outcome: 'failed_permanent', reason: 'unsupported_template_format', dispatch: null },
      ]);
      expect(
        await db.select({ id: mailPayload.mailId }).from(mailPayload).where(eq(mailPayload.mailId, id)),
      ).toHaveLength(0);
      expect(await messageCount(subject)).toBe(0);
    } finally {
      await db.update(mailTemplate).set({ content: original.content }).where(eq(mailTemplate.id, original.id));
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
      await waitForMail(id, MailStatus.SMTP_ACCEPTED);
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
