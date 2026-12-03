import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';
import { UsersModule } from '../users/users.module';

// Infrastructure
import { NotificationRepositoryDrizzle } from './infrastructure/repositories/notification.repository.drizzle';

// Domain
import { NotificationRepository } from './domain/repositories/notification.repository';

// Application
import { NotificationCreateHandler } from './application/handlers/notification-create.handler';
import { NotificationMarkReadHandler } from './application/handlers/notification-mark-read.handler';
import { NotificationMarkAllReadHandler } from './application/handlers/notification-mark-all-read.handler';
import { NotificationDeleteHandler } from './application/handlers/notification-delete.handler';
import { NotificationsGetHandler } from './application/handlers/notifications-get.handler';
import { NotificationUnreadCountHandler } from './application/handlers/notification-unread-count.handler';
import { NotificationController } from './presentation/controllers/notification.controller';

const CommandHandlers = [
  NotificationCreateHandler,
  NotificationMarkReadHandler,
  NotificationMarkAllReadHandler,
  NotificationDeleteHandler,
];

const QueryHandlers = [NotificationsGetHandler, NotificationUnreadCountHandler];

@Module({
  imports: [CqrsModule, UsersModule],
  controllers: [NotificationController],
  providers: [
    ...CommandHandlers,
    ...QueryHandlers,
    {
      provide: NotificationRepository,
      useClass: NotificationRepositoryDrizzle,
    },
  ],
  exports: [NotificationRepository],
})
export class NotificationModule {}
