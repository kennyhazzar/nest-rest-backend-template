import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Mail, MailStatus } from '../../domain';
import { MailRepository } from '../../domain/repositories';
import { EmailProvider, EmailSubmissionError } from '../../application/ports/email-provider';
import { EmailTemplateError, EmailTemplateRenderer } from '../../application/ports/email-template-renderer';
import { MailQueue } from '../../application/ports/mail-queue';

@Injectable()
export class MailService extends MailQueue {
  private readonly logger = new Logger(MailService.name);

  constructor(
    @InjectQueue('mail') private readonly mailQueue: Queue,
    private readonly emailProvider: EmailProvider,
    private readonly mailRepository: MailRepository,
    private readonly templateRenderer: EmailTemplateRenderer,
  ) {
    super();
  }

  async addToQueue(mail: Mail): Promise<void> {
    await this.mailQueue.add('send-mail', {
      mailId: mail.id,
      to: mail.to,
      subject: mail.subject,
      template: mail.template,
      context: mail.context,
    });
  }

  async sendMail(
    mailId: string,
    to: string,
    subject: string,
    template: string,
    context: Record<string, unknown>,
  ): Promise<void> {
    try {
      const rendered = await this.templateRenderer.render({ identifier: template, variables: context });
      const result = await this.emailProvider.send({
        to: [{ address: to }],
        subject: subject || rendered.subject,
        html: rendered.html,
        correlationId: mailId,
        templateIdentifier: template,
      });
      if (result.outcome !== 'accepted' || result.rejected.length) throw new EmailSubmissionError(result);
      // SENT means accepted by the transport, with delivery still unconfirmed.
      await this.mailRepository.update(mailId, {
        status: MailStatus.SENT,
        sentAt: new Date(),
      });
    } catch (error) {
      const safeError =
        error instanceof EmailSubmissionError || error instanceof EmailTemplateError
          ? error
          : new Error('email.processing_failed');
      try {
        const mail = await this.mailRepository.findById(mailId);
        await this.mailRepository.update(mailId, {
          status: MailStatus.FAILED,
          attempts: (mail?.attempts || 0) + 1,
          errorMessage: safeError.message,
        });
      } catch {
        this.logger.error({ event: 'email.failure_persistence_failed' });
      }
      throw safeError;
    }
  }

  /**
   * Обработка очереди писем с параллельным выполнением
   * @param concurrency - максимальное количество одновременных отправок (по умолчанию 5)
   * @param batchSize - размер пакета для обработки (по умолчанию 50)
   */
  async processQueue(concurrency: number = 5, batchSize: number = 50): Promise<void> {
    const pendingMails = await this.mailRepository.findPendingMails();

    if (pendingMails.length === 0) {
      return;
    }

    // Обрабатываем письма пакетами для контроля памяти
    for (let i = 0; i < pendingMails.length; i += batchSize) {
      const batch = pendingMails.slice(i, i + batchSize);

      // Создаем пул промисов с ограничением concurrency
      const chunks = this.chunkArray(batch, concurrency);

      for (const chunk of chunks) {
        // Выполняем chunk параллельно
        await Promise.allSettled(
          chunk.map((mail) =>
            this.sendMail(mail.id, mail.to, mail.subject, mail.template, mail.context).catch((error) => {
              this.logger.error(
                `Failed to send mail ${mail.id}:`,
                error instanceof Error ? error.message : 'Unknown error',
              );
            }),
          ),
        );
      }
    }
  }

  /**
   * Разбивает массив на чанки указанного размера
   */
  private chunkArray<T>(array: T[], chunkSize: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < array.length; i += chunkSize) {
      chunks.push(array.slice(i, i + chunkSize));
    }
    return chunks;
  }
}
