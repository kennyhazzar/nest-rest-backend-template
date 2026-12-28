import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { mail, notification } from './delivery.schema';

/** Inbox callers must additionally scope this predicate to the requesting user. */
export function unreadNotification() {
  return and(
    eq(notification.channel, 'in_app'),
    eq(notification.state, 'visible'),
    eq(notification.isRead, false),
    isNull(notification.deletedAt),
  );
}

/** Include deferred retries, even before nextCheckAt. A parked event cannot publish itself. */
export function queuedMail() {
  return and(
    inArray(mail.state, ['queued', 'retry_wait']),
    isNull(mail.deletedAt),
    isNull(mail.terminalAt),
    gt(mail.expiresAt, sql`transaction_timestamp()`),
    sql`EXISTS (SELECT 1 FROM public.delivery_outbox o WHERE o."mailId"=${mail.id} AND o.cycle=${mail.cycle}
     AND o.state IN ('ready','leased','published'))`,
  );
}
