import { Logger } from '@nestjs/common';
import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { digestAuthToken } from '@libs/auth/auth-token';
import { ForgotPasswordResponse } from '@libs/contracts/auth';
import { activeAccount } from '../auth-policy';
import { AuthStateRepository } from '../ports/auth-state.repository';
import { AuthTokenIssuer } from '../ports/auth-token-issuer.port';
import { ForgotPasswordCommand } from '../commands/forgot-password.command';

class RecoveryIntentFailure extends Error {}

@CommandHandler(ForgotPasswordCommand)
export class ForgotPasswordHandler implements ICommandHandler<ForgotPasswordCommand> {
  private readonly logger = new Logger(ForgotPasswordHandler.name);
  constructor(
    private readonly state: AuthStateRepository,
    private readonly issuer: AuthTokenIssuer,
  ) {}

  async execute(command: ForgotPasswordCommand): Promise<ForgotPasswordResponse> {
    const snapshot = await this.state.findUserByEmail(command.email);
    if (!activeAccount(snapshot)) return { success: true, userId: '' };
    const token = this.issuer.generateRecoveryToken();
    try {
      return await this.state.withUserTransaction(snapshot.id, async (tx) => {
        const user = tx.user;
        if (!activeAccount(user) || user.email !== snapshot.email) return { success: true, userId: '' };
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const recoveryId = await tx.createRecovery({
          userId: user.id,
          tokenDigest: digestAuthToken(token),
          tokenVersion: user.tokenVersion,
          expiresAt,
          isUsed: false,
          revokedAt: null,
        });
        try {
          await tx.recordMailIntent({
            purpose: 'recovery_user',
            userId: user.id,
            to: user.email,
            expectedEpoch: user.tokenVersion,
            recoveryId,
            expiresAt,
            token,
          });
        } catch {
          throw new RecoveryIntentFailure();
        }
        return { success: true, userId: user.id };
      });
    } catch (error) {
      if (!(error instanceof RecoveryIntentFailure)) throw error;
      this.logger.error('AUTH_RECOVERY_INTENT_FAILED');
      return { success: true, userId: '' };
    }
  }
}
