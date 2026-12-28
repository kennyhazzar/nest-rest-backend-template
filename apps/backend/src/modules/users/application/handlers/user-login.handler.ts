import { ForbiddenException, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { CommandHandler, EventBus, ICommandHandler } from '@nestjs/cqrs';
import { LoginFailureReason } from '@libs/contracts/auth';
import { UserRepository } from '../../domain/repositories';
import { AuthGatewayPort } from '../../domain/services/auth-gateway.port';
import type { LoginResult } from '../auth.contracts';
import { UserLoginCommand } from '../commands';
import { UserLoginFailedEvent, UserLoginSucceededEvent } from '../events/auth.events';

/**
 * Handles {@link UserLoginCommand}.
 *
 * Thin orchestrator: delegates credential verification, lockout bookkeeping and token
 * issuance to auth-service via {@link AuthGatewayPort} (the CPU-heavy Argon2 work happens
 * there, isolated from this process). This handler's job is to translate the structured
 * result back into domain events / normalized exceptions and to attach the local user profile.
 * HTTP credential transport and cookie emission belong to the controller/HTTP adapter.
 */
@CommandHandler(UserLoginCommand)
export class LoginUserHandler implements ICommandHandler<UserLoginCommand> {
  private readonly logger = new Logger(LoginUserHandler.name);

  constructor(
    private readonly userRepository: UserRepository,
    private readonly eventBus: EventBus,
    private readonly authGateway: AuthGatewayPort,
  ) {}

  async execute(command: UserLoginCommand): Promise<LoginResult> {
    const { email, password, captchaProof } = command.payload;

    const result = await this.authGateway.login(
      {
        email,
        password,
        captchaProof: captchaProof ?? '',
        ...command.metadata,
      },
      command.context,
    );

    if (!result.success) {
      this.eventBus.publish(new UserLoginFailedEvent(email));

      switch (result.failureReason) {
        case LoginFailureReason.NOT_VERIFIED:
          this.logger.warn(`User login failed: email=${email} reason=user_not_verified`);
          throw new UnauthorizedException('user.auth.verified');
        case LoginFailureReason.BLOCKED:
          this.logger.warn(`User login failed: email=${email} reason=user_blocked`);
          throw new UnauthorizedException('user.auth.blocked');
        case LoginFailureReason.ACCOUNT_LOCKED:
          this.logger.warn(
            `User login rejected: email=${email} reason=account_locked lockedUntil=${result.lockedUntil}`,
          );
          throw new ForbiddenException({ message: 'user.auth.accountLocked', lockedUntil: result.lockedUntil });
        case LoginFailureReason.CAPTCHA_REQUIRED:
        case LoginFailureReason.INVALID_CREDENTIALS:
          this.logger.warn(`User login failed: email=${email} reason=invalid_credentials`);
          throw new UnauthorizedException({
            message: 'user.auth.invalidCredentials',
            requiresCaptcha: result.requiresCaptcha,
          });
        case LoginFailureReason.USER_NOT_FOUND:
        default:
          this.logger.warn(`User login failed: email=${email} reason=user_not_found`);
          throw new UnauthorizedException('user.auth.invalidCredentials');
      }
    }

    this.eventBus.publish(new UserLoginSucceededEvent(result.userId, result.email));
    this.logger.log(`User login succeeded: userId=${result.userId} email=${result.email}`);

    // Issuance has committed. A subsequent read failure cannot safely re-run the login.
    const user = await this.userRepository.findById(result.userId).catch(() => null);
    if (!user) throw new ServiceUnavailableException('user.auth.dependencyUnavailable');

    return {
      tokens: { accessToken: result.accessToken, refreshToken: result.refreshToken },
      user,
    };
  }
}
