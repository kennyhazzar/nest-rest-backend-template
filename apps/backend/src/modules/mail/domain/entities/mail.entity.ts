import { MailStatus } from '../enums';

/** Read projection; the sealed delivery context is never exposed. */
export interface Mail {
  id: string;
  to: string;
  subject: string;
  template: string;
  status: MailStatus;
  attempts: number;
  createdAt: Date;
  sentAt?: Date;
  errorMessage?: string;
}
