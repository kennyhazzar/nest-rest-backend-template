import { recordNotification, type NotificationInput } from '@libs/delivery/intent';
import { mail } from '@libs/database/delivery.schema';
import { Inject, Injectable } from '@nestjs/common';
import { and, count, desc, eq, isNull } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import { notification } from '@/common/drizzle/schema';
import * as schema from '@/common/drizzle/schema';
import { IdType } from '@/interfaces/id.type';
import { NotificationType } from '@/enums/notification-type.enum';
import { Notification, Notifications } from '../../domain/entities/notification.entity';
import { NotificationFilterOptions, NotificationRepository } from '../../domain/repositories/notification.repository';
import { NotificationChannel, NotificationDeliveryStatus } from '../../domain/enums';

type NotificationRow = typeof notification.$inferSelect;

@Injectable()
export class NotificationRepositoryDrizzle extends NotificationRepository {
  constructor(
    @Inject(DRIZZLE_CONNECTION)
    private readonly db: NodePgDatabase<typeof schema>,
  ) {
    super();
  }

  createIntent(input: NotificationInput) {
    return this.db.transaction((tx) => recordNotification(tx, input));
  }

  async deliveryOutcome(id: string): Promise<string | null> {
    const [row] = await this.db
      .select({ state: notification.state, mail: mail.state })
      .from(notification)
      .leftJoin(mail, eq(mail.notificationId, notification.id))
      .where(eq(notification.id, id));
    if (!row) return null;
    if (row.state !== 'linked') return row.state;
    switch (row.mail) {
      case 'queued':
      case 'preparing':
      case 'retry_wait':
        return 'pending';
      case 'dispatching':
        return 'processing';
      case 'failed_permanent':
      case 'failed_exhausted':
        return 'failed';
      default:
        return row.mail;
    }
  }
  async findById(id: IdType): Promise<Notification | null> {
    const [row] = await this.db
      .select()
      .from(notification)
      .where(and(eq(notification.id, id), isNull(notification.deletedAt)))
      .limit(1);
    return row ? this.toDomain(row) : null;
  }

  async findByIdAndUserId(id: IdType, userId: IdType): Promise<Notification | null> {
    const [row] = await this.db
      .select()
      .from(notification)
      .where(
        and(
          eq(notification.id, id),
          eq(notification.userId, userId),
          eq(notification.state, 'visible'),
          isNull(notification.deletedAt),
        ),
      )
      .limit(1);
    return row ? this.toDomain(row) : null;
  }

  async findByUserId(userId: IdType, options?: NotificationFilterOptions): Promise<Notifications> {
    const conditions = [eq(notification.userId, userId), isNull(notification.deletedAt)];
    conditions.push(eq(notification.channel, NotificationChannel.IN_APP), eq(notification.state, 'visible'));
    if (options?.channel) conditions.push(eq(notification.channel, options.channel));
    if (options?.isRead !== undefined) conditions.push(eq(notification.isRead, options.isRead));
    const where = and(...conditions);

    // Data, total count, and unread count are independent reads against the same filter —
    // run them concurrently instead of three serialized round trips.
    const [rows, totalCountResult, unreadCount] = await Promise.all([
      this.db
        .select()
        .from(notification)
        .where(where)
        .orderBy(desc(notification.createdAt))
        .limit(options?.take ?? 20)
        .offset(options?.skip ?? 0),
      this.db.select({ value: count() }).from(notification).where(where),
      this.getUnreadCount(userId),
    ]);
    const totalCount = totalCountResult[0].value;

    return Notifications.create(
      rows.map((row) => this.toDomain(row)),
      totalCount,
      unreadCount,
    );
  }

  async getUnreadCount(userId: IdType): Promise<number> {
    const [{ value }] = await this.db
      .select({ value: count() })
      .from(notification)
      .where(
        and(
          eq(notification.userId, userId),
          eq(notification.channel, NotificationChannel.IN_APP),
          eq(notification.state, 'visible'),
          eq(notification.isRead, false),
          isNull(notification.deletedAt),
        ),
      );
    return value;
  }

  async markAsRead(id: IdType, userId: IdType): Promise<boolean> {
    const rows = await this.db
      .update(notification)
      .set({ isRead: true, updatedAt: new Date() })
      .where(
        and(
          eq(notification.id, id),
          eq(notification.userId, userId),
          eq(notification.state, 'visible'),
          isNull(notification.deletedAt),
        ),
      )
      .returning({ id: notification.id });
    return rows.length > 0;
  }

  async markAllAsRead(userId: IdType): Promise<number> {
    const rows = await this.db
      .update(notification)
      .set({ isRead: true, updatedAt: new Date() })
      .where(
        and(
          eq(notification.userId, userId),
          eq(notification.isRead, false),
          eq(notification.state, 'visible'),
          isNull(notification.deletedAt),
        ),
      )
      .returning({ id: notification.id });
    return rows.length;
  }

  async delete(id: IdType, userId: IdType): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.id, userId)).for('update');
      const [row] = await tx
        .select()
        .from(notification)
        .where(
          and(
            eq(notification.id, id),
            eq(notification.userId, userId),
            eq(notification.state, 'visible'),
            isNull(notification.deletedAt),
          ),
        )
        .for('update');
      if (!row) return false;
      // Both channel rows describe the same notification. A user deletion also withdraws a still-unsent linked email.
      await tx
        .update(notification)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(notification.userId, userId),
            row.operationId ? eq(notification.operationId, row.operationId) : eq(notification.id, id),
            isNull(notification.deletedAt),
          ),
        );
      return true;
    });
  }

  private toDomain(row: NotificationRow): Notification {
    return new Notification({
      ...row,
      type: (row.type ?? NotificationType.INFO) as NotificationType,
      channel: (row.channel ?? NotificationChannel.IN_APP) as NotificationChannel,
      status: (row.status ?? NotificationDeliveryStatus.PENDING) as NotificationDeliveryStatus,
      attempts: row.attempts ?? 0,
      isRead: row.isRead ?? false,
      metadata: row.metadata as Record<string, any> | null,
    });
  }
}
