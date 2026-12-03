import type { AuthMailPort } from './auth-mail.port';
import { AuthUser } from '../../domain/entities/auth-user.entity';

export interface AuthSessionState {
  id: string;
  userId: string;
  tokenVersion: number;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

export interface AuthRefreshState {
  id: string;
  sessionId: string;
  userId: string;
  tokenDigest: string;
  expiresAt: Date;
  isRevoked: boolean;
  consumedAt: Date | null;
}

export interface AuthRecoveryState {
  id: string;
  userId: string;
  tokenDigest: string;
  tokenVersion: number;
  expiresAt: Date;
  isUsed: boolean;
  revokedAt: Date | null;
}

export type AuthUserMutation = Partial<
  Pick<AuthUser, 'password' | 'tokenVersion' | 'failedLoginAttempts' | 'failedLoginWindowStartedAt' | 'lockedUntil'>
>;

/** Every operation uses the same transaction, after its user row has been locked. */
export interface AuthStateTransaction extends AuthMailPort {
  readonly user: AuthUser | null;
  findSessionForUpdate(sessionId: string): Promise<AuthSessionState | null>;
  lockAllSessions(): Promise<void>;
  findRefreshForUpdate(tokenDigest: string): Promise<AuthRefreshState | null>;
  findRecoveryForUpdate(tokenDigest: string): Promise<AuthRecoveryState | null>;
  updateUser(mutation: AuthUserMutation): Promise<void>;
  createSession(session: AuthSessionState): Promise<void>;
  createRefresh(refresh: Omit<AuthRefreshState, 'id'> & { fingerprint: string; userAgent: string }): Promise<void>;
  consumeRefresh(id: string, now: Date): Promise<void>;
  revokeSession(sessionId: string, now: Date): Promise<void>;
  revokeAllSessions(now: Date): Promise<void>;
  consumeLoginProof(tokenDigest: string, subjectHash: string, now: Date): Promise<boolean>;
  createRecovery(recovery: Omit<AuthRecoveryState, 'id'>): Promise<string>;
  consumeRecovery(id: string): Promise<void>;
  revokeRecovery(now: Date): Promise<void>;
}

/** A narrow unit of work for authentication transitions; no transport or SQL types. */
export abstract class AuthStateRepository {
  abstract findUserByEmail(exactEmail: string): Promise<AuthUser | null>;
  abstract findUserById(userId: string): Promise<AuthUser | null>;
  abstract findRecovery(tokenDigest: string): Promise<AuthRecoveryState | null>;
  abstract withUserTransaction<T>(
    userId: string,
    operation: (transaction: AuthStateTransaction) => Promise<T>,
  ): Promise<T>;
}
