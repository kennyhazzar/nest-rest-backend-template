import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { CqrsModule } from '@nestjs/cqrs';

import { EmailProvider } from './application/ports/email-provider';
import { EmailTemplateRenderer } from './application/ports/email-template-renderer';
import { MailQueue } from './application/ports/mail-queue';
import { SmtpEmailProvider } from './infrastructure/smtp-email.provider';
import { HandlebarsEmailTemplateRenderer } from './infrastructure/templates/handlebars-email-template.renderer';
import { MailRepository } from './domain/repositories/mail.repository';
import { MailRepositoryDrizzle } from './infrastructure/repositories/mail.repository.drizzle';
import { TemplateRepository } from './domain/repositories/template.repository';
import { TemplateRepositoryDrizzle } from './infrastructure/repositories/template.repository.drizzle';
import { MailService } from './infrastructure/services/mail.service';
import { TemplateService } from './infrastructure/services/template.service';
import { TemplateSeedService } from './infrastructure/services/template-seed.service';
import { MailProcessor } from './infrastructure/processors/mail.processor';
import {
  SendMailHandler,
  RetryFailedMailsHandler,
  GetMailStatusHandler,
  GetMailsByStatusHandler,
  CreateTemplateHandler,
  UpdateTemplateHandler,
  DeleteTemplateHandler,
  GetTemplateHandler,
  GetTemplateByNameHandler,
  GetAllTemplatesHandler,
  GetActiveTemplatesHandler,
  UserCreatedEmailEventHandler,
} from './application/handlers';

/**
 * Command handlers for mail module
 * Handle state-changing operations
 */
const CommandHandlers = [
  SendMailHandler,
  RetryFailedMailsHandler,
  CreateTemplateHandler,
  UpdateTemplateHandler,
  DeleteTemplateHandler,
];

/**
 * Query handlers for mail module
 * Handle read-only operations
 */
const QueryHandlers = [
  GetMailStatusHandler,
  GetMailsByStatusHandler,
  GetTemplateHandler,
  GetTemplateByNameHandler,
  GetAllTemplatesHandler,
  GetActiveTemplatesHandler,
];

/**
 * Event handlers for mail module
 * React to domain events from other modules
 */
const EventHandlers = [UserCreatedEmailEventHandler];

/**
 * Mail Module
 *
 * Implements DDD, CQRS architecture for flexible email sending
 * with an independent template renderer, transport port and the existing BullMQ queue.
 *
 * @description
 * Features:
 * - Email sending with Handlebars templates from PostgreSQL
 * - Asynchronous processing via BullMQ queue
 * - Transport acceptance tracking (not delivery confirmation)
 * - Explicit failed-email retry (up to 5 attempts; ambiguous outcomes can duplicate)
 * - Email metadata storage in PostgreSQL
 *
 * @example
 * ```typescript
 * // Send email
 * const mailId = await this.commandBus.execute(
 *   new SendMailCommand({
 *     to: 'user@example.com',
 *     subject: 'Welcome!',
 *     template: MailTemplateType.WELCOME,
 *     context: { userName: 'John', appName: 'App', loginUrl: 'https://example.test/login', year: 2026 }
 *   })
 * );
 *
 * // Check status
 * const status = await this.queryBus.execute(
 *   new GetMailStatusQuery(mailId)
 * );
 * ```
 */
@Global()
@Module({
  imports: [CqrsModule, BullModule.registerQueue({ name: 'mail' })],
  providers: [
    {
      provide: MailRepository,
      useClass: MailRepositoryDrizzle,
    },
    {
      provide: TemplateRepository,
      useClass: TemplateRepositoryDrizzle,
    },
    MailProcessor,
    MailService,
    { provide: MailQueue, useExisting: MailService },
    { provide: EmailProvider, useClass: SmtpEmailProvider },
    { provide: EmailTemplateRenderer, useClass: HandlebarsEmailTemplateRenderer },
    TemplateService,
    TemplateSeedService,
    ...CommandHandlers,
    ...QueryHandlers,
    ...EventHandlers,
  ],
  exports: [
    MailRepository,
    TemplateRepository,
    MailService,
    MailQueue,
    EmailProvider,
    EmailTemplateRenderer,
    TemplateService,
    TemplateSeedService,
  ],
})
export class MailModule {}
