import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { RoleType } from '@libs/contracts/users/role-type.enum';
import { PasswordHashType } from '@libs/auth/password-hash-type.enum';
import { PasswordService } from '@libs/auth/password.service';
import { JwtPayloadApp } from '@libs/auth/jwt-payload.interface';
import { AuthUser } from '../../apps/auth-service/src/modules/auth/domain/entities/auth-user.entity';
import {
  AuthRecoveryState,
  AuthSessionState,
  AuthStateRepository,
  AuthStateTransaction,
} from '../../apps/auth-service/src/modules/auth/application/ports/auth-state.repository';
import { AuthTokenIssuer } from '../../apps/auth-service/src/modules/auth/application/ports/auth-token-issuer.port';
import { AuthMailPort } from '../../apps/auth-service/src/modules/auth/application/ports/auth-mail.port';

export function authTestConfiguration(): ConfigService {
  return new ConfigService({
    host: { environment: 'test', origin: 'http://localhost:3000' },
    jwt: {
      access: { token: randomBytes(32).toString('hex'), jwtAlgorithm: 'HS256', expires: '15m' },
      refresh: { token: randomBytes(32).toString('hex'), jwtAlgorithm: 'HS256', expires: '7d' },
    },
    grpc: { authService: { sharedSecret: randomBytes(32).toString('hex') } },
    captcha: { hashPepper: randomBytes(32).toString('hex') },
  });
}

export function authUser(): AuthUser {
  return Object.assign(new AuthUser(), {
    id: randomUUID(),
    roleId: randomUUID(),
    roleType: RoleType.USER,
    email: randomUUID() + '@example.test',
    password: 'unit-credential-snapshot',
    verified: true,
    blocked: false,
    tokenVersion: 1,
    language: 'ru',
    failedLoginAttempts: 0,
    failedLoginWindowStartedAt: null,
    lockedUntil: null,
  });
}

export function authClaims(user: AuthUser, sessionId = randomUUID()): JwtPayloadApp {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: user.id,
    rid: user.roleId,
    rty: user.roleType,
    lng: user.language,
    sid: sessionId,
    tv: user.tokenVersion,
    typ: 'refresh',
    iat: now,
    exp: now + 600,
    jti: randomUUID(),
  };
}

export class FakeAuthState extends AuthStateRepository {
  snapshot: AuthUser | null = authUser();
  current: AuthUser | null = { ...this.snapshot! };
  transactions = 0;
  recovery: AuthRecoveryState | null = null;
  findUserByEmail = jest.fn<Promise<AuthUser | null>, [string]>(async () => this.snapshot);
  findUserById = jest.fn<Promise<AuthUser | null>, [string]>(async () => this.snapshot);
  findRecovery = jest.fn<Promise<AuthRecoveryState | null>, [string]>(async () => this.recovery);
  transaction = {
    user: this.current,
    findSessionForUpdate: jest.fn<ReturnType<AuthStateTransaction['findSessionForUpdate']>, [string]>(),
    lockAllSessions: jest.fn(async () => {}),
    findRefreshForUpdate: jest.fn<ReturnType<AuthStateTransaction['findRefreshForUpdate']>, [string]>(),
    findRecoveryForUpdate: jest.fn<Promise<AuthRecoveryState | null>, [string]>(async () => this.recovery),
    updateUser: jest.fn(async (mutation: Parameters<AuthStateTransaction['updateUser']>[0]) => {
      Object.assign(this.current!, mutation);
    }),
    createSession: jest.fn<Promise<void>, Parameters<AuthStateTransaction['createSession']>>(async () => {}),
    createRefresh: jest.fn<Promise<void>, Parameters<AuthStateTransaction['createRefresh']>>(async () => {}),
    consumeRefresh: jest.fn<Promise<void>, Parameters<AuthStateTransaction['consumeRefresh']>>(async () => {}),
    revokeSession: jest.fn<Promise<void>, Parameters<AuthStateTransaction['revokeSession']>>(async () => {}),
    revokeAllSessions: jest.fn<Promise<void>, [Date]>(async () => {}),
    consumeLoginProof: jest.fn<Promise<boolean>, [string, string, Date]>(async () => false),
    createRecovery: jest.fn<Promise<void>, Parameters<AuthStateTransaction['createRecovery']>>(async () => {}),
    consumeRecovery: jest.fn<Promise<void>, [string]>(async () => {}),
    revokeRecovery: jest.fn<Promise<void>, [Date]>(async () => {}),
  };
  async withUserTransaction<T>(_id: string, operation: (transaction: AuthStateTransaction) => Promise<T>): Promise<T> {
    this.transactions += 1;
    this.transaction.user = this.current;
    return operation(this.transaction);
  }
}

export function authFixture() {
  const state = new FakeAuthState();
  const user = state.snapshot!;
  const claims = authClaims(user);
  const session: AuthSessionState = {
    id: claims.sid,
    userId: user.id,
    tokenVersion: 1,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 600_000),
    revokedAt: null,
  };
  state.transaction.findSessionForUpdate.mockResolvedValue(session);
  state.transaction.findRefreshForUpdate.mockResolvedValue({
    id: randomUUID(),
    sessionId: session.id,
    userId: user.id,
    tokenDigest: 'a'.repeat(64),
    expiresAt: session.expiresAt,
    consumedAt: null,
    isRevoked: false,
  });
  const passwords: jest.Mocked<PasswordService> = {
    verifyPassword: jest.fn<Promise<boolean>, [string, string]>(async () => true),
    hashPassword: jest.fn<Promise<string>, [string]>(async () => 'unit-new-credential'),
    detectHashType: jest.fn<PasswordHashType, [string]>(() => PasswordHashType.ARGON2ID),
    needsRehash: jest.fn<boolean, [string]>(() => false),
  };
  const issuer: jest.Mocked<AuthTokenIssuer> = {
    sessionDeadline: jest.fn((now) => new Date(now.getTime() + 600_000)),
    issueTokens: jest.fn<ReturnType<AuthTokenIssuer['issueTokens']>, Parameters<AuthTokenIssuer['issueTokens']>>(
      () => ({
        accessToken: 'unit-access',
        refreshToken: 'unit-refresh',
        refreshExpiresAt: session.expiresAt,
      }),
    ),
    validateRefreshToken: jest.fn<JwtPayloadApp | null, [string]>(() => claims),
    validateAccessToken: jest.fn<JwtPayloadApp | null, [string]>(() => ({ ...claims, typ: 'access' })),
    generateRecoveryToken: jest.fn(() => randomBytes(32).toString('hex')),
  };
  const mail: jest.Mocked<AuthMailPort> = {
    queueMail: jest.fn<Promise<void>, Parameters<AuthMailPort['queueMail']>>(async () => {}),
  };
  return { state, user, claims, session, passwords, issuer, mail, config: authTestConfiguration() };
}
