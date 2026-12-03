import type { Mail } from '../entities/mail.entity';
import type { MailStatus } from '../enums/mail-status.enum';
export abstract class MailRepository {
  abstract findById(id: string): Promise<Mail | null>;
  abstract findByStatus(state: MailStatus): Promise<Mail[]>;
}
