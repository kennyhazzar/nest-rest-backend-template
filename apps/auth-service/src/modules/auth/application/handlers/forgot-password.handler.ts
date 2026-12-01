import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { digestAuthToken } from '@libs/auth/auth-token';
import { ForgotPasswordResponse } from '@libs/contracts/auth';
import { activeAccount } from '../auth-policy';
import { AuthStateRepository } from '../ports/auth-state.repository';
import { AuthTokenIssuer } from '../ports/auth-token-issuer.port';
import { AuthMailPort } from '../ports/auth-mail.port';
import { ForgotPasswordCommand } from '../commands/forgot-password.command';

@CommandHandler(ForgotPasswordCommand)
export class ForgotPasswordHandler implements ICommandHandler<ForgotPasswordCommand> {
  private readonly logger = new Logger(ForgotPasswordHandler.name);

  constructor(
    private readonly state: AuthStateRepository,
    private readonly issuer: AuthTokenIssuer,
    private readonly mail: AuthMailPort,
    private readonly config: ConfigService,
  ) {}

  async execute(command: ForgotPasswordCommand): Promise<ForgotPasswordResponse> {
    const snapshot = await this.state.findUserByEmail(command.email);
    if (!activeAccount(snapshot)) return { success: true, userId: '' };
    const token = this.issuer.generateRecoveryToken();
    const persisted = await this.state.withUserTransaction(snapshot.id, async (transaction) => {
      const user = transaction.user;
      if (!activeAccount(user) || user.email !== snapshot.email) return false;
      await transaction.createRecovery({
        userId: user.id,
        tokenDigest: digestAuthToken(token),
        tokenVersion: user.tokenVersion,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        isUsed: false,
        revokedAt: null,
      });
      return true;
    });
    if (!persisted) return { success: true, userId: '' };
    try {
      const origin = this.config.getOrThrow<string>('host.origin');
      await this.mail.queueMail({
        to: snapshot.email,
        subject: 'Сброс пароля',
        template: 'reset-password',
        context: { resetUrl: origin + '/reset-password?token=' + token, expiryMinutes: 60 },
      });
    } catch {
      // Persistence has committed. Public response stays uniform; durable recovery is M3.
      this.logger.error('AUTH_RECOVERY_ENQUEUE_FAILED');
    }
    return { success: true, userId: snapshot.id };
  }
}
