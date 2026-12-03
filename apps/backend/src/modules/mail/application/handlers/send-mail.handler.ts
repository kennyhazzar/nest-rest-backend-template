import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { SendMailCommand } from '../commands/send-mail.command';
import { MailSubmission } from '../ports/mail-submission';

@CommandHandler(SendMailCommand)
export class SendMailHandler implements ICommandHandler<SendMailCommand> {
  constructor(private readonly writer: MailSubmission) {}
  execute(command: SendMailCommand): Promise<string> {
    return this.writer.submit(command.payload);
  }
}
