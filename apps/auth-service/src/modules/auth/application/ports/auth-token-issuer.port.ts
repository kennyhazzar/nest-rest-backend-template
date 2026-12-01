import { JwtPayloadApp, ValidateJWT } from '@libs/auth/jwt-payload.interface';

export interface IssuedAuthTokens {
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
}

export abstract class AuthTokenIssuer {
  abstract sessionDeadline(now: Date): Date;
  abstract issueTokens(credentials: ValidateJWT, absoluteDeadline: Date, now: Date): IssuedAuthTokens;
  abstract validateRefreshToken(token: string): JwtPayloadApp | null;
  abstract validateAccessToken(token: string): JwtPayloadApp | null;
  abstract generateRecoveryToken(): string;
}
