import { PayloadVault } from '@libs/delivery/payload-vault';
import { MailSubmission } from './application/ports/mail-submission';
import { MailSubmissionDrizzle } from './infrastructure/mail-submission.drizzle';
import { MailDeliveryStore } from './infrastructure/mail-delivery.store';
import { MailQueuePublisher } from './infrastructure/mail-queue-publisher';
import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { CqrsModule } from '@nestjs/cqrs';

import { EmailProvider } from './application/ports/email-provider';
import { EmailTemplateRenderer } from './application/ports/email-template-renderer';
import { SmtpEmailProvider } from './infrastructure/smtp-email.provider';
import { HandlebarsEmailTemplateRenderer } from './infrastructure/templates/handlebars-email-template.renderer';
import { MailRepository } from './domain/repositories/mail.repository';
import { MailRepositoryDrizzle } from './infrastructure/repositories/mail.repository.drizzle';
import { TemplateRepository } from './domain/repositories/template.repository';
import { TemplateRepositoryDrizzle } from './infrastructure/repositories/template.repository.drizzle';
import { MailService } from './infrastructure/services/mail.service';
import { TemplateService } from './infrastructure/services/template.service';
import { MailProcessor } from './infrastructure/processors/mail.processor';
import {
  SendMailHandler,
  GetMailStatusHandler,
  GetMailsByStatusHandler,
  CreateTemplateHandler,
  UpdateTemplateHandler,
  DeleteTemplateHandler,
  GetTemplateHandler,
  GetTemplateByNameHandler,
  GetAllTemplatesHandler,
  GetActiveTemplatesHandler,
} from './application/handlers';

/**
 * Command handlers for mail module
 * Handle state-changing operations
 */
const CommandHandlers = [SendMailHandler, CreateTemplateHandler, UpdateTemplateHandler, DeleteTemplateHandler];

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

@Global()
@Module({
  // Register processor discovery only. MailQueuePublisher owns the producer, with its own ACL and deadline.
  imports: [CqrsModule, BullModule.registerQueue()],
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
    MailDeliveryStore,
    MailQueuePublisher,
    PayloadVault,
    { provide: MailSubmission, useClass: MailSubmissionDrizzle },
    { provide: EmailProvider, useClass: SmtpEmailProvider },
    { provide: EmailTemplateRenderer, useClass: HandlebarsEmailTemplateRenderer },
    TemplateService,
    ...CommandHandlers,
    ...QueryHandlers,
  ],
  exports: [
    MailRepository,
    TemplateRepository,
    MailService,
    MailSubmission,
    PayloadVault,
    EmailProvider,
    EmailTemplateRenderer,
    TemplateService,
  ],
})
export class MailModule {}
