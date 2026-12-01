import type { EmailAddress, EmailMessage } from './ports/email-provider';

export const containsEmailHeaderControls = (value: string): boolean =>
  Array.from(value).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const ADDRESS = /^[^\s<>@,;:"()[\]\\]+@[^\s<>@,;:"()[\]\\]+$/u;
const IDENTIFIER = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export class EmailMessageValidationError extends Error {
  constructor() {
    super('email.invalid_message');
    this.name = 'EmailMessageValidationError';
  }
}

export function isEmailAddress(value: unknown): value is EmailAddress {
  if (!value || typeof value !== 'object') return false;
  const { address, name } = value as Partial<EmailAddress>;
  return (
    typeof address === 'string' &&
    address.length <= 254 &&
    !containsEmailHeaderControls(address) &&
    ADDRESS.test(address) &&
    (name === undefined || (typeof name === 'string' && name.length <= 200 && !containsEmailHeaderControls(name)))
  );
}

export function isEmailTemplateIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100 && IDENTIFIER.test(value);
}

export function validateEmailMessage(message: EmailMessage): void {
  const fail = (): never => {
    throw new EmailMessageValidationError();
  };
  if (!message || typeof message !== 'object') fail();
  if (message.from !== undefined && !isEmailAddress(message.from)) fail();
  if (!Array.isArray(message.to) || message.to.length === 0) fail();
  const groups = [message.to, message.cc, message.bcc, message.replyTo];
  let count = 0;
  for (const group of groups) {
    if (group === undefined) continue;
    if (!Array.isArray(group)) fail();
    count += group.length;
    if (count > 100) fail();
    if (!group.every(isEmailAddress)) fail();
  }
  if (
    typeof message.subject !== 'string' ||
    message.subject.length > 500 ||
    containsEmailHeaderControls(message.subject)
  )
    fail();
  if (!message.html && !message.text) fail();
  for (const body of [message.html, message.text]) {
    if (body !== undefined && (typeof body !== 'string' || Buffer.byteLength(body) > 1024 * 1024)) fail();
  }
  if (
    message.correlationId !== undefined &&
    (typeof message.correlationId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(message.correlationId))
  )
    fail();
  if (message.templateIdentifier !== undefined && !isEmailTemplateIdentifier(message.templateIdentifier)) fail();
  if (message.idempotencyKey !== undefined && typeof message.idempotencyKey !== 'string') fail();
  if (message.attachments !== undefined && !Array.isArray(message.attachments)) fail();
  if ((message.attachments?.length ?? 0) > 10) fail();
  let bytes = 0;
  for (const attachment of message.attachments ?? []) {
    if (!attachment || typeof attachment !== 'object') fail();
    if (
      typeof attachment.filename !== 'string' ||
      !attachment.filename ||
      attachment.filename.length > 200 ||
      containsEmailHeaderControls(attachment.filename) ||
      /[/\\]/.test(attachment.filename) ||
      !(attachment.content instanceof Uint8Array)
    )
      fail();
    bytes += attachment.content.byteLength;
    if (bytes > 10 * 1024 * 1024) fail();
    if (
      attachment.contentType !== undefined &&
      (typeof attachment.contentType !== 'string' ||
        !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(attachment.contentType))
    )
      fail();
    if (
      attachment.contentId !== undefined &&
      (typeof attachment.contentId !== 'string' || !/^[a-zA-Z0-9._@-]{1,200}$/.test(attachment.contentId))
    )
      fail();
  }
}
