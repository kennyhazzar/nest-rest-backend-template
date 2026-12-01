import { Command } from '@nestjs/cqrs';

export class UserLogoutCommand extends Command<{ success: boolean; message: string }> {
  constructor(public readonly refreshToken: string) {
    super();
  }
}
