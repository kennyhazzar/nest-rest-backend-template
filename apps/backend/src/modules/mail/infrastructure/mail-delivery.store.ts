import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import { recordDeliveryDecision } from '@libs/database/runtime-pool';
import { user, passwordResetToken, userRole, magicLinkToken } from '@libs/database/users.schema';
import {
  mail,
  mailAttempt,
  mailPayload,
  mailTemplate,
  deliveryOutbox,
  notification,
} from '@libs/database/delivery.schema';
import { lockIncomingEmail, channelsFor, type DeliveryTransaction } from '@libs/delivery/intent';
import { Decision, MailJob, retryDelaysMs } from './delivery-outcome';

type MailRow = typeof mail.$inferSelect;
type Account = Pick<
  typeof user.$inferSelect,
  | 'id'
  | 'email'
  | 'name'
  | 'surname'
  | 'roleId'
  | 'deletedAt'
  | 'blocked'
  | 'verified'
  | 'tokenVersion'
  | 'lockedUntil'
  | 'notificationChannels'
>;
type Notice = Pick<typeof notification.$inferSelect, 'userId' | 'deletedAt' | 'state' | 'title' | 'content' | 'type'>;
interface Guards {
  account?: Account;
  recovery?: Pick<
    typeof passwordResetToken.$inferSelect,
    'userId' | 'tokenVersion' | 'revokedAt' | 'isUsed' | 'expiresAt'
  > & { tokenDigest: string | null };
  notice?: Notice;
  magic?: Pick<typeof magicLinkToken.$inferSelect, 'email' | 'isUsed' | 'deletedAt' | 'expiresAt'> & {
    tokenDigest: string | null;
  };
  validRole: boolean;
  now: Date;
}
export interface Claim {
  mail: MailRow;
  account?: Account;
  notice?: Notice;
  owner: string;
}
export type Publication = {
  kind: 'inspect' | 'publish';
  eventId: string;
  generation: number;
  owner: string;
  count: number;
};
const recoveries = ['recovery_user', 'recovery_admin'];
const unsent = ['queued', 'retry_wait'] as const;

export async function dbNow(tx: DeliveryTransaction): Promise<Date> {
  const { rows } = await tx.execute<{ milliseconds: number }>(
    sql`SELECT floor(extract(epoch from clock_timestamp()) * 1000)::double precision AS milliseconds`,
  );
  if (!Number.isSafeInteger(rows[0]?.milliseconds)) throw new Error('delivery.clock_unavailable');
  return new Date(rows[0].milliseconds);
}

/** Acquire all authority locks before mail/attempt/outbox locks, even on a duplicate job. */
export async function lockMailAuthority(tx: DeliveryTransaction, binding: MailRow, sending = false): Promise<Guards> {
  const personal = binding.recipientUserId;
  if (!personal) await lockIncomingEmail(tx, binding.to);
  const [account] = await tx
    .select({
      id: user.id,
      email: user.email,
      name: user.name,
      surname: user.surname,
      roleId: user.roleId,
      deletedAt: user.deletedAt,
      blocked: user.blocked,
      verified: user.verified,
      tokenVersion: user.tokenVersion,
      lockedUntil: user.lockedUntil,
      notificationChannels: user.notificationChannels,
    })
    .from(user)
    .where(personal ? eq(user.id, personal) : eq(user.email, binding.to))
    .for('update');
  const [role] = account?.roleId
    ? await tx
        .select({ id: userRole.id })
        .from(userRole)
        .where(and(eq(userRole.id, account.roleId), isNull(userRole.deletedAt)))
        .for('share')
    : [];
  // Only the sender compares the digest. A personal operator needs the state and lock alone.
  const [recovery] = binding.recoveryId
    ? await tx
        .select({
          userId: passwordResetToken.userId,
          tokenVersion: passwordResetToken.tokenVersion,
          revokedAt: passwordResetToken.revokedAt,
          isUsed: passwordResetToken.isUsed,
          expiresAt: passwordResetToken.expiresAt,
          tokenDigest: sending ? passwordResetToken.tokenDigest : sql<null>`NULL`,
        })
        .from(passwordResetToken)
        .where(eq(passwordResetToken.id, binding.recoveryId))
        .for('update')
    : [];
  const [magic] =
    binding.origin === 'magic_link' && binding.intentKey
      ? await tx
          .select({
            email: magicLinkToken.email,
            isUsed: magicLinkToken.isUsed,
            deletedAt: magicLinkToken.deletedAt,
            expiresAt: magicLinkToken.expiresAt,
            tokenDigest: sending ? magicLinkToken.tokenDigest : sql<null>`NULL`,
          })
          .from(magicLinkToken)
          .where(eq(magicLinkToken.id, binding.intentKey))
          .for('update')
      : [];
  const [notice] = binding.notificationId
    ? await tx
        .select({
          userId: notification.userId,
          deletedAt: notification.deletedAt,
          state: notification.state,
          title: notification.title,
          content: notification.content,
          type: notification.type,
        })
        .from(notification)
        .where(eq(notification.id, binding.notificationId))
        .for('update')
    : [];
  return { account, recovery, magic, notice, validRole: !!role, now: await dbNow(tx) };
}

export function ineligible(m: MailRow, g: Guards, digest?: string): Decision | null {
  const stale: Decision = { state: 'suppressed', reason: 'stale_recipient' };
  if (m.expiresAt === null || m.expiresAt <= g.now) return { state: 'expired', reason: 'expired' };
  if (m.deletedAt) return { state: 'suppressed', reason: 'deleted' };
  const a = g.account;
  if (m.recipientUserId) {
    if (!a || a.id !== m.recipientUserId || a.deletedAt || a.email !== m.to || a.blocked) return stale;
  } else if (m.purpose !== 'direct' || m.expectedEpoch !== null || a) return stale;
  if (
    m.origin === 'magic_link' &&
    (!g.magic ||
      g.magic.email !== m.to ||
      g.magic.isUsed ||
      g.magic.deletedAt ||
      g.magic.expiresAt <= g.now ||
      (a && a.tokenVersion !== m.expectedEpoch))
  )
    return { state: 'suppressed', reason: 'stale_recovery' };
  if (recoveries.includes(m.purpose)) {
    const r = g.recovery;
    if (
      !a?.verified ||
      !g.validRole ||
      !r ||
      r.userId !== a.id ||
      a.tokenVersion !== m.expectedEpoch ||
      r.tokenVersion !== a.tokenVersion ||
      r.revokedAt ||
      r.isUsed ||
      r.expiresAt <= g.now
    )
      return { state: 'suppressed', reason: 'stale_recovery' };
    if (digest !== undefined && digest !== r.tokenDigest)
      return { state: 'failed_permanent', reason: 'integrity_failure' };
    return null;
  }
  if (m.origin === 'magic_link' && digest !== undefined && g.magic?.tokenDigest !== digest)
    return { state: 'failed_permanent', reason: 'integrity_failure' };
  if (m.purpose === 'lock_alert') {
    return a?.verified &&
      g.validRole &&
      a.lockedUntil &&
      a.lockedUntil > g.now &&
      a.lockedUntil.getTime() === m.lockEpisodeUntil?.getTime()
      ? null
      : stale;
  }
  if (
    m.notificationId &&
    (!g.notice || g.notice.deletedAt || g.notice.state !== 'linked' || g.notice.userId !== m.recipientUserId)
  )
    return { state: 'suppressed', reason: 'notification_deleted' };
  if (a && !channelsFor(a.notificationChannels).includes('email'))
    return { state: 'suppressed', reason: 'policy_disabled' };
  return null;
}

@Injectable()
export class MailDeliveryStore {
  readonly incarnation = randomUUID();
  constructor(@Inject(DRIZZLE_CONNECTION) private readonly db: NodePgDatabase) {}

  async duePublications(): Promise<Publication[]> {
    return this.db.transaction(async (tx) => {
      const now = await dbNow(tx);
      const events = await tx
        .select()
        .from(deliveryOutbox)
        .where(
          and(inArray(deliveryOutbox.state, ['ready', 'leased', 'published']), lte(deliveryOutbox.nextCheckAt, now)),
        )
        .orderBy(deliveryOutbox.nextCheckAt, deliveryOutbox.id)
        .limit(50)
        .for('update', { skipLocked: true });
      const work: Publication[] = [];
      for (const e of events) {
        if (e.createdAt.getTime() + 86_400_000 <= now.getTime() || (e.state !== 'published' && e.publishCount >= 12)) {
          await tx
            .update(deliveryOutbox)
            .set({ state: 'parked', owner: null, leaseUntil: null, reasonCode: 'publish_budget' })
            .where(eq(deliveryOutbox.id, e.id));
          continue;
        }
        if (e.state === 'published') {
          await tx
            .update(deliveryOutbox)
            .set({ nextCheckAt: new Date(now.getTime() + 60_000) })
            .where(eq(deliveryOutbox.id, e.id));
          work.push({
            kind: 'inspect',
            eventId: e.id,
            generation: e.generation,
            owner: this.incarnation,
            count: e.publishCount,
          });
          continue;
        }
        const until = new Date(now.getTime() + 30_000);
        await tx
          .update(deliveryOutbox)
          .set({
            state: 'leased',
            generation: e.generation + 1,
            owner: this.incarnation,
            leaseUntil: until,
            nextCheckAt: until,
            publishCount: e.publishCount + 1,
          })
          .where(eq(deliveryOutbox.id, e.id));
        work.push({
          kind: 'publish',
          eventId: e.id,
          generation: e.generation + 1,
          owner: this.incarnation,
          count: e.publishCount + 1,
        });
      }
      return work;
    });
  }

  async publicationResult(p: Publication, outcome: 'ack' | 'enqueue_error' | 'missing'): Promise<void> {
    return recordDeliveryDecision(this.db, () => this.writePublicationResult(p, outcome));
  }

  private async writePublicationResult(p: Publication, outcome: 'ack' | 'enqueue_error' | 'missing'): Promise<void> {
    const current = and(eq(deliveryOutbox.id, p.eventId), eq(deliveryOutbox.generation, p.generation));
    if (p.kind === 'inspect') {
      if (outcome === 'missing')
        await this.db
          .update(deliveryOutbox)
          .set({ state: 'ready', nextCheckAt: sql`clock_timestamp()`, reasonCode: 'job_missing' })
          .where(and(current, eq(deliveryOutbox.state, 'published')));
      return;
    }
    const owner = and(
      current,
      eq(deliveryOutbox.state, 'leased'),
      eq(deliveryOutbox.owner, p.owner),
      gt(deliveryOutbox.leaseUntil, sql`clock_timestamp()`),
    );
    const delay = Math.min(300_000, 5000 * 2 ** Math.min(12, p.count - 1));
    if (outcome === 'ack')
      await this.db
        .update(deliveryOutbox)
        .set({
          state: 'published',
          owner: null,
          leaseUntil: null,
          publishedAt: sql`clock_timestamp()`,
          nextCheckAt: sql`clock_timestamp()+interval '60 seconds'`,
          reasonCode: null,
        })
        .where(owner);
    else
      await this.db
        .update(deliveryOutbox)
        .set({
          state: 'ready',
          owner: null,
          leaseUntil: null,
          reasonCode: 'enqueue_unavailable',
          nextCheckAt: sql`clock_timestamp()+${delay} * interval '1 millisecond'`,
        })
        .where(owner);
  }

  /** null identifies stale work. false leaves the same live event available to a ready consumer. */
  async claim(job: MailJob, admits: (keyId: string | null) => boolean): Promise<Claim | null | false> {
    return this.db.transaction(async (tx) => {
      const [binding] = await tx
        .select({ mail, keyId: mailPayload.keyId })
        .from(deliveryOutbox)
        .innerJoin(mail, eq(mail.id, deliveryOutbox.mailId))
        .leftJoin(mailPayload, eq(mailPayload.mailId, mail.id))
        .where(eq(deliveryOutbox.id, job.eventId));
      if (!binding) return null;
      const guards = await lockMailAuthority(tx, binding.mail);
      const [m] = await tx.select().from(mail).where(eq(mail.id, binding.mail.id)).for('update');
      if (!m || !unsent.some((state) => m.state === state)) return null;
      const [e] = await tx.select().from(deliveryOutbox).where(eq(deliveryOutbox.id, job.eventId)).for('update');
      if (!e || e.cycle !== m.cycle || e.generation !== job.generation || !['leased', 'published'].includes(e.state))
        return null;
      guards.now = await dbNow(tx);
      const stop = ineligible(m, guards);
      // A new envelope can commit after this replica's last readiness poll. Check its actual key
      // after ownership/eligibility locks and before consuming the outbox or creating an attempt.
      if (!stop && !admits(binding.keyId)) return false;
      await tx
        .update(deliveryOutbox)
        .set({ state: stop ? 'closed' : 'consumed', closedAt: guards.now, owner: null, leaseUntil: null })
        .where(eq(deliveryOutbox.id, e.id));
      if (stop) {
        await this.closeUnsent(tx, m, stop, guards.now);
        return null;
      }
      const [current] = await tx
        .update(mail)
        .set({
          state: 'preparing',
          workerIncarnation: this.incarnation,
          deadlineAt: new Date(guards.now.getTime() + 60_000),
          attempts: m.cycle,
          reasonCode: null,
        })
        .where(eq(mail.id, m.id))
        .returning();
      await tx
        .insert(mailAttempt)
        .values({ mailId: m.id, cycle: m.cycle, workerIncarnation: this.incarnation, preparingAt: guards.now });
      return { mail: current, account: guards.account, notice: guards.notice, owner: this.incarnation };
    });
  }

  async readPayload(id: string) {
    const [row] = await this.db
      .select()
      .from(mailPayload)
      .where(and(eq(mailPayload.mailId, id), gt(mailPayload.expiresAt, sql`clock_timestamp()`)));
    return row;
  }

  async activeKeys(): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ id: mailPayload.keyId })
      .from(mailPayload)
      .where(gt(mailPayload.expiresAt, sql`clock_timestamp()`));
    return rows.map((row) => row.id);
  }

  async beginSend(claim: Claim, timeoutMs: number, digest?: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const g = await lockMailAuthority(tx, claim.mail, true);
      const [m] = await tx.select().from(mail).where(eq(mail.id, claim.mail.id)).for('update');
      if (!m || m.state !== 'preparing' || m.cycle !== claim.mail.cycle || m.workerIncarnation !== claim.owner)
        return false;
      const [template] = await tx
        .select({ active: mailTemplate.isActive, deleted: mailTemplate.deletedAt })
        .from(mailTemplate)
        .where(sql`${mailTemplate.name}::text = ${m.templateKey}`)
        .for('share');
      g.now = await dbNow(tx);
      if (!m.deadlineAt || m.deadlineAt <= g.now) return false;
      let decision = ineligible(m, g, digest);
      if (!decision && (recoveries.includes(m.purpose) || m.origin === 'magic_link') && !digest)
        decision = { state: 'failed_permanent', reason: 'integrity_failure' };
      if (!decision && (!template?.active || template.deleted))
        decision = {
          state: recoveries.includes(m.purpose) || m.purpose === 'lock_alert' ? 'failed_permanent' : 'suppressed',
          reason: 'template_unavailable',
        };
      if (decision) {
        await this.settle(tx, m, decision, g.now);
        return false;
      }
      await tx
        .update(mail)
        .set({ state: 'dispatching', deadlineAt: new Date(g.now.getTime() + timeoutMs + 30_000) })
        .where(eq(mail.id, m.id));
      const attempt = await tx
        .update(mailAttempt)
        .set({ dispatchStartedAt: g.now })
        .where(
          and(
            eq(mailAttempt.mailId, m.id),
            eq(mailAttempt.cycle, m.cycle),
            eq(mailAttempt.workerIncarnation, claim.owner),
            isNull(mailAttempt.finishedAt),
          ),
        )
        .returning({ id: mailAttempt.id });
      if (attempt.length !== 1) throw new Error('delivery.invalid_attempt');
      return true;
    });
  }

  async finish(
    claim: Claim,
    phase: 'preparing' | 'dispatching',
    decision: Decision,
  ): Promise<'settled' | 'lost_ownership'> {
    return recordDeliveryDecision(this.db, () =>
      this.db.transaction(async (tx) => {
        const [m] = await tx.select().from(mail).where(eq(mail.id, claim.mail.id)).for('update');
        const now = await dbNow(tx);
        if (
          !m ||
          m.state !== phase ||
          m.cycle !== claim.mail.cycle ||
          m.workerIncarnation !== claim.owner ||
          !m.deadlineAt ||
          m.deadlineAt <= now
        )
          return 'lost_ownership' as const;
        return this.settle(tx, m, decision, now, true);
      }),
    );
  }

  private async closeUnsent(tx: DeliveryTransaction, m: MailRow, d: Decision, now: Date): Promise<void> {
    await tx
      .update(mail)
      .set({
        state: d.state,
        terminalAt: now,
        deadlineAt: null,
        workerIncarnation: null,
        reasonCode: d.reason,
        updatedAt: now,
      })
      .where(eq(mail.id, m.id));
    await tx.delete(mailPayload).where(eq(mailPayload.mailId, m.id));
  }

  private async settle(
    tx: DeliveryTransaction,
    m: MailRow,
    decision: Decision,
    now: Date,
    allowLostOwnership = false,
  ): Promise<'settled' | 'lost_ownership'> {
    let d = decision;
    const delay = retryDelaysMs[m.cycle - 1];
    if (d.state === 'retry_wait' && delay === undefined) d = { state: 'failed_exhausted', reason: 'budget_exhausted' };
    const due = new Date(now.getTime() + (delay ?? 0));
    if (d.state === 'retry_wait' && (!m.expiresAt || due >= m.expiresAt)) d = { state: 'expired', reason: 'expired' };
    if (!m.workerIncarnation) throw new Error('delivery.invalid_owner');
    const changed = await tx
      .update(mailAttempt)
      .set({
        finishedAt: now,
        outcome: d.state,
        reasonCode: d.reason,
        acceptedCount: d.accepted ?? null,
        rejectedCount: d.rejected ?? null,
      })
      .where(
        and(
          eq(mailAttempt.mailId, m.id),
          eq(mailAttempt.cycle, m.cycle),
          eq(mailAttempt.workerIncarnation, m.workerIncarnation),
          isNull(mailAttempt.finishedAt),
        ),
      )
      .returning({ id: mailAttempt.id });
    if (changed.length === 0 && allowLostOwnership) return 'lost_ownership';
    if (changed.length !== 1) throw new Error('delivery.invalid_attempt');
    if (d.state === 'retry_wait') {
      const cycle = m.cycle + 1;
      await tx
        .update(mail)
        .set({
          state: 'retry_wait',
          cycle,
          deadlineAt: null,
          workerIncarnation: null,
          reasonCode: d.reason,
          updatedAt: now,
        })
        .where(eq(mail.id, m.id));
      await tx.insert(deliveryOutbox).values({ mailId: m.id, cycle, nextCheckAt: due });
    } else {
      await this.closeUnsent(tx, m, d, now);
      if (d.state === 'smtp_accepted') await tx.update(mail).set({ sentAt: now }).where(eq(mail.id, m.id));
    }
    return 'settled';
  }

  async recoverAbandoned(): Promise<void> {
    await this.db.transaction(async (tx) => {
      const now = await dbNow(tx);
      const rows = await tx
        .select()
        .from(mail)
        .where(
          or(
            and(inArray(mail.state, ['preparing', 'dispatching']), lte(mail.deadlineAt, now)),
            and(inArray(mail.state, ['queued', 'retry_wait']), lte(mail.expiresAt, now)),
          ),
        )
        .orderBy(sql`coalesce(${mail.deadlineAt}, ${mail.expiresAt})`, mail.id)
        .limit(50)
        .for('update', { skipLocked: true });
      for (const m of rows) {
        if (m.state === 'dispatching') {
          await this.settle(tx, m, { state: 'outcome_unknown', reason: 'dispatch_deadline' }, now);
        } else if (m.state === 'preparing') {
          await this.settle(tx, m, { state: 'retry_wait', reason: 'lease_lost' }, now);
        } else {
          await this.closeUnsent(tx, m, { state: 'expired', reason: 'expired' }, now);
          await tx
            .update(deliveryOutbox)
            .set({ state: 'closed', closedAt: now, owner: null, leaseUntil: null })
            .where(
              and(
                eq(deliveryOutbox.mailId, m.id),
                eq(deliveryOutbox.cycle, m.cycle),
                inArray(deliveryOutbox.state, ['ready', 'published', 'leased', 'parked']),
              ),
            );
        }
      }
    });
  }
}
