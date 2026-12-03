import { Command } from '@nestjs/cqrs';
import { randomUUID } from 'node:crypto';
import type { NotificationDecision } from '@libs/delivery/intent';
import { NotificationType } from '@/enums/notification-type.enum';
import { NotificationChannel } from '../../domain/enums';
export interface NotificationCreatePayload {
  userId: string;
  title: string;
  content: string;
  type?: NotificationType;
  channels?: NotificationChannel[];
  metadata?: Record<string, unknown>;
  operationId?: string;
}
export class NotificationCreateCommand extends Command<NotificationDecision> {
  readonly operationId: string;
  constructor(readonly payload: NotificationCreatePayload) {
    super();
    this.operationId = payload.operationId ?? randomUUID();
  }
}
