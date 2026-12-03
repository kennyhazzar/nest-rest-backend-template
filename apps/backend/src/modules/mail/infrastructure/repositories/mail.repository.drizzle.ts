import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { mail } from '@libs/database/delivery.schema';
import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import { Mail, MailRepository, MailStatus } from '../../domain';

function project(row: typeof mail.$inferSelect): Mail {
  return {
    id: row.id,
    to: row.to,
    subject: row.subject,
    template: row.templateKey ?? '',
    status: row.state as MailStatus,
    attempts: row.attempts ?? 0,
    createdAt: row.createdAt,
    sentAt: row.sentAt ?? undefined,
    errorMessage: row.reasonCode ?? undefined,
  };
}
@Injectable()
export class MailRepositoryDrizzle extends MailRepository {
  constructor(@Inject(DRIZZLE_CONNECTION) private readonly db: NodePgDatabase) {
    super();
  }
  async findById(id: string): Promise<Mail | null> {
    const [row] = await this.db
      .select()
      .from(mail)
      .where(and(eq(mail.id, id), isNull(mail.deletedAt)));
    return row ? project(row) : null;
  }
  async findByStatus(status: MailStatus): Promise<Mail[]> {
    const rows = await this.db
      .select()
      .from(mail)
      .where(and(eq(mail.state, status), isNull(mail.deletedAt)))
      .orderBy(mail.createdAt, mail.id);
    return rows.map(project);
  }
}
