import { PayloadVault } from '@libs/delivery/payload-vault';
import { purgeRecoveryPayloads, recordAuthMail } from '@libs/delivery/intent';
import type { AuthMailPort } from '../../../application/ports/auth-mail.port';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { RoleType } from '@libs/contracts/users/role-type.enum';
import * as schema from '@libs/database/users.schema';
import { authSession, magicLinkToken, passwordResetToken, refresh, user, userRole } from '@libs/database/users.schema';
import { captchaProof } from '@libs/database/captcha.schema';
import { DRIZZLE_CONNECTION } from '../../../../../drizzle.provider';
import { AuthUser } from '../../../domain/entities/auth-user.entity';
import {
  AuthRecoveryState,
  AuthRefreshState,
  AuthSessionState,
  AuthStateRepository,
  AuthStateTransaction,
  AuthUserMutation,
} from '../../../application/ports/auth-state.repository';

type AuthDatabase = NodePgDatabase<typeof schema>;
type AuthSqlTransaction = Parameters<Parameters<AuthDatabase['transaction']>[0]>[0];

function toUser(row: typeof user.$inferSelect, role: typeof userRole.$inferSelect): AuthUser {
  return Object.assign(new AuthUser(), {
    id: row.id,
    email: row.email,
    password: row.password,
    roleId: role.id,
    roleType: role.type as RoleType,
    verified: row.verified === true,
    blocked: row.blocked === true,
    failedLoginAttempts: row.failedLoginAttempts,
    failedLoginWindowStartedAt: row.failedLoginWindowStartedAt,
    lockedUntil: row.lockedUntil,
    tokenVersion: row.tokenVersion,
    language: row.language ?? 'ru',
  });
}

class DrizzleAuthTransaction implements AuthStateTransaction {
  constructor(
    private readonly transaction: AuthSqlTransaction,
    private readonly userId: string,
    readonly user: AuthUser | null,
    private readonly vault: PayloadVault,
  ) {}

  async findSessionForUpdate(sessionId: string): Promise<AuthSessionState | null> {
    const [row] = await this.transaction
      .select()
      .from(authSession)
      .where(and(eq(authSession.id, sessionId), eq(authSession.userId, this.userId)))
      .for('update');
    return row ?? null;
  }

  async findRefreshForUpdate(tokenDigest: string): Promise<AuthRefreshState | null> {
    const [row] = await this.transaction
      .select()
      .from(refresh)
      .where(and(eq(refresh.tokenDigest, tokenDigest), eq(refresh.userId, this.userId), isNull(refresh.deletedAt)))
      .for('update');
    return row ?? null;
  }

  async lockAllSessions(): Promise<void> {
    await this.transaction
      .select({ id: authSession.id })
      .from(authSession)
      .where(eq(authSession.userId, this.userId))
      .orderBy(authSession.id)
      .for('update');
  }

  async findRecoveryForUpdate(tokenDigest: string): Promise<AuthRecoveryState | null> {
    const [row] = await this.transaction
      .select()
      .from(passwordResetToken)
      .where(and(eq(passwordResetToken.tokenDigest, tokenDigest), eq(passwordResetToken.userId, this.userId)))
      .for('update');
    return row ?? null;
  }

  async updateUser(mutation: AuthUserMutation): Promise<void> {
    await this.transaction.update(user).set(mutation).where(eq(user.id, this.userId));
  }

  async createSession(session: AuthSessionState): Promise<void> {
    await this.transaction.insert(authSession).values(session);
  }

  async createRefresh(
    record: Omit<AuthRefreshState, 'id'> & { fingerprint: string; userAgent: string },
  ): Promise<void> {
    await this.transaction.insert(refresh).values(record);
  }

  async consumeRefresh(id: string, now: Date): Promise<void> {
    await this.transaction
      .update(refresh)
      .set({ consumedAt: now, updatedAt: now })
      .where(and(eq(refresh.id, id), eq(refresh.userId, this.userId)));
  }

  async revokeSession(sessionId: string, now: Date): Promise<void> {
    await this.transaction
      .update(authSession)
      .set({ revokedAt: now })
      .where(and(eq(authSession.id, sessionId), eq(authSession.userId, this.userId), isNull(authSession.revokedAt)));
    await this.transaction
      .update(refresh)
      .set({ isRevoked: true, updatedAt: now })
      .where(and(eq(refresh.sessionId, sessionId), eq(refresh.userId, this.userId)));
  }

  async revokeAllSessions(now: Date): Promise<void> {
    await this.transaction
      .update(authSession)
      .set({ revokedAt: now })
      .where(and(eq(authSession.userId, this.userId), isNull(authSession.revokedAt)));
    await this.transaction
      .update(refresh)
      .set({ isRevoked: true, updatedAt: now })
      .where(eq(refresh.userId, this.userId));
  }

  async consumeLoginProof(tokenDigest: string, subjectHash: string, now: Date): Promise<boolean> {
    const rows = await this.transaction
      .update(captchaProof)
      .set({ consumedAt: now })
      .where(
        and(
          eq(captchaProof.tokenDigest, tokenDigest),
          eq(captchaProof.context, 'login'),
          eq(captchaProof.subjectHash, subjectHash),
          isNull(captchaProof.consumedAt),
          gt(captchaProof.expiresAt, now),
        ),
      )
      .returning({ id: captchaProof.id });
    return rows.length === 1;
  }

  async recordMailIntent(intent: Parameters<AuthMailPort['recordMailIntent']>[0]): Promise<void> {
    await recordAuthMail(this.transaction, intent, this.vault);
  }

  async createRecovery(recovery: Omit<AuthRecoveryState, 'id'>): Promise<string> {
    const [row] = await this.transaction
      .insert(passwordResetToken)
      .values(recovery)
      .returning({ id: passwordResetToken.id });
    return row.id;
  }

  async consumeRecovery(id: string): Promise<void> {
    await purgeRecoveryPayloads(this.transaction, this.userId, id);
    await this.transaction
      .update(passwordResetToken)
      .set({ isUsed: true })
      .where(and(eq(passwordResetToken.id, id), eq(passwordResetToken.userId, this.userId)));
  }

  async revokeRecovery(now: Date): Promise<void> {
    await this.transaction
      .update(passwordResetToken)
      .set({ revokedAt: now })
      .where(and(eq(passwordResetToken.userId, this.userId), isNull(passwordResetToken.revokedAt)));
    await purgeRecoveryPayloads(this.transaction, this.userId);
    if (this.user) {
      await this.transaction
        .update(magicLinkToken)
        .set({ isUsed: true, updatedAt: now })
        .where(eq(magicLinkToken.email, this.user.email));
    }
  }
}

@Injectable()
export class AuthStateRepositoryDrizzle extends AuthStateRepository {
  constructor(
    @Inject(DRIZZLE_CONNECTION) private readonly db: AuthDatabase,
    private readonly vault: PayloadVault,
  ) {
    super();
  }

  async findUserByEmail(exactEmail: string): Promise<AuthUser | null> {
    const [row] = await this.db
      .select({ user, role: userRole })
      .from(user)
      .innerJoin(userRole, eq(user.roleId, userRole.id))
      .where(and(eq(user.email, exactEmail), isNull(user.deletedAt), isNull(userRole.deletedAt)))
      .limit(1);
    return row ? toUser(row.user, row.role) : null;
  }

  async findUserById(userId: string): Promise<AuthUser | null> {
    const [row] = await this.db
      .select({ user, role: userRole })
      .from(user)
      .innerJoin(userRole, eq(user.roleId, userRole.id))
      .where(and(eq(user.id, userId), isNull(user.deletedAt), isNull(userRole.deletedAt)))
      .limit(1);
    return row ? toUser(row.user, row.role) : null;
  }

  async findRecovery(tokenDigest: string): Promise<AuthRecoveryState | null> {
    const [row] = await this.db
      .select()
      .from(passwordResetToken)
      .where(eq(passwordResetToken.tokenDigest, tokenDigest))
      .limit(1);
    return row ?? null;
  }

  async withUserTransaction<T>(
    userId: string,
    operation: (transaction: AuthStateTransaction) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (transaction) => {
      // All writers serialize on user first. Never lock role rows after user: role writers need no inverse lock.
      const [locked] = await transaction.select().from(user).where(eq(user.id, userId)).for('update');
      let current: AuthUser | null = null;
      if (locked && !locked.deletedAt) {
        const [role] = await transaction
          .select()
          .from(userRole)
          .where(and(eq(userRole.id, locked.roleId), isNull(userRole.deletedAt)))
          .limit(1);
        if (role) current = toUser(locked, role);
      }
      // A denied result intentionally commits; only an unexpected thrown failure rolls back.
      return operation(new DrizzleAuthTransaction(transaction, userId, current, this.vault));
    });
  }
}
