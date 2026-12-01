import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';
import { isAuthTokenClaims } from '@libs/auth/auth-token';
import { JwtPayloadApp, ValidateJWT } from '@libs/auth/jwt-payload.interface';
import { AuthTokenIssuer, IssuedAuthTokens } from '../../application/ports/auth-token-issuer.port';

@Injectable()
export class TokenIssuerService extends AuthTokenIssuer {
  private readonly config: ReturnType<typeof resolveAuthConfiguration>;

  constructor(
    configService: ConfigService,
    private readonly jwtService: JwtService,
  ) {
    super();
    this.config = resolveAuthConfiguration((key) => configService.get<unknown>(key));
  }

  sessionDeadline(now: Date): Date {
    return new Date((Math.floor(now.getTime() / 1000) + this.config.refresh.durationSeconds) * 1000);
  }

  issueTokens(credentials: ValidateJWT, absoluteDeadline: Date, now: Date): IssuedAuthTokens {
    const issuedAt = Math.floor(now.getTime() / 1000);
    const deadline = Math.floor(absoluteDeadline.getTime() / 1000);
    const refreshExpiry = Math.min(issuedAt + this.config.refresh.durationSeconds, deadline);
    const accessExpiry = Math.min(issuedAt + this.config.access.durationSeconds, deadline);
    if (accessExpiry <= issuedAt || refreshExpiry <= issuedAt) throw new Error('AUTH_SESSION_EXPIRED');
    const claims = {
      sub: String(credentials.userId),
      rid: String(credentials.roleId),
      rty: credentials.roleType,
      lng: credentials.language,
      tv: credentials.tokenVersion,
      sid: credentials.sessionId,
      iat: issuedAt,
    };
    const access = { ...claims, typ: 'access' as const, exp: accessExpiry };
    const refresh = { ...claims, typ: 'refresh' as const, jti: randomUUID(), exp: refreshExpiry };
    if (!isAuthTokenClaims(access, 'access') || !isAuthTokenClaims(refresh, 'refresh')) {
      throw new Error('AUTH_INVALID_ISSUANCE_CLAIMS');
    }
    return {
      accessToken: this.jwtService.sign(access, {
        secret: this.config.access.secret,
        algorithm: this.config.access.jwtAlgorithm,
      }),
      refreshToken: this.jwtService.sign(refresh, {
        secret: this.config.refresh.secret,
        algorithm: this.config.refresh.jwtAlgorithm,
      }),
      refreshExpiresAt: new Date(refreshExpiry * 1000),
    };
  }

  generateRecoveryToken(): string {
    return randomBytes(32).toString('hex');
  }

  validateRefreshToken(token: string): JwtPayloadApp | null {
    return this.validateToken(token, 'refresh');
  }

  validateAccessToken(token: string): JwtPayloadApp | null {
    return this.validateToken(token, 'access');
  }

  private validateToken(token: string, purpose: 'access' | 'refresh'): JwtPayloadApp | null {
    const config = this.config[purpose];
    try {
      const payload: unknown = this.jwtService.verify(token, {
        secret: config.secret,
        algorithms: [config.jwtAlgorithm],
      });
      return isAuthTokenClaims(payload, purpose) ? payload : null;
    } catch {
      return null;
    }
  }
}
