import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type {
  NodemailerError,
  SendMailOptions,
  SMTPSentMessageInfo,
  SMTPTransportOptions,
  Transporter,
} from 'nodemailer';

import {
  EmailMessage,
  EmailProvider,
  EmailRecipientRejection,
  EmailSendResult,
} from '../application/ports/email-provider';
import { EmailMessageValidationError, validateEmailMessage } from '../application/email-message.validation';
import { readSmtpEmailConfiguration, SmtpEmailConfiguration } from './smtp-email.configuration';

/** No raw SDK error, SMTP reply, credentials or message content crosses this boundary. */
export function normalizeSmtpError(error: unknown, abortCode?: 'cancelled' | 'timeout' | 'shutdown'): EmailSendResult {
  const failure = error && typeof error === 'object' ? (error as Partial<NodemailerError>) : {};
  if (failure.code === 'EABORT' || abortCode) return { outcome: 'unknown', code: abortCode ?? 'cancelled' };
  const status = failure.responseCode;
  if (typeof status === 'number' && status >= 400 && status < 600) {
    return {
      outcome: 'rejected',
      kind: status >= 500 && status !== 503 ? 'permanent' : 'temporary',
      code: failure.code === 'EAUTH' ? 'authentication' : 'provider_rejected',
    };
  }
  if (failure.code === 'EAUTH') return { outcome: 'rejected', kind: 'permanent', code: 'authentication' };
  if (
    failure.code === 'EDNS' ||
    failure.code === 'ECONNREFUSED' ||
    failure.originalCode === 'ECONNREFUSED' ||
    failure.originalCode === 'ENETUNREACH' ||
    failure.originalCode === 'EHOSTUNREACH'
  )
    return { outcome: 'rejected', kind: 'temporary', code: 'unavailable' };
  // Nodemailer can report command=CONN even after DATA. It is not a phase proof.
  if (failure.code === 'ETIMEDOUT') return { outcome: 'unknown', code: 'timeout' };
  if (failure.code === 'ECONNECTION' || failure.code === 'ESOCKET')
    return { outcome: 'unknown', code: 'connection_lost' };
  return { outcome: 'unknown', code: 'provider_error' };
}

export function mapSmtpMessage(message: EmailMessage, from: string, signal: AbortSignal): SendMailOptions {
  const address = ({ address, name }: { address: string; name?: string }) => ({ address, name: name ?? '' });
  return {
    from: address(message.from ?? { address: from }),
    to: message.to.map(address),
    cc: message.cc?.map(address),
    bcc: message.bcc?.map(address),
    replyTo: message.replyTo?.map(address),
    subject: message.subject,
    html: message.html,
    text: message.text,
    attachments: message.attachments?.map((attachment) => ({
      filename: attachment.filename,
      content: Buffer.from(attachment.content),
      contentType: attachment.contentType,
      cid: attachment.contentId,
      contentDisposition: attachment.contentId ? 'inline' : 'attachment',
    })),
    headers: message.correlationId ? { 'X-Correlation-Id': message.correlationId } : undefined,
    disableFileAccess: true,
    disableUrlAccess: true,
    signal,
  };
}

@Injectable()
export class SmtpEmailProvider extends EmailProvider implements OnModuleDestroy {
  readonly capabilities = Object.freeze({ cancellation: 'in-flight' as const, idempotency: false });
  private readonly logger = new Logger(SmtpEmailProvider.name);
  private readonly config: SmtpEmailConfiguration;
  private readonly transport: Transporter<SMTPSentMessageInfo, SMTPTransportOptions>;
  private readonly active = new Map<AbortController, Promise<EmailSendResult>>();
  private closing = false;

  constructor(config: ConfigService) {
    super();
    this.config = readSmtpEmailConfiguration(config);
    this.transport = nodemailer.createTransport({
      host: this.config.host,
      port: this.config.port,
      secure: this.config.secure,
      requireTLS: this.config.requireTLS,
      tls: this.config.tls,
      auth: this.config.auth,
      pool: false,
      connectionTimeout: this.config.connectionTimeoutMs,
      greetingTimeout: this.config.greetingTimeoutMs,
      socketTimeout: this.config.socketTimeoutMs,
      dnsTimeout: this.config.connectionTimeoutMs,
      // close() destroys owned sockets before the send callback instead of a half-close grace.
      socketCloseTimeout: 0,
      disableFileAccess: true,
      disableUrlAccess: true,
      maxRecipients: 100,
      logger: false,
      debug: false,
    });
  }

  async send(message: EmailMessage, options: { readonly signal?: AbortSignal } = {}): Promise<EmailSendResult> {
    try {
      validateEmailMessage(message);
    } catch (error) {
      if (error instanceof EmailMessageValidationError)
        return { outcome: 'rejected', kind: 'permanent', code: 'invalid_message' };
      throw error;
    }
    if (message.idempotencyKey !== undefined)
      return { outcome: 'rejected', kind: 'permanent', code: 'unsupported_idempotency' };
    if (this.closing) return { outcome: 'rejected', kind: 'temporary', code: 'shutdown' };
    if (options.signal?.aborted) return { outcome: 'rejected', kind: 'temporary', code: 'cancelled' };
    const controller = new AbortController();
    let abortCode: 'cancelled' | 'timeout' | 'shutdown' | undefined;
    const cancel = () => {
      abortCode ??= this.closing ? 'shutdown' : 'cancelled';
      // Never forward an arbitrary external signal.reason into SDK logs or errors.
      controller.abort();
    };
    options.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => {
      abortCode ??= 'timeout';
      controller.abort();
    }, this.config.sendTimeoutMs);
    const pending = this.deliver(message, controller.signal, () => abortCode);
    this.active.set(controller, pending);
    try {
      const result = await pending;
      // This structured record deliberately excludes recipient, body, context and provider messageId.
      this.logger.debug({
        event: 'email.submission',
        outcome: result.outcome,
        ...(result.outcome === 'accepted'
          ? { acceptedCount: result.accepted.length, rejectedCount: result.rejected.length }
          : { code: result.code }),
      });
      return result;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      this.active.delete(controller);
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    const pending = [...this.active.values()];
    for (const controller of this.active.keys()) controller.abort();
    await Promise.allSettled(pending);
    this.transport.close();
  }

  private async deliver(
    message: EmailMessage,
    signal: AbortSignal,
    abortCode: () => 'cancelled' | 'timeout' | 'shutdown' | undefined,
  ): Promise<EmailSendResult> {
    try {
      const info = await this.transport.sendMail(mapSmtpMessage(message, this.config.from, signal));
      if (!info.accepted.length) return { outcome: 'unknown', code: 'provider_error' };
      const rejected: EmailRecipientRejection[] = info.rejected.map((address) => {
        const status = info.rejectedErrors?.find((error) => error.recipient === address)?.responseCode;
        return {
          address,
          kind:
            typeof status !== 'number'
              ? 'unknown'
              : status >= 500 && status < 600 && status !== 503
                ? 'permanent'
                : status >= 400 && status < 500
                  ? 'temporary'
                  : 'unknown',
        };
      });
      return {
        outcome: 'accepted',
        delivery: 'unconfirmed',
        messageId: info.messageId,
        accepted: info.accepted,
        rejected,
      };
    } catch (error) {
      return normalizeSmtpError(error, this.closing ? 'shutdown' : abortCode());
    }
  }
}
