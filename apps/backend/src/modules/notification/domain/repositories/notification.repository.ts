import type { NotificationDecision, NotificationInput } from '@libs/delivery/intent';
import { IdType } from '@/interfaces/id.type';
import { NotificationChannel } from '../enums';
import { Notification, Notifications } from '../entities/notification.entity';

export interface NotificationFilterOptions {
  isRead?: boolean;
  channel?: NotificationChannel;
  take?: number;
  skip?: number;
}

export abstract class NotificationRepository {
  abstract createIntent(input: NotificationInput): Promise<NotificationDecision>;
  abstract deliveryOutcome(id: string): Promise<string | null>;
  abstract findById(id: IdType): Promise<Notification | null>;
  abstract findByIdAndUserId(id: IdType, userId: IdType): Promise<Notification | null>;
  abstract findByUserId(userId: IdType, options?: NotificationFilterOptions): Promise<Notifications>;
  abstract getUnreadCount(userId: IdType): Promise<number>;
  abstract markAsRead(id: IdType, userId: IdType): Promise<boolean>;
  abstract markAllAsRead(userId: IdType): Promise<number>;
  abstract delete(id: IdType, userId: IdType): Promise<boolean>;
}
