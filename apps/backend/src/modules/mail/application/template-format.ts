import { EmailTemplateError } from './ports/email-template-renderer';

// Reserve tag markers even in fragments and comments. Escaped text is not markup.
const unsupportedTag = /<[\t\n\f\r ]*(?:\/[\t\n\f\r ]*)?(?:mjml(?=[\t\n\f\r />]|$)|mj-)/i;

export function assertHtmlTemplate(value: string): void {
  if (unsupportedTag.test(value)) throw new EmailTemplateError('unsupported_template_format');
}
