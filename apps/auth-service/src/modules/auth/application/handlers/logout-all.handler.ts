import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { LogoutAllResponse } from '@libs/contracts/auth';
import { activeAccount, activeSession } from '../auth-policy';
import { AuthStateRepository } from '../ports/auth-state.repository';
import { AuthTokenIssuer } from '../ports/auth-token-issuer.port';
import { LogoutAllCommand } from '../commands/logout-all.command';

@CommandHandler(LogoutAllCommand)
export class LogoutAllHandler implements ICommandHandler<LogoutAllCommand> {
  constructor(
    private readonly state: AuthStateRepository,
    private readonly issuer: AuthTokenIssuer,
  ) {}

  async execute(command: LogoutAllCommand): Promise<LogoutAllResponse> {
    const claims = this.issuer.validateAccessToken(command.accessToken);
    if (!claims || claims.sub !== command.userId) return { success: false };
    return this.state.withUserTransaction(command.userId, async (transaction) => {
      const user = transaction.user;
      if (!activeAccount(user)) return { success: false };
      const now = new Date();
      const session = await transaction.findSessionForUpdate(claims.sid);
      if (!activeSession(session, user, claims, now)) return { success: false };
      await transaction.lockAllSessions();
      await transaction.updateUser({ tokenVersion: user.tokenVersion + 1 });
      await transaction.revokeAllSessions(now);
      return { success: true };
    });
  }
}
