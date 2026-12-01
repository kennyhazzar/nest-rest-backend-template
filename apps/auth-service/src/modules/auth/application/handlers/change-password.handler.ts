import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { PasswordService } from '@libs/auth/password.service';
import { ChangePasswordFailureReason, ChangePasswordResponse } from '@libs/contracts/auth';
import { activeAccount, activeSession, claimsMatchUser, sameCredentialSnapshot } from '../auth-policy';
import { AuthStateRepository } from '../ports/auth-state.repository';
import { AuthTokenIssuer } from '../ports/auth-token-issuer.port';
import { ChangePasswordCommand } from '../commands/change-password.command';

const denied = (failureReason: ChangePasswordFailureReason): ChangePasswordResponse => ({
  success: false,
  failureReason,
});

@CommandHandler(ChangePasswordCommand)
export class ChangePasswordHandler implements ICommandHandler<ChangePasswordCommand> {
  constructor(
    private readonly state: AuthStateRepository,
    private readonly passwords: PasswordService,
    private readonly issuer: AuthTokenIssuer,
  ) {}

  async execute(command: ChangePasswordCommand): Promise<ChangePasswordResponse> {
    if (command.newPassword.length < 12 || command.newPassword.length > 128)
      return denied(ChangePasswordFailureReason.WEAK_PASSWORD);
    const claims = this.issuer.validateAccessToken(command.accessToken);
    if (!claims || claims.sub !== command.userId) return denied(ChangePasswordFailureReason.INVALID_SESSION);
    const snapshot = await this.state.findUserById(command.userId);
    if (!activeAccount(snapshot) || !claimsMatchUser(claims, snapshot))
      return denied(ChangePasswordFailureReason.INVALID_SESSION);
    if (!snapshot.password) return denied(ChangePasswordFailureReason.PASSWORD_NOT_CONFIGURED);
    if (!(await this.passwords.verifyPassword(snapshot.password, command.currentPassword))) {
      return denied(ChangePasswordFailureReason.CURRENT_PASSWORD_INVALID);
    }
    const passwordHash = await this.passwords.hashPassword(command.newPassword);
    return this.state.withUserTransaction(command.userId, async (transaction) => {
      const current = transaction.user;
      if (!activeAccount(current) || !sameCredentialSnapshot(current, snapshot))
        return denied(ChangePasswordFailureReason.INVALID_SESSION);
      const now = new Date();
      const session = await transaction.findSessionForUpdate(claims.sid);
      if (!activeSession(session, current, claims, now)) return denied(ChangePasswordFailureReason.INVALID_SESSION);
      await transaction.lockAllSessions();
      await transaction.updateUser({ password: passwordHash, tokenVersion: current.tokenVersion + 1 });
      await transaction.revokeAllSessions(now);
      await transaction.revokeRecovery(now);
      return { success: true, failureReason: '' };
    });
  }
}
