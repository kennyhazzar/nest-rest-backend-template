import { UnauthorizedException } from '@nestjs/common';
import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { AuthGatewayPort } from '../../domain/services/auth-gateway.port';
import { LogoutAllCommand } from '../commands/logout-all.command';

@CommandHandler(LogoutAllCommand)
export class LogoutAllHandler implements ICommandHandler<LogoutAllCommand> {
  constructor(private readonly authGateway: AuthGatewayPort) {}

  async execute(command: LogoutAllCommand): Promise<{ success: boolean }> {
    const result = await this.authGateway.logoutAll(
      { userId: command.userId, accessToken: command.accessToken },
      command.context,
    );
    if (!result.success) throw new UnauthorizedException('user.auth.tokenStale');
    return { success: true };
  }
}
