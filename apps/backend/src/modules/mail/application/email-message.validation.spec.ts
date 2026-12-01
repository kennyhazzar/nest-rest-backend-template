import { validateEmailMessage } from './email-message.validation';
import type { EmailMessage } from './ports/email-provider';

const valid: EmailMessage = {
  to: [{ address: 'one@example.test', name: 'One' }],
  subject: 'Controlled message',
  text: 'Plain text',
};

describe('Email message contract validation', () => {
  it('accepts multiple recipients, independent bodies, reply addresses and byte attachments', () => {
    expect(() =>
      validateEmailMessage({
        ...valid,
        from: { address: 'sender@example.test' },
        to: [...valid.to, { address: 'two@example.test' }],
        cc: [{ address: 'copy@example.test' }],
        bcc: [{ address: 'blind@example.test' }],
        replyTo: [{ address: 'reply@example.test' }],
        html: '<p>HTML</p>',
        attachments: [{ filename: 'report.txt', content: new Uint8Array([0, 1, 255]), contentType: 'text/plain' }],
        correlationId: 'mail:controlled-1',
        templateIdentifier: 'welcome',
      }),
    ).not.toThrow();
  });

  it.each<Partial<EmailMessage>>([
    { to: [] },
    { to: [{ address: 'one@example.test,other@example.test' }] },
    { to: [{ address: 'one@example.test\r\nBcc: other@example.test' }] },
    { cc: [{ address: 'missing-domain' }] },
    { replyTo: [{ address: 'reply@example.test', name: 'Reply\nInjected' }] },
    { subject: 'Subject\r\nX-Header: value' },
    { html: undefined, text: undefined },
    { to: Array.from({ length: 101 }, () => ({ address: 'one@example.test' })) },
    { correlationId: 'unsafe\nvalue' },
    { templateIdentifier: '../welcome' },
    { text: 'x'.repeat(1024 * 1024 + 1) },
    { attachments: [{ filename: '../file.txt', content: new Uint8Array([1]) }] },
    { attachments: [{ filename: 'file.txt', content: new Uint8Array([1]), contentType: 'text/plain\r\nBad' }] },
    { attachments: [{ filename: 'file.txt', content: new Uint8Array([1]), contentId: '<bad>' }] },
    { attachments: [{ filename: 'file.bin', content: new Uint8Array(10 * 1024 * 1024 + 1) }] },
  ])('rejects invalid input without echoing any submitted value', (invalid) => {
    expect(() => validateEmailMessage({ ...valid, ...invalid })).toThrow('email.invalid_message');
  });

  it('rejects a path/URL attachment object from an untyped caller', () => {
    const message = { ...valid, attachments: [{ filename: 'file.txt', path: 'https://example.test/secret' }] };
    expect(() => validateEmailMessage(message as unknown as EmailMessage)).toThrow('email.invalid_message');
  });

  it('rejects an oversized recipient group before inspecting its elements', () => {
    const getter = jest.fn(() => ({ address: 'one@example.test' }));
    const recipients = new Array(101) as EmailMessage['to'];
    Object.defineProperty(recipients, '0', { get: getter });
    expect(() => validateEmailMessage({ ...valid, to: recipients })).toThrow('email.invalid_message');
    expect(getter).not.toHaveBeenCalled();
  });
});
