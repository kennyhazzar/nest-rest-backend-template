import type { AuthCallContext } from '../../domain/services/auth-gateway.port';
import { Command } from '@nestjs/cqrs';

export class LogoutAllCommand extends Command<{ success: boolean }> {
  constructor(
    public readonly userId: string,
    public readonly accessToken: string,
    public readonly context: AuthCallContext,
  ) {
    super();
  }
}
