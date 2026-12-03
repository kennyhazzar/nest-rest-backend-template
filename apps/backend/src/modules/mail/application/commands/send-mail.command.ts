import { Command } from '@nestjs/cqrs';
import { randomUUID } from 'node:crypto';
import { DirectMail } from '../ports/mail-submission';

export class SendMailCommand extends Command<string> {
  readonly payload: DirectMail;
  constructor(input: Omit<DirectMail, 'operationId'> & { operationId?: string }) {
    super();
    this.payload = { ...input, operationId: input.operationId ?? randomUUID() };
  }
}
