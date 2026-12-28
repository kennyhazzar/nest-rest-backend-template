import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { SendMailOptions, SMTPSentMessageInfo, SMTPTransportOptions, Transporter } from 'nodemailer';

import type { EmailMessage } from '../application/ports/email-provider';
import { readSmtpEmailConfiguration } from './smtp-email.configuration';
import { mapSmtpMessage, normalizeSmtpError, SmtpEmailProvider } from './smtp-email.provider';

const settings = { host: '127.0.0.1', port: 1025, secure: false, from: 'sender@example.test' };
const message: EmailMessage = { to: [{ address: 'one@example.test' }], subject: 'Subject', text: 'Body' };
const accepted: SMTPSentMessageInfo = {
  messageId: '<controlled@example.test>',
  accepted: ['one@example.test'],
  rejected: [],
  response: '250 accepted',
  envelope: { from: 'sender@example.test', to: ['one@example.test'] },
  envelopeTime: 1,
  messageTime: 1,
  messageSize: 1,
};

describe('SMTP configuration', () => {
  it('supports a minimal unauthenticated Mailpit configuration and safe TLS defaults', () => {
    expect(readSmtpEmailConfiguration(new ConfigService({ mailer: settings }))).toMatchObject({
      ...settings,
      auth: undefined,
      sendTimeoutMs: 10000,
    });
    expect(
      readSmtpEmailConfiguration(new ConfigService({ mailer: { ...settings, port: 465, secure: undefined } })),
    ).toMatchObject({ secure: true });
    expect(
      readSmtpEmailConfiguration(
        new ConfigService({
          host: { environment: 'production' },
          mailer: { ...settings, host: 'smtp.example.test', port: 587 },
        }),
      ),
    ).toMatchObject({
      secure: false,
      requireTLS: true,
      tls: { servername: 'smtp.example.test', rejectUnauthorized: true },
    });
  });

  it('requires a verified transport and a DNS name in production', () => {
    const config = (options: Record<string, unknown>) =>
      new ConfigService({
        host: { environment: 'production' },
        mailer: { ...settings, host: 'smtp.example.test', ...options },
      });
    expect(() => readSmtpEmailConfiguration(config({ requireTLS: false }))).toThrow('email.configuration.requireTLS');
    expect(() => readSmtpEmailConfiguration(config({ host: '127.0.0.1' }))).toThrow();
    expect(readSmtpEmailConfiguration(config({ secure: true, requireTLS: false }))).toMatchObject({
      secure: true,
      tls: { rejectUnauthorized: true, servername: 'smtp.example.test', minVersion: 'TLSv1.2' },
    });
  });

  it.each([
    { provider: 'uninstalled-provider' },
    { host: 'smtp://user:opaque@example.test' },
    { port: '1025' },
    { port: 0 },
    { secure: 'false' },
    { requireTLS: 'true' },
    { from: 'unsafe\nfrom@example.test' },
    { user: 'controlled', pass: undefined },
    { pass: 'opaque', user: undefined },
    { sendTimeoutMs: 0 },
    { connectionTimeoutMs: 120001 },
  ])('fails closed without credentials in its configuration error', (invalid) => {
    expect(() => readSmtpEmailConfiguration(new ConfigService({ mailer: { ...settings, ...invalid } }))).toThrow(
      /^email\.configuration\.[a-zA-Z]+$/,
    );
  });
});

describe('SMTP normalized outcomes', () => {
  it.each([
    [
      { responseCode: 450, code: 'EENVELOPE' },
      { outcome: 'rejected', kind: 'temporary', code: 'provider_rejected' },
    ],
    [
      { responseCode: 550, code: 'EENVELOPE' },
      { outcome: 'rejected', kind: 'permanent', code: 'provider_rejected' },
    ],
    [{ responseCode: 503 }, { outcome: 'rejected', kind: 'temporary', code: 'provider_rejected' }],
    [
      { responseCode: 535, code: 'EAUTH' },
      { outcome: 'rejected', kind: 'permanent', code: 'authentication' },
    ],
    [{ code: 'EAUTH' }, { outcome: 'rejected', kind: 'permanent', code: 'authentication' }],
    [{ code: 'EDNS' }, { outcome: 'rejected', kind: 'temporary', code: 'unavailable' }],
    [
      { code: 'ESOCKET', originalCode: 'ECONNREFUSED' },
      { outcome: 'rejected', kind: 'temporary', code: 'unavailable' },
    ],
    [
      { code: 'ETIMEDOUT', command: 'CONN' },
      { outcome: 'unknown', code: 'timeout' },
    ],
    [{ code: 'EABORT' }, { outcome: 'unknown', code: 'cancelled' }],
    [{ code: 'ECONNECTION' }, { outcome: 'unknown', code: 'connection_lost' }],
    [{ code: 'ESOCKET' }, { outcome: 'unknown', code: 'connection_lost' }],
    ['opaque provider failure', { outcome: 'unknown', code: 'provider_error' }],
  ])('normalizes known categories without exposing provider response/body', (error, expected) => {
    expect(normalizeSmtpError(error)).toEqual(expected);
    expect(normalizeSmtpError({ ...Object(error), response: 'opaque response', message: 'opaque message' })).toEqual(
      typeof error === 'object' ? expected : { outcome: 'unknown', code: 'provider_error' },
    );
  });

  it('maps all supported fields explicitly and copies attachment bytes', () => {
    const content = new Uint8Array([0, 1, 255]);
    const signal = new AbortController().signal;
    const mapped = mapSmtpMessage(
      {
        ...message,
        from: { address: 'author@example.test', name: 'Author' },
        cc: [{ address: 'cc@example.test' }],
        bcc: [{ address: 'bcc@example.test' }],
        replyTo: [{ address: 'reply@example.test' }],
        html: '<p>HTML</p>',
        attachments: [{ filename: 'image.png', content, contentType: 'image/png', contentId: 'image-1' }],
        correlationId: 'controlled-1',
      },
      settings.from,
      signal,
    );
    content[0] = 99;
    expect(mapped).toMatchObject({
      from: { address: 'author@example.test', name: 'Author' },
      cc: [{ address: 'cc@example.test' }],
      bcc: [{ address: 'bcc@example.test' }],
      replyTo: [{ address: 'reply@example.test' }],
      html: '<p>HTML</p>',
      text: 'Body',
      disableFileAccess: true,
      disableUrlAccess: true,
      signal,
      headers: { 'X-Correlation-Id': 'controlled-1' },
    });
    expect(mapped.attachments?.[0]).toMatchObject({
      content: Buffer.from([0, 1, 255]),
      cid: 'image-1',
      contentDisposition: 'inline',
    });
  });
});

describe('SMTP provider dispatch and lifecycle', () => {
  const sendMail = jest.fn<Promise<SMTPSentMessageInfo>, [SendMailOptions]>();
  const close = jest.fn();
  let factory: jest.SpyInstance;
  let log: jest.SpyInstance;

  beforeEach(() => {
    sendMail.mockReset().mockResolvedValue(accepted);
    close.mockReset();
    factory = jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail,
      close,
    } as unknown as Transporter<SMTPSentMessageInfo, SMTPTransportOptions>);
    log = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('uses native bounded SMTP cancellation and reports acceptance without delivery', async () => {
    const provider = new SmtpEmailProvider(new ConfigService({ mailer: settings }));
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({ pool: false, socketCloseTimeout: 0, logger: false, disableFileAccess: true }),
    );
    await expect(provider.send(message)).resolves.toEqual({
      outcome: 'accepted',
      delivery: 'unconfirmed',
      messageId: accepted.messageId,
      accepted: ['one@example.test'],
      rejected: [],
    });
    expect(log).toHaveBeenCalledWith({
      event: 'email.submission',
      outcome: 'accepted',
      acceptedCount: 1,
      rejectedCount: 0,
    });
    await provider.onModuleDestroy();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('preserves partial acceptance and per-recipient permanent/temporary rejection', async () => {
    sendMail.mockResolvedValue({
      ...accepted,
      rejected: ['bad@example.test', 'busy@example.test'],
      rejectedErrors: [
        Object.assign(new Error('opaque'), { recipient: 'bad@example.test', responseCode: 550 }),
        Object.assign(new Error('opaque'), { recipient: 'busy@example.test', responseCode: 450 }),
      ],
    });
    const provider = new SmtpEmailProvider(new ConfigService({ mailer: settings }));
    expect(await provider.send(message)).toMatchObject({
      outcome: 'accepted',
      rejected: [
        { address: 'bad@example.test', kind: 'permanent' },
        { address: 'busy@example.test', kind: 'temporary' },
      ],
    });
  });

  it('rejects unsupported idempotency, invalid input and pre-aborted sends before network I/O', async () => {
    const provider = new SmtpEmailProvider(new ConfigService({ mailer: settings }));
    expect(provider.capabilities).toEqual({ cancellation: 'in-flight', idempotency: false });
    await expect(provider.send({ ...message, idempotencyKey: 'key' })).resolves.toMatchObject({
      code: 'unsupported_idempotency',
    });
    await expect(provider.send({ ...message, to: [] })).resolves.toMatchObject({ code: 'invalid_message' });
    await expect(provider.send(message, { signal: AbortSignal.abort() })).resolves.toMatchObject({
      outcome: 'rejected',
      code: 'cancelled',
    });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('cancels the actual send on its overall deadline and clears its listener', async () => {
    let captured: AbortSignal | undefined;
    sendMail.mockImplementation(
      (options) =>
        new Promise((_, reject) => {
          captured = options.signal;
          options.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('opaque'), { code: 'EABORT', response: 'opaque' })),
            {
              once: true,
            },
          );
        }),
    );
    const provider = new SmtpEmailProvider(new ConfigService({ mailer: { ...settings, sendTimeoutMs: 50 } }));
    await expect(provider.send(message)).resolves.toEqual({ outcome: 'unknown', code: 'timeout' });
    expect(captured?.aborted).toBe(true);
    await provider.onModuleDestroy();
  });

  it('aborts and awaits active sends at shutdown, then rejects new work', async () => {
    sendMail.mockImplementation(
      (options) =>
        new Promise((_, reject) => {
          options.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('opaque'), { code: 'EABORT' })),
            { once: true },
          );
        }),
    );
    const provider = new SmtpEmailProvider(new ConfigService({ mailer: settings }));
    const pending = provider.send(message);
    await provider.onModuleDestroy();
    await expect(pending).resolves.toEqual({ outcome: 'unknown', code: 'shutdown' });
    await expect(provider.send(message)).resolves.toEqual({ outcome: 'rejected', kind: 'temporary', code: 'shutdown' });
  });
});
