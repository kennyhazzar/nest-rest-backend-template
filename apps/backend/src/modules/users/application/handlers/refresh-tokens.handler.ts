import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { ForbiddenException, Logger, UnauthorizedException } from '@nestjs/common';
import { RefreshTokensFailureReason } from '@libs/contracts/auth';
import { AuthGatewayPort } from '../../domain/services/auth-gateway.port';
import type { AuthTokenPair } from '../auth.contracts';
import { RefreshTokensCommand } from '../commands/refresh-tokens.command';

@CommandHandler(RefreshTokensCommand)
export class RefreshTokensHandler implements ICommandHandler<RefreshTokensCommand> {
  private readonly logger = new Logger(RefreshTokensHandler.name);

  constructor(private readonly authGateway: AuthGatewayPort) {}

  async execute(command: RefreshTokensCommand): Promise<AuthTokenPair> {
    const result = await this.authGateway.refreshTokens(
      {
        refreshToken: command.refreshToken,
        ...command.metadata,
      },
      command.context,
    );

    if (!result.success) {
      this.logger.warn(`Refresh token rotation rejected: reason=${result.failureReason}`);
      switch (result.failureReason) {
        case RefreshTokensFailureReason.TOKEN_REVOKED:
          throw new ForbiddenException('user.auth.tokenRevoked');
        case RefreshTokensFailureReason.TOKEN_NOT_FOUND:
          throw new UnauthorizedException('user.auth.tokenNotFound');
        case RefreshTokensFailureReason.TOKEN_EXPIRED:
          throw new UnauthorizedException('user.auth.tokenExpired');
        case RefreshTokensFailureReason.USER_NOT_FOUND:
          throw new UnauthorizedException('user.notFound');
        case RefreshTokensFailureReason.NOT_VERIFIED:
          throw new UnauthorizedException('user.auth.verified');
        case RefreshTokensFailureReason.BLOCKED:
          throw new UnauthorizedException('user.auth.blocked');
        case RefreshTokensFailureReason.INVALID_JWT_PAYLOAD:
        default:
          throw new UnauthorizedException('user.auth.invalidJwtPayload');
      }
    }

    this.logger.log('Refresh token rotation succeeded');

    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
    };
  }
}
