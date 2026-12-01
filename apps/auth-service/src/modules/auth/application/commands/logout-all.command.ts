import { Command } from '@nestjs/cqrs';
import { LogoutAllResponse } from '@libs/contracts/auth';

export class LogoutAllCommand extends Command<LogoutAllResponse> {
  constructor(
    public readonly accessToken: string,
    public readonly userId: string,
  ) {
    super();
  }
}
