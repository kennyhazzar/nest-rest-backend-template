import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { digestAuthToken } from '@libs/auth/auth-token';
import { LogoutResponse } from '@libs/contracts/auth';
import { AuthStateRepository } from '../ports/auth-state.repository';
import { AuthTokenIssuer } from '../ports/auth-token-issuer.port';
import { LogoutCommand } from '../commands/logout.command';

@CommandHandler(LogoutCommand)
export class LogoutHandler implements ICommandHandler<LogoutCommand> {
  constructor(
    private readonly state: AuthStateRepository,
    private readonly issuer: AuthTokenIssuer,
  ) {}

  async execute(command: LogoutCommand): Promise<LogoutResponse> {
    const claims = this.issuer.validateRefreshToken(command.refreshToken);
    if (!claims) return { success: false };
    return this.state.withUserTransaction(claims.sub, async (transaction) => {
      const session = await transaction.findSessionForUpdate(claims.sid);
      const token = await transaction.findRefreshForUpdate(digestAuthToken(command.refreshToken));
      if (!session || !token || token.sessionId !== claims.sid || token.userId !== claims.sub)
        return { success: false };
      await transaction.revokeSession(session.id, new Date());
      return { success: true };
    });
  }
}
