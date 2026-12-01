import { JwtPayloadApp, ValidateJWT } from '@libs/auth/jwt-payload.interface';
import { AuthUser } from '../domain/entities/auth-user.entity';
import { AuthSessionState } from './ports/auth-state.repository';

export const CAPTCHA_ATTEMPT_THRESHOLD = 3;
export const LOCK_ATTEMPT_THRESHOLD = 5;
export const LOCK_DURATION_MS = 30 * 60 * 1000;
export const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;

export function activeAccount(user: AuthUser | null): user is AuthUser {
  return !!user && user.verified && !user.blocked;
}

export function sameCredentialSnapshot(current: AuthUser, snapshot: AuthUser): boolean {
  return (
    current.password === snapshot.password &&
    current.tokenVersion === snapshot.tokenVersion &&
    current.roleId === snapshot.roleId &&
    current.roleType === snapshot.roleType
  );
}

export function currentFailureCount(user: AuthUser, now: Date): number {
  const start = user.failedLoginWindowStartedAt;
  return start && now.getTime() - start.getTime() <= FAILED_LOGIN_WINDOW_MS ? user.failedLoginAttempts : 0;
}

export function claimsMatchUser(claims: JwtPayloadApp, user: AuthUser): boolean {
  return (
    claims.sub === user.id &&
    claims.tv === user.tokenVersion &&
    claims.rid === user.roleId &&
    claims.rty === user.roleType
  );
}

export function activeSession(
  session: AuthSessionState | null,
  user: AuthUser,
  claims: JwtPayloadApp,
  now: Date,
): session is AuthSessionState {
  return (
    !!session &&
    session.id === claims.sid &&
    session.userId === user.id &&
    !session.revokedAt &&
    session.expiresAt.getTime() > now.getTime() &&
    claims.exp * 1000 > now.getTime() &&
    session.tokenVersion === user.tokenVersion &&
    claimsMatchUser(claims, user)
  );
}

export function credentialsFor(user: AuthUser, sessionId: string): ValidateJWT {
  return {
    userId: user.id,
    roleId: user.roleId,
    roleType: user.roleType,
    language: user.language,
    tokenVersion: user.tokenVersion,
    sessionId,
  };
}
