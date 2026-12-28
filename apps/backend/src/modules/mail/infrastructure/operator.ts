import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { mail, mailAttempt, deliveryOutbox, mailOperatorAction } from '@libs/database/delivery.schema';
import { lockIncomingEmail, recordNotification, uuidPattern, type DeliveryTransaction } from '@libs/delivery/intent';
import { PayloadVault, canonicalJson } from '@libs/delivery/payload-vault';
import { dbNow, lockMailAuthority, ineligible } from './mail-delivery.store';
import { writeDirectMail } from './mail-submission.drizzle';
import { MailTemplateType } from '../domain/enums/mail-template-type.enum';

export class OperatorError extends Error {}
function deny(code: string): never {
  throw new OperatorError('delivery.' + code);
}
type Action = 'close_case' | 'rearm_publication' | 'replace_proven_unsent';
export interface OperatorRequest {
  requestId: string;
  mailRef: string;
  expectedCycle: number;
  action: Action;
  expectedGeneration?: number;
  evidenceRef?: string;
  stoppedWorker?: string;
  duplicateRiskAcknowledged?: true;
  proof?: 'provider_confirmed_nonacceptance';
  direct?: { subject: string; context: Record<string, unknown> };
}
function closedKeys(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every((key) => allowed.includes(key))
  );
}
const uuid = (value: unknown): value is string => typeof value === 'string' && uuidPattern.test(value);
export function parseOperatorRequest(input: unknown): OperatorRequest {
  const common = ['requestId', 'mailRef', 'expectedCycle', 'action'];
  if (!input || typeof input !== 'object' || !('action' in input)) return deny('invalid_operator_request');
  const value = input as Record<string, unknown>;
  const extra =
    value.action === 'rearm_publication'
      ? ['expectedGeneration']
      : value.action === 'replace_proven_unsent'
        ? ['evidenceRef', 'stoppedWorker', 'duplicateRiskAcknowledged', 'proof', 'direct']
        : [];
  if (
    !closedKeys(value, [...common, ...extra]) ||
    !uuid(value.requestId) ||
    !uuid(value.mailRef) ||
    !Number.isSafeInteger(value.expectedCycle) ||
    Number(value.expectedCycle) < 0 ||
    typeof value.action !== 'string' ||
    !['close_case', 'rearm_publication', 'replace_proven_unsent'].includes(value.action)
  )
    return deny('invalid_operator_request');
  if (
    value.action === 'rearm_publication' &&
    (!Number.isSafeInteger(value.expectedGeneration) || Number(value.expectedGeneration) < 0)
  )
    return deny('invalid_operator_request');
  if (
    value.action === 'replace_proven_unsent' &&
    (!uuid(value.evidenceRef) ||
      !uuid(value.stoppedWorker) ||
      value.proof !== 'provider_confirmed_nonacceptance' ||
      value.duplicateRiskAcknowledged !== true ||
      (value.direct !== undefined &&
        (!closedKeys(value.direct, ['subject', 'context']) ||
          typeof value.direct.subject !== 'string' ||
          !value.direct.context ||
          typeof value.direct.context !== 'object' ||
          Array.isArray(value.direct.context))))
  )
    return deny('invalid_operator_request');
  return value as unknown as OperatorRequest;
}

export async function operatorLogin(
  tx: Pick<DeliveryTransaction, 'execute'>,
  serviceAccount: string,
  expectedActor: string,
): Promise<string> {
  const { rows } = await tx.execute<{ actor: string }>(sql`
  SELECT member.rolname AS actor FROM pg_catalog.pg_roles member
  JOIN pg_catalog.pg_roles privileges ON privileges.rolname='m3_delivery_operator' AND NOT privileges.rolcanlogin
  WHERE member.rolname=session_user AND current_user=session_user AND member.rolcanlogin AND NOT member.rolsuper
    AND member.rolname <> ${serviceAccount} AND pg_catalog.pg_has_role(member.oid,privileges.oid,'MEMBER')`);
  if (!rows[0] || rows[0].actor !== expectedActor) return deny('operator_forbidden');
  return rows[0].actor;
}

function reason(action: Action): string {
  return {
    close_case: 'reviewed_no_send',
    rearm_publication: 'publication_repaired',
    replace_proven_unsent: 'provider_confirmed_nonacceptance',
  }[action];
}
export async function applyOperatorRequest(
  db: NodePgDatabase,
  serviceAccount: string,
  expectedActor: string,
  vault: PayloadVault,
  input: unknown,
): Promise<{ requestId: string; replacementMailRef: string | null }> {
  const request = parseOperatorRequest(input);
  const normalized = canonicalJson(request);
  return db.transaction(async (tx) => {
    const actor = await operatorLogin(tx, serviceAccount, expectedActor);
    // Serialize equal request IDs even when they reference different mails.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${request.requestId}::text, 78334))`);
    const [prior] = await tx
      .select()
      .from(mailOperatorAction)
      .where(eq(mailOperatorAction.requestId, request.requestId));
    if (prior) {
      if (
        prior.actorId !== actor ||
        !vault.hasKey(prior.requestKeyId) ||
        prior.requestDigest !== vault.fingerprint(prior.requestKeyId, request.requestId, normalized, 'operator')
      )
        return deny('operator_request_conflict');
      return { requestId: prior.requestId, replacementMailRef: prior.replacementMailRef };
    }
    const [binding] = await tx.select().from(mail).where(eq(mail.id, request.mailRef));
    if (!binding) return deny('operator_stale');
    if (request.action === 'replace_proven_unsent' && binding.origin === 'direct')
      await lockIncomingEmail(tx, binding.to);
    const guards = await lockMailAuthority(tx, binding);
    const [current] = await tx.select().from(mail).where(eq(mail.id, request.mailRef)).for('update');
    if (!current || current.cycle !== request.expectedCycle) return deny('operator_stale');
    const [attempt] = await tx
      .select()
      .from(mailAttempt)
      .where(and(eq(mailAttempt.mailId, current.id), eq(mailAttempt.cycle, current.cycle)))
      .for('update');
    let replacementMailRef: string | null = null;
    if (request.action === 'close_case') {
      if (!current.terminalAt) return deny('operator_stale');
    } else {
      guards.now = await dbNow(tx);
      if (ineligible(current, guards)) return deny('operator_ineligible');
      if (request.action === 'rearm_publication') {
        const [event] = await tx
          .select()
          .from(deliveryOutbox)
          .where(and(eq(deliveryOutbox.mailId, current.id), eq(deliveryOutbox.cycle, current.cycle)))
          .for('update');
        if (
          !['queued', 'retry_wait'].includes(current.state) ||
          attempt ||
          !event ||
          event.state !== 'parked' ||
          event.generation !== request.expectedGeneration
        )
          return deny('operator_stale');
        await tx
          .update(deliveryOutbox)
          .set({
            state: 'ready',
            generation: event.generation + 1,
            publishCount: 0,
            nextCheckAt: guards.now,
            reasonCode: 'operator_rearmed',
          })
          .where(eq(deliveryOutbox.id, event.id));
      } else {
        // One recipient is supported; contradictory partial acceptance never proves nonacceptance for that address.
        if (
          !['failed_exhausted', 'failed_permanent', 'outcome_unknown'].includes(current.state) ||
          !attempt?.finishedAt ||
          attempt.workerIncarnation !== request.stoppedWorker
        )
          return deny('operator_ineligible');
        const [replaced] = await tx
          .select({ id: mailOperatorAction.requestId })
          .from(mailOperatorAction)
          .where(
            and(
              eq(mailOperatorAction.mailRef, current.id),
              eq(mailOperatorAction.expectedCycle, current.cycle),
              eq(mailOperatorAction.action, 'replace_proven_unsent'),
            ),
          );
        if (replaced) return deny('operator_already_replaced');
        if (
          current.origin === 'notification' &&
          (current.purpose === 'welcome' || current.purpose === 'notice_optional') &&
          guards.notice &&
          !request.direct
        ) {
          const n = guards.notice;
          const operationId = randomUUID();
          await recordNotification(
            tx,
            {
              operationId,
              userId: n.userId,
              channels: ['email'],
              title: n.title,
              content: n.content,
              type: n.type ?? 'INFO',
            },
            current.purpose,
          );
          const [fresh] = await tx
            .select({ id: mail.id })
            .from(mail)
            .where(and(eq(mail.origin, 'notification'), eq(mail.intentKey, operationId)));
          if (!fresh) return deny('operator_ineligible');
          replacementMailRef = fresh.id;
        } else if (
          current.origin === 'direct' &&
          current.purpose === 'direct' &&
          current.templateKey &&
          request.direct
        ) {
          replacementMailRef = await writeDirectMail(tx, vault, {
            operationId: randomUUID(),
            to: current.to,
            template: current.templateKey as MailTemplateType,
            ...request.direct,
          });
        } else return deny('fresh_business_issuance_required');
      }
    }
    await tx.insert(mailOperatorAction).values({
      requestId: request.requestId,
      mailRef: current.id,
      replacementMailRef,
      expectedCycle: current.cycle,
      actorId: actor,
      action: request.action,
      reason: reason(request.action),
      evidenceRef: request.evidenceRef,
      duplicateRiskAcknowledged: request.duplicateRiskAcknowledged ?? false,
      requestKeyId: vault.activeKeyId,
      requestDigest: vault.fingerprint(vault.activeKeyId, request.requestId, normalized, 'operator'),
    });
    return { requestId: request.requestId, replacementMailRef };
  });
}
