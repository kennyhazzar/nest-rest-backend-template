import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { MailService } from './mail.service';
import { Mail, MailStatus, MailTemplateType } from '../../domain';
import { MailRepository } from '../../domain/repositories';
import { EmailProvider, EmailSendResult } from '../../application/ports/email-provider';

describe('Existing mail queue and acceptance semantics', () => {
  const add = jest.fn();
  const send = jest.fn<Promise<EmailSendResult>, []>();
  const render = jest.fn();
  const update = jest.fn();
  const findById = jest.fn();
  const mail = new Mail(
    'mail-1',
    'user@example.test',
    'Subject',
    MailTemplateType.NOTIFICATION,
    { title: 'Title', content: 'Body' },
    MailStatus.PENDING,
    0,
    new Date(),
  );
  let service: MailService;

  beforeEach(() => {
    jest.clearAllMocks();
    render.mockResolvedValue({ html: '<p>Body</p>', subject: 'Fallback' });
    findById.mockResolvedValue(mail);
    update.mockResolvedValue(mail);
    service = new MailService(
      { add } as unknown as Queue,
      { send } as unknown as EmailProvider,
      { update, findById } as unknown as MailRepository,
      { render },
    );
  });
  afterEach(() => jest.restoreAllMocks());

  it('retains the exact existing backend/auth-service job shape', async () => {
    await service.addToQueue(mail);
    expect(add).toHaveBeenCalledWith('send-mail', {
      mailId: mail.id,
      to: mail.to,
      subject: mail.subject,
      template: mail.template,
      context: mail.context,
    });
  });

  it('records SENT only after acceptance with no rejected recipients', async () => {
    send.mockResolvedValue({
      outcome: 'accepted',
      delivery: 'unconfirmed',
      messageId: '<one>',
      accepted: [mail.to],
      rejected: [],
    });
    await service.sendMail(mail.id, mail.to, mail.subject, mail.template, mail.context);
    expect(send).toHaveBeenCalledWith({
      to: [{ address: mail.to }],
      subject: mail.subject,
      html: '<p>Body</p>',
      correlationId: mail.id,
      templateIdentifier: mail.template,
    });
    expect(update).toHaveBeenCalledWith(mail.id, { status: MailStatus.SENT, sentAt: expect.any(Date) });
  });

  it.each<EmailSendResult>([
    { outcome: 'rejected', kind: 'temporary', code: 'unavailable' },
    { outcome: 'rejected', kind: 'permanent', code: 'provider_rejected' },
    { outcome: 'unknown', code: 'timeout' },
    {
      outcome: 'accepted',
      delivery: 'unconfirmed',
      messageId: '<one>',
      accepted: [mail.to],
      rejected: [{ address: 'other@example.test', kind: 'permanent' }],
    },
  ])('keeps normalized failures/unknown/partial outcomes visible to existing retry callers', async (result) => {
    send.mockResolvedValue(result);
    await expect(service.sendMail(mail.id, mail.to, mail.subject, mail.template, mail.context)).rejects.toThrow(
      /^email\./,
    );
    expect(update).toHaveBeenCalledWith(mail.id, {
      status: MailStatus.FAILED,
      attempts: 1,
      errorMessage: expect.stringMatching(/^email\./),
    });
    expect(update).not.toHaveBeenCalledWith(mail.id, expect.objectContaining({ status: MailStatus.SENT }));
  });

  it('does not leak raw secondary persistence failures into job errors or logs', async () => {
    send.mockResolvedValue({ outcome: 'unknown', code: 'timeout' });
    findById.mockRejectedValue(new Error('opaque database values'));
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await expect(service.sendMail(mail.id, mail.to, mail.subject, mail.template, mail.context)).rejects.toThrow(
      /^email\.unknown\.timeout$/,
    );
    expect(log).toHaveBeenCalledWith({ event: 'email.failure_persistence_failed' });
  });
});
