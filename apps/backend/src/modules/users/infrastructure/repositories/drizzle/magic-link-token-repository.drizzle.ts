import { randomUUID } from 'node:crypto';
import { lockIncomingEmail, channelsFor, insertIntent } from '@libs/delivery/intent';
import { PayloadVault } from '@libs/delivery/payload-vault';
import { mail, mailPayload } from '@libs/database/delivery.schema';
import { Inject, Injectable } from '@nestjs/common';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, eq, inArray } from 'drizzle-orm';
import { digestAuthToken } from '@libs/auth/auth-token';

import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import * as schema from '@/common/drizzle/schema';
import { magicLinkToken as magicLinkTokenTable } from '@/common/drizzle/schema';
import { MagicLinkTokenRepository } from '../../../domain/repositories/magic-link-token.repository';
import { MagicLinkToken } from '../../../domain/entities/magic-link-token.entity';

type MagicLinkTokenRow = typeof magicLinkTokenTable.$inferSelect;

function rowToDomain(row: MagicLinkTokenRow): MagicLinkToken {
  return new MagicLinkToken(
    row.id,
    row.email,
    row.tokenDigest,
    row.expiresAt,
    row.isUsed ?? false,
    row.fingerprint,
    row.userAgent,
    row.createdAt,
  );
}

@Injectable()
export class MagicLinkTokenRepositoryDrizzle extends MagicLinkTokenRepository {
  constructor(
    @Inject(DRIZZLE_CONNECTION)
    private readonly db: NodePgDatabase<typeof schema>,
    private readonly vault: PayloadVault,
  ) {
    super();
  }

  async create(data: Omit<MagicLinkToken, 'id' | 'createdAt'>, secret: string): Promise<MagicLinkToken> {
    return this.db.transaction(async (tx) => {
      await lockIncomingEmail(tx, data.email);
      const [account] = await tx.select().from(schema.user).where(eq(schema.user.email, data.email)).for('update');
      const [inserted] = await tx
        .insert(magicLinkTokenTable)
        .values({
          email: data.email,
          tokenDigest: data.tokenDigest,
          expiresAt: data.expiresAt,
          isUsed: data.isUsed,
          fingerprint: data.fingerprint,
          userAgent: data.userAgent,
        })
        .returning();

      const bytes = Buffer.from(secret);
      try {
        await insertIntent(
          tx,
          {
            mailId: randomUUID(),
            origin: 'magic_link',
            intentKey: inserted.id,
            purpose: 'direct',
            templateKey: 'magic-link-login',
            recipientUserId: account?.id ?? null,
            recoveryId: null,
            expectedEpoch: account?.tokenVersion ?? null,
            to: data.email,
            expiresAt: data.expiresAt,
            suppressed:
              !!account &&
              (!!account.blocked ||
                !!account.deletedAt ||
                !channelsFor(account.notificationChannels).includes('email')),
          },
          { vault: this.vault, bytes },
        );
      } finally {
        bytes.fill(0);
      }
      return rowToDomain(inserted);
    });
  }

  async findByToken(token: string): Promise<MagicLinkToken | null> {
    const rows = await this.db
      .select()
      .from(magicLinkTokenTable)
      .where(eq(magicLinkTokenTable.tokenDigest, digestAuthToken(token)))
      .limit(1);

    return rows[0] ? rowToDomain(rows[0]) : null;
  }

  async findByEmail(email: string): Promise<MagicLinkToken[]> {
    const rows = await this.db
      .select()
      .from(magicLinkTokenTable)
      .where(eq(magicLinkTokenTable.email, email))
      .orderBy(magicLinkTokenTable.createdAt);

    return rows.map(rowToDomain);
  }

  async markAsUsed(id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.update(magicLinkTokenTable).set({ isUsed: true }).where(eq(magicLinkTokenTable.id, id));
      await tx.delete(mailPayload).where(
        inArray(
          mailPayload.mailId,
          tx
            .select({ id: mail.id })
            .from(mail)
            .where(and(eq(mail.origin, 'magic_link'), eq(mail.intentKey, id))),
        ),
      );
    });
  }

  async deleteByEmail(email: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.delete(magicLinkTokenTable).where(eq(magicLinkTokenTable.email, email));
      await tx.delete(mailPayload).where(
        inArray(
          mailPayload.mailId,
          tx
            .select({ id: mail.id })
            .from(mail)
            .where(and(eq(mail.origin, 'magic_link'), eq(mail.to, email))),
        ),
      );
    });
  }
}
