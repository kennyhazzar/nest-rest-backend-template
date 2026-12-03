import type { MailTemplateType } from '../../domain/enums/mail-template-type.enum';

export interface DirectMail {
  operationId: string;
  to: string;
  subject: string;
  template: MailTemplateType;
  context: Record<string, unknown>;
}

export abstract class MailSubmission {
  abstract submit(input: DirectMail): Promise<string>;
}
