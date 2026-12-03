import { MailTemplateType } from '../../domain/enums/mail-template-type.enum';

/** Catalog version 1. Content is rendered from the packaged HBS templates when no override exists. */
export const mailTemplateDefaults = [
  { name: MailTemplateType.WELCOME, subject: 'Welcome to {{appName}}!' },
  { name: MailTemplateType.PASSWORD_RESET, subject: 'Reset your password - {{appName}}' },
  { name: MailTemplateType.CONTACT_FORM, subject: 'New contact form submission - {{appName}}' },
  { name: MailTemplateType.MAGIC_LINK_LOGIN, subject: 'Your magic login link - {{appName}}' },
  { name: MailTemplateType.OAUTH_FIRST_LOGIN, subject: 'Welcome to {{appName}}!' },
  { name: MailTemplateType.OAUTH_ACCOUNT_LINKED, subject: 'OAuth account linked - {{appName}}' },
  { name: MailTemplateType.NOTIFICATION, subject: '{{title}}' },
].map((entry) => ({ ...entry, introducedIn: 1 }));
