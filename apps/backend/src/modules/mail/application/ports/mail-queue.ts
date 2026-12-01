import type { Mail } from '../../domain/entities/mail.entity';

/** Existing queue payload and persistence stay owned by the mail module. */
export abstract class MailQueue {
  abstract addToQueue(mail: Mail): Promise<void>;
}
