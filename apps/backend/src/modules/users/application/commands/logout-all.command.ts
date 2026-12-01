import { Command } from '@nestjs/cqrs';

export class LogoutAllCommand extends Command<{ success: boolean }> {
  constructor(
    public readonly userId: string,
    public readonly accessToken: string,
  ) {
    super();
  }
}
