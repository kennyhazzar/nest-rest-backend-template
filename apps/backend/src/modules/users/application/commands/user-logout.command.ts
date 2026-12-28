import type { AuthCallContext } from '../../domain/services/auth-gateway.port';
import { Command } from '@nestjs/cqrs';

export class UserLogoutCommand extends Command<{ success: boolean; message: string }> {
  constructor(
    public readonly refreshToken: string,
    public readonly context: AuthCallContext,
  ) {
    super();
  }
}
