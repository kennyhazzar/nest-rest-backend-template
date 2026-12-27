export interface EmailTemplateVariables {
  welcome: { userName: string; appName: string; loginUrl: string; year: number };
  'reset-password': { resetUrl: string; expiryMinutes: number };
  'magic-link-login': { loginUrl: string; expiryMinutes: number };
  notification: { title: string; content?: string; message?: string; lockedUntil?: string };
}

export type EmailTemplateRequest<Identifier extends string = string> = {
  readonly identifier: Identifier;
  readonly variables: Identifier extends keyof EmailTemplateVariables
    ? EmailTemplateVariables[Identifier]
    : Readonly<Record<string, unknown>>;
};

export interface RenderedEmailTemplate {
  readonly html: string;
  /** Existing callers supply their own subject; this is the unchanged DB fallback. */
  readonly subject: string;
}

export type EmailTemplateFailureCode =
  | 'invalid_identifier'
  | 'template_not_found'
  | 'template_inactive'
  | 'template_file_not_found'
  | 'invalid_variables'
  | 'unsafe_template'
  | 'render_failed'
  | 'unsupported_template_format';

export class EmailTemplateError extends Error {
  constructor(public readonly code: EmailTemplateFailureCode) {
    super(`email.template.${code}`);
    this.name = 'EmailTemplateError';
  }
}

export abstract class EmailTemplateRenderer {
  abstract render<Identifier extends string>(request: EmailTemplateRequest<Identifier>): Promise<RenderedEmailTemplate>;
}
