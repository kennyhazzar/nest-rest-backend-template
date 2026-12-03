import { PayloadVault } from '@libs/delivery/payload-vault';
import { purgeRecoveryPayloads, recordAuthMail } from '@libs/delivery/intent';
import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { digestAuthToken } from '@libs/auth/auth-token';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import { passwordResetToken as table } from '@/common/drizzle/schema';
import * as schema from '@/common/drizzle/schema';

import { PasswordResetToken } from '../../../domain/entities/password-reset-token.entity';
import { PasswordResetTokenRepository } from '../../../domain/repositories/password-reset-token.repository';

type Row = typeof table.$inferSelect;

@Injectable()
export class PasswordResetTokenRepositoryDrizzle extends PasswordResetTokenRepository {
  constructor(
    @Inject(DRIZZLE_CONNECTION)
    private readonly db: NodePgDatabase<typeof schema>,
    private readonly vault: PayloadVault,
  ) {
    super();
  }

  async create(
    token: Omit<PasswordResetToken, 'id' | 'createdAt'>,
    delivery: { recipient: string; secret: string },
  ): Promise<PasswordResetToken> {
    return this.db.transaction(async (tx) => {
      const [user] = await tx
        .select()
        .from(schema.user)
        .where(and(eq(schema.user.id, token.userId), isNull(schema.user.deletedAt)))
        .for('update');
      if (!user) throw new NotFoundException('user.notFound');
      // The recipient was read with this epoch by the admin-reset application handler.
      // A completed email/security change must not upgrade a stale recipient snapshot to a valid new-epoch token.
      if (token.tokenVersion !== user.tokenVersion || delivery.recipient !== user.email)
        throw new ConflictException('user.auth.credentialStateChanged');
      await tx
        .update(table)
        .set({ revokedAt: new Date() })
        .where(and(eq(table.userId, user.id), isNull(table.revokedAt)));
      await purgeRecoveryPayloads(tx, user.id);
      const [row] = await tx.insert(table).values(token).returning();
      await recordAuthMail(
        tx,
        {
          purpose: 'recovery_admin',
          userId: user.id,
          to: user.email,
          expectedEpoch: user.tokenVersion,
          recoveryId: row.id,
          expiresAt: row.expiresAt,
          token: delivery.secret,
        },
        this.vault,
      );
      return this.toDomain(row);
    });
  }

  async findByToken(token: string): Promise<PasswordResetToken | null> {
    const [row] = await this.db
      .select()
      .from(table)
      .where(eq(table.tokenDigest, digestAuthToken(token)))
      .limit(1);
    return row ? this.toDomain(row) : null;
  }

  private toDomain(row: Row): PasswordResetToken {
    const entity = new PasswordResetToken();
    entity.id = row.id;
    entity.userId = row.userId;
    entity.tokenDigest = row.tokenDigest;
    entity.tokenVersion = row.tokenVersion;
    entity.revokedAt = row.revokedAt;
    entity.expiresAt = row.expiresAt;
    entity.isUsed = row.isUsed;
    entity.createdAt = row.createdAt;
    return entity;
  }
}
