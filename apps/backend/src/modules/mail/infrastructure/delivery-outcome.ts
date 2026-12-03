import type { EmailFailureCode, EmailSendResult } from '../application/ports/email-provider';
import { uuidPattern } from '@libs/delivery/intent';

export interface MailJob {
  v: 1;
  eventId: string;
  generation: number;
}
export function mailJob(value: unknown): MailJob | null {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return null;
  const props = Object.getOwnPropertyDescriptors(value);
  if (
    Reflect.ownKeys(value).length !== 3 ||
    !['eventId', 'generation', 'v'].every((k) => props[k] && 'value' in props[k])
  )
    return null;
  const { v, eventId, generation } = value as MailJob;
  return v === 1 &&
    typeof eventId === 'string' &&
    uuidPattern.test(eventId) &&
    Number.isSafeInteger(generation) &&
    generation > 0
    ? { v, eventId, generation }
    : null;
}
export function jobId(eventId: string, generation: number): string {
  return 'm3-' + eventId + '-' + generation;
}
export const retryDelaysMs = [30_000, 120_000, 600_000, 1_800_000] as const;
export type DecisionState =
  | 'retry_wait'
  | 'smtp_accepted'
  | 'smtp_partial'
  | 'outcome_unknown'
  | 'failed_permanent'
  | 'failed_exhausted'
  | 'suppressed'
  | 'expired';
export interface Decision {
  state: DecisionState;
  reason: string;
  accepted?: number;
  rejected?: number;
}
const codes: readonly EmailFailureCode[] = [
  'invalid_message',
  'unsupported_idempotency',
  'cancelled',
  'shutdown',
  'timeout',
  'unavailable',
  'authentication',
  'provider_rejected',
  'connection_lost',
  'provider_error',
];

export function classify(result: EmailSendResult, recipient: string): Decision {
  if (result.outcome === 'accepted') {
    const accepted = result.accepted.length,
      rejected = result.rejected.length;
    if (accepted && rejected) return { state: 'smtp_partial', reason: 'partial_acceptance', accepted, rejected };
    if (accepted === 1 && result.accepted[0] === recipient && rejected === 0)
      return { state: 'smtp_accepted', reason: 'smtp_accepted', accepted, rejected };
    return { state: 'outcome_unknown', reason: 'unexpected_receipt', accepted, rejected };
  }
  const reason = codes.includes(result.code) ? result.code : 'unknown_code';
  if (result.outcome === 'rejected' && result.kind === 'temporary') return { state: 'retry_wait', reason };
  if (result.outcome === 'rejected' && result.kind === 'permanent') return { state: 'failed_permanent', reason };
  return { state: 'outcome_unknown', reason };
}
