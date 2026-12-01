import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { PasswordService } from '@libs/auth/password.service';
import { digestAuthToken } from '@libs/auth/auth-token';
import { ResetPasswordFailureReason, ResetPasswordResponse } from '@libs/contracts/auth';
import { activeAccount, sameCredentialSnapshot } from '../auth-policy';
import { AuthStateRepository } from '../ports/auth-state.repository';
import { ResetPasswordCommand } from '../commands/reset-password.command';

const denied = (failureReason = ResetPasswordFailureReason.TOKEN_INVALID_OR_EXPIRED): ResetPasswordResponse => ({
  success: false,
  userId: '',
  failureReason,
});

@CommandHandler(ResetPasswordCommand)
export class ResetPasswordHandler implements ICommandHandler<ResetPasswordCommand> {
  constructor(
    private readonly state: AuthStateRepository,
    private readonly passwords: PasswordService,
  ) {}

  async execute(command: ResetPasswordCommand): Promise<ResetPasswordResponse> {
    if (command.newPassword.length < 12 || command.newPassword.length > 128) {
      return denied(ResetPasswordFailureReason.WEAK_PASSWORD);
    }
    const digest = digestAuthToken(command.token);
    const candidate = await this.state.findRecovery(digest);
    if (!candidate || candidate.isUsed || candidate.revokedAt || candidate.expiresAt.getTime() <= Date.now())
      return denied();
    const snapshot = await this.state.findUserById(candidate.userId);
    if (!activeAccount(snapshot) || snapshot.tokenVersion !== candidate.tokenVersion) return denied();
    const passwordHash = await this.passwords.hashPassword(command.newPassword);
    return this.state.withUserTransaction(candidate.userId, async (transaction) => {
      const current = transaction.user;
      if (!activeAccount(current) || !sameCredentialSnapshot(current, snapshot)) return denied();
      await transaction.lockAllSessions();
      const record = await transaction.findRecoveryForUpdate(digest);
      if (
        !record ||
        record.isUsed ||
        record.revokedAt ||
        record.expiresAt.getTime() <= Date.now() ||
        record.tokenVersion !== current.tokenVersion
      )
        return denied();
      const now = new Date();
      await transaction.updateUser({ password: passwordHash, tokenVersion: current.tokenVersion + 1 });
      await transaction.consumeRecovery(record.id);
      await transaction.revokeAllSessions(now);
      await transaction.revokeRecovery(now);
      return { success: true, userId: current.id, failureReason: '' };
    });
  }
}
