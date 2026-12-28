import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { user } from '@libs/database/users.schema';
import { deliveryOutbox, mail, mailPayload, notification } from '@libs/database/delivery.schema';
import type { AuthMailIntentInput } from './auth-mail';
import { PayloadIdentity, PayloadVault } from './payload-vault';

export type DeliveryTransaction = Pick<NodePgDatabase, 'select' | 'insert' | 'update' | 'delete' | 'execute'> & {
  rollback(): never;
};
/** Serialize incoming email ownership with decisions for an external address that currently has no user row to lock. */
export async function lockIncomingEmail(tx: Pick<DeliveryTransaction, 'execute'>, email: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${email}::text, 78335))`);
}
export type DeliveryPurpose =
  'welcome' | 'notice_optional' | 'lock_alert' | 'recovery_user' | 'recovery_admin' | 'direct';
export type TemplateName = NonNullable<typeof mail.$inferInsert.templateKey>;
export type Channel = 'in_app' | 'email';

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const supportedChannels: readonly Channel[] = ['in_app', 'email'];
export function channelsFor(preference: unknown, requested: readonly string[] = supportedChannels): Channel[] {
  const allowed: unknown[] = preference === null ? [...supportedChannels] : Array.isArray(preference) ? preference : [];
  return supportedChannels.filter((channel) => requested.includes(channel) && allowed.includes(channel));
}

interface Intent extends PayloadIdentity {
  origin: string;
  intentKey: string;
  purpose: DeliveryPurpose;
  templateKey: TemplateName;
  notificationId?: string;
  lockEpisodeUntil?: Date;
  requestDigest?: string;
  requestKeyId?: string;
  suppressed?: boolean;
}

/** All metadata, including a suppressed decision, belongs to the caller's transaction. */
export async function insertIntent(
  tx: DeliveryTransaction,
  input: Intent,
  payload?: { vault: PayloadVault; bytes: Buffer },
): Promise<{ id: string; created: boolean }> {
  const [created] = await tx
    .insert(mail)
    .values({
      id: input.mailId,
      to: input.to,
      subject: '',
      variables: {},
      origin: input.origin,
      intentKey: input.intentKey,
      purpose: input.purpose,
      templateKey: input.templateKey,
      recipientUserId: input.recipientUserId,
      recoveryId: input.recoveryId,
      expectedEpoch: input.expectedEpoch,
      notificationId: input.notificationId,
      lockEpisodeUntil: input.lockEpisodeUntil,
      requestKeyId: input.requestKeyId,
      requestDigest: input.requestDigest,
      state: input.suppressed ? 'suppressed' : 'queued',
      cycle: 1,
      expiresAt: input.expiresAt,
      terminalAt: input.suppressed ? sql`clock_timestamp()` : null,
      reasonCode: input.suppressed ? 'policy_disabled' : null,
    })
    .onConflictDoNothing()
    .returning({ id: mail.id });
  if (!created) {
    const [existing] = await tx
      .select({ id: mail.id })
      .from(mail)
      .where(and(eq(mail.origin, input.origin), eq(mail.intentKey, input.intentKey)));
    if (!existing) throw new Error('delivery.intent_conflict');
    return { id: existing.id, created: false };
  }
  if (!input.suppressed) {
    if (payload) {
      const result = await tx.execute<{ sequence: string }>(
        sql`SELECT nextval('public.mail_payload_nonce_seq')::text AS sequence`,
      );
      const sealed = payload.vault.seal(input, payload.bytes, BigInt(result.rows[0].sequence));
      await tx.insert(mailPayload).values({ mailId: input.mailId, expiresAt: input.expiresAt, ...sealed });
    }
    await tx.insert(deliveryOutbox).values({ mailId: input.mailId, cycle: 1 });
  }
  return { id: created.id, created: true };
}

export async function recordAuthMail(
  tx: DeliveryTransaction,
  input: AuthMailIntentInput,
  vault: PayloadVault,
): Promise<void> {
  const common = {
    mailId: randomUUID(),
    origin: 'auth',
    purpose: input.purpose,
    recipientUserId: input.userId,
    to: input.to,
    expectedEpoch: input.expectedEpoch,
  };
  if (input.purpose === 'lock_alert') {
    await insertIntent(tx, {
      ...common,
      intentKey: 'lock/' + input.userId + '/' + input.lockedUntil.toISOString(),
      templateKey: 'notification',
      recoveryId: null,
      expiresAt: input.lockedUntil,
      lockEpisodeUntil: input.lockedUntil,
    });
    return;
  }
  const bytes = Buffer.from(input.token);
  try {
    await insertIntent(
      tx,
      {
        ...common,
        intentKey: 'recovery/' + input.recoveryId,
        templateKey: 'reset-password',
        recoveryId: input.recoveryId,
        expiresAt: input.expiresAt,
      },
      { vault, bytes },
    );
  } finally {
    bytes.fill(0);
  }
}

/** Credential invalidation must also render any durable secret-bearing copy inaccessible in the same commit. */
export async function purgeRecoveryPayloads(
  tx: DeliveryTransaction,
  userId: string,
  recoveryId?: string,
): Promise<void> {
  const affected = tx
    .select({ id: mail.id })
    .from(mail)
    .where(
      and(
        eq(mail.recipientUserId, userId),
        recoveryId
          ? and(inArray(mail.purpose, ['recovery_user', 'recovery_admin']), eq(mail.recoveryId, recoveryId))
          : or(inArray(mail.purpose, ['recovery_user', 'recovery_admin']), eq(mail.origin, 'magic_link')),
      ),
    );
  await tx.delete(mailPayload).where(inArray(mailPayload.mailId, affected));
}

export interface NotificationInput {
  userId: string;
  operationId: string;
  title: string;
  content: string;
  type: NonNullable<typeof notification.$inferInsert.type>;
  channels?: readonly string[];
  metadata?: Record<string, unknown>;
}
export interface NotificationDecision {
  ids: string[];
  skipped: string[];
}

export async function recordNotification(
  tx: DeliveryTransaction,
  input: NotificationInput,
  purpose: 'welcome' | 'notice_optional' = 'notice_optional',
): Promise<NotificationDecision> {
  if (!uuidPattern.test(input.operationId)) throw new Error('delivery.invalid_operation');
  const [account] = await tx
    .select({
      id: user.id,
      email: user.email,
      notificationChannels: user.notificationChannels,
      tokenVersion: user.tokenVersion,
    })
    .from(user)
    .where(and(eq(user.id, input.userId), isNull(user.deletedAt)))
    .for('update');
  if (!account) throw new Error('user.notFound');
  const prior = await tx
    .select({
      id: notification.id,
      userId: notification.userId,
      channel: notification.channel,
      state: notification.state,
    })
    .from(notification)
    .where(eq(notification.operationId, input.operationId));
  const requested = [...new Set(input.channels ?? supportedChannels)];
  if (prior.length) {
    if (prior.some((row) => row.userId !== input.userId)) throw new Error('delivery.intent_conflict');
    const chosen = prior.filter((row) => row.state === 'visible' || row.state === 'linked');
    return {
      ids: chosen.map((row) => row.id),
      skipped: requested.filter((channel) => !chosen.some((row) => row.channel === channel)),
    };
  }
  const channels = channelsFor(account.notificationChannels, requested);
  if (!channels.length) {
    await tx.insert(notification).values({
      userId: account.id,
      operationId: input.operationId,
      title: '',
      content: '',
      type: input.type,
      channel: 'in_app',
      policyClass: 'optional',
      state: 'suppressed',
      terminalAt: sql`clock_timestamp()`,
    });
  }
  const ids: string[] = [];
  for (const channel of channels) {
    const id = randomUUID();
    await tx.insert(notification).values({
      id,
      operationId: input.operationId,
      userId: account.id,
      title: input.title,
      content: input.content,
      type: input.type,
      channel,
      policyClass: 'optional',
      state: channel === 'email' ? 'linked' : 'visible',
      metadata: input.metadata,
    });
    ids.push(id);
    if (channel === 'email')
      await insertIntent(tx, {
        mailId: randomUUID(),
        origin: 'notification',
        intentKey: input.operationId,
        notificationId: id,
        purpose,
        templateKey: purpose === 'welcome' ? 'welcome' : 'notification',
        recipientUserId: account.id,
        to: account.email,
        recoveryId: null,
        expectedEpoch: account.tokenVersion,
        expiresAt: new Date(Date.now() + 86_400_000),
      });
  }
  return { ids, skipped: requested.filter((channel) => !channels.some((candidate) => candidate === channel)) };
}
