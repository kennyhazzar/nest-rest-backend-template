import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { digestAuthToken } from '@libs/auth/auth-token';
import { RefreshTokensFailureReason, RefreshTokensResponse } from '@libs/contracts/auth';
import { activeAccount, activeSession, credentialsFor } from '../auth-policy';
import { AuthStateRepository } from '../ports/auth-state.repository';
import { AuthTokenIssuer } from '../ports/auth-token-issuer.port';
import { RefreshTokensCommand } from '../commands/refresh-tokens.command';

const denied = (failureReason: RefreshTokensFailureReason): RefreshTokensResponse => ({
  success: false,
  accessToken: '',
  refreshToken: '',
  csrfToken: '',
  failureReason,
});

@CommandHandler(RefreshTokensCommand)
export class RefreshTokensHandler implements ICommandHandler<RefreshTokensCommand> {
  constructor(
    private readonly state: AuthStateRepository,
    private readonly issuer: AuthTokenIssuer,
  ) {}

  async execute(command: RefreshTokensCommand): Promise<RefreshTokensResponse> {
    const claims = this.issuer.validateRefreshToken(command.refreshToken);
    if (!claims) return denied(RefreshTokensFailureReason.INVALID_JWT_PAYLOAD);
    return this.state.withUserTransaction(claims.sub, async (transaction) => {
      const user = transaction.user;
      if (!user) return denied(RefreshTokensFailureReason.USER_NOT_FOUND);
      const session = await transaction.findSessionForUpdate(claims.sid);
      const previous = await transaction.findRefreshForUpdate(digestAuthToken(command.refreshToken));
      if (!session || !previous || previous.sessionId !== claims.sid || previous.userId !== claims.sub) {
        return denied(RefreshTokensFailureReason.TOKEN_NOT_FOUND);
      }
      const now = new Date();
      if (previous.consumedAt || previous.isRevoked) {
        // Known, signed and persisted bearer only. Return denial so family revocation commits.
        await transaction.revokeSession(session.id, now);
        return denied(RefreshTokensFailureReason.TOKEN_REVOKED);
      }
      if (previous.expiresAt.getTime() <= now.getTime() || session.expiresAt.getTime() <= now.getTime()) {
        return denied(RefreshTokensFailureReason.TOKEN_EXPIRED);
      }
      if (!user.verified) return denied(RefreshTokensFailureReason.NOT_VERIFIED);
      if (user.blocked) return denied(RefreshTokensFailureReason.BLOCKED);
      if (!activeAccount(user) || !activeSession(session, user, claims, now)) {
        return denied(RefreshTokensFailureReason.TOKEN_REVOKED);
      }
      const tokens = this.issuer.issueTokens(credentialsFor(user, session.id), session.expiresAt, now);
      await transaction.consumeRefresh(previous.id, now);
      await transaction.createRefresh({
        userId: user.id,
        sessionId: session.id,
        tokenDigest: digestAuthToken(tokens.refreshToken),
        expiresAt: tokens.refreshExpiresAt,
        consumedAt: null,
        isRevoked: false,
        fingerprint: command.requestIp || 'unknown',
        userAgent: command.userAgent || 'unknown',
      });
      return {
        success: true,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        csrfToken: '',
        failureReason: '',
      };
    });
  }
}
