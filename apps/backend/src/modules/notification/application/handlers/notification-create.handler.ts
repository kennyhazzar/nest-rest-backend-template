import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { NotificationType } from '@/enums/notification-type.enum';
import { NotificationRepository } from '../../domain/repositories/notification.repository';
import { NotificationCreateCommand } from '../commands/notification-create.command';
import type { NotificationDecision } from '@libs/delivery/intent';
@CommandHandler(NotificationCreateCommand)
export class NotificationCreateHandler implements ICommandHandler<NotificationCreateCommand, NotificationDecision> {
  constructor(private readonly repository: NotificationRepository) {}
  execute({ operationId, payload }: NotificationCreateCommand): Promise<NotificationDecision> {
    return this.repository.createIntent({ ...payload, operationId, type: payload.type ?? NotificationType.INFO });
  }
}
