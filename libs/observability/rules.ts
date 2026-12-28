import { isInstant, isUuid } from './events';
import { type Measurements, percentile99 } from './measurements';

export type PrivateCase = {
  attempt_id: string;
  kind: 'outcome_unknown' | 'smtp_partial';
  finished_at: string;
  resolved: boolean;
};
type Report = { sampleId: string; observedAt: string; counters: { caseCount: number } };
export type CaseSummary = { newCases: number; open: number; oldestMs: number; historyGap: boolean };

/** Join the two channels only after successful inspector exit. Persist ledger outside
 * the inspected database. Only the aggregate summary may leave the collector. */
export function reconcileCases(
  previous: readonly PrivateCase[],
  report: Report,
  sample: { v: number; sampleId: string; cases: PrivateCase[] },
) {
  const failed = () => new Error('CASE_SAMPLE_INCOMPLETE');
  if (
    !isUuid(report.sampleId) ||
    sample.sampleId !== report.sampleId ||
    sample.v !== 1 ||
    !isInstant(report.observedAt) ||
    !Array.isArray(sample.cases) ||
    sample.cases.length > 10000 ||
    sample.cases.length !== report.counters.caseCount ||
    Object.keys(sample).length !== 3
  )
    throw failed();
  const now = Date.parse(report.observedAt);
  const old = new Map(previous.map((c) => [c.attempt_id, c]));
  const ledger = new Map<string, PrivateCase>();
  const summary: CaseSummary = { newCases: 0, open: 0, oldestMs: 0, historyGap: false };
  for (const entry of sample.cases) {
    const { attempt_id, kind, finished_at, resolved } = entry;
    const prior = old.get(attempt_id);
    if (
      !isUuid(attempt_id) ||
      !isInstant(finished_at) ||
      Date.parse(finished_at) > now ||
      (kind !== 'outcome_unknown' && kind !== 'smtp_partial') ||
      typeof resolved !== 'boolean' ||
      Object.keys(entry).length !== 4 ||
      ledger.has(attempt_id) ||
      (prior && (prior.finished_at !== finished_at || prior.kind !== kind))
    )
      throw failed();
    if (!prior && !resolved) summary.newCases++;
    ledger.set(attempt_id, { attempt_id, kind, finished_at, resolved: resolved || prior?.resolved === true });
  }
  for (const prior of previous) {
    if (!prior.resolved && !ledger.has(prior.attempt_id)) {
      summary.historyGap = true;
      ledger.set(prior.attempt_id, prior);
    }
  }
  for (const row of ledger.values()) {
    if (!row.resolved) {
      summary.open++;
      summary.oldestMs = Math.max(summary.oldestMs, now - Date.parse(row.finished_at));
    }
  }
  return { ledger: [...ledger.values()], summary };
}

const instructions = {
  OBS_GAP: 'CHECK_SOURCES',
  AUTH_IO: 'CHECK_AUTH_DEPENDENCIES',
  AUTH_LATENCY: 'CHECK_AUTH_CAPACITY',
  AUTH_PROTECTION: 'CHECK_AUTH_QUOTA',
  DELIVERY_LAG: 'CHECK_PUBLISHER_CONSUMER',
  SMTP_CASE: 'RECONCILE_SMTP',
  STOP_FAILED: 'CHECK_RESTART',
} as const;
export type Rule = keyof typeof instructions;
export type Alert = {
  rule: Rule;
  severity: 'warning' | 'critical';
  state: 'firing' | 'resolved';
  incident_id: string;
  revision: number;
  count: number;
  age_seconds: number;
  runbook_code: (typeof instructions)[Rule];
};

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
export function isAlert(value: unknown): value is Alert {
  if (!value || typeof value !== 'object' || Reflect.ownKeys(value).length !== 8) return false;
  const item = value as Partial<Alert>;
  return (
    typeof item.rule === 'string' &&
    Object.hasOwn(instructions, item.rule) &&
    item.runbook_code === instructions[item.rule] &&
    (item.severity === 'warning' || item.severity === 'critical') &&
    (item.state === 'firing' || item.state === 'resolved') &&
    isUuid(item.incident_id) &&
    count(item.revision) &&
    item.revision > 0 &&
    count(item.count) &&
    count(item.age_seconds)
  );
}

type Publication = {
  overdueMs: number;
  publishedAgeMs: number;
  parkedCount: number;
  invalidPublications: number;
  expiredLeases: number;
  expiredPreparing: number;
  expiredDispatching: number;
};
type Evidence = {
  rule: Rule;
  condition: 'missing' | 'healthy' | 'breach' | 'urgent';
  count: number;
  ageMs?: number;
  verified?: boolean;
  needsReview?: boolean;
  escalate?: boolean;
  changed?: boolean;
};

export function observation(gap: boolean, silenceMs: number, failedSnapshots: number, reconciled: boolean): Evidence {
  return {
    rule: 'OBS_GAP',
    condition: gap || silenceMs >= 45000 || failedSnapshots >= 2 ? 'urgent' : 'healthy',
    count: Number(gap) + Number(silenceMs >= 45000) + failedSnapshots,
    ageMs: silenceMs,
    needsReview: true,
    verified: reconciled,
  };
}
export function authentication(auth: Measurements['auth'], verified = false): Evidence {
  const urgent = auth.rejected + auth.unknown;
  const bad = auth.technical >= 3 && auth.technical * 20 >= auth.calls;
  return {
    rule: 'AUTH_IO',
    condition: urgent
      ? 'urgent'
      : auth.calls < 10 && !verified
        ? 'missing'
        : bad && auth.calls >= 10
          ? 'breach'
          : 'healthy',
    count: urgent + auth.technical,
    needsReview: auth.unknown > 0,
    verified,
  };
}
export function latency(auth: Measurements['auth']): Evidence {
  const p99 = percentile99(auth.durations);
  return {
    rule: 'AUTH_LATENCY',
    condition: auth.calls < 100 || p99 === undefined ? 'missing' : p99 > 2500 ? 'breach' : 'healthy',
    count: auth.calls,
  };
}
export function protection(
  auth: Measurements['auth'],
  lockouts5m: number | undefined,
  quotaAvailable: boolean,
): Evidence {
  return {
    rule: 'AUTH_PROTECTION',
    condition: auth.quotaUnavailable
      ? 'urgent'
      : auth.blocked >= 10 || (lockouts5m ?? 0) >= 3
        ? 'breach'
        : lockouts5m === undefined
          ? 'missing'
          : 'healthy',
    count: auth.quotaUnavailable + auth.blocked + (lockouts5m ?? 0),
    verified: quotaAvailable,
    needsReview: true,
  };
}
export function delivery(source: Publication | undefined, tickAgeMs: number | undefined, enabled: boolean): Evidence {
  if (!source) return { rule: 'DELIVERY_LAG', condition: 'missing', count: 0 };
  const integrity = source.parkedCount + source.invalidPublications;
  const late =
    source.expiredLeases +
    source.expiredPreparing +
    source.expiredDispatching +
    Number(source.overdueMs > 30000) +
    Number(source.publishedAgeMs > 120000) +
    Number(enabled && tickAgeMs !== undefined && tickAgeMs > 30000);
  return {
    rule: 'DELIVERY_LAG',
    condition: integrity ? 'urgent' : late ? 'breach' : enabled && tickAgeMs === undefined ? 'missing' : 'healthy',
    count: late + integrity,
    ageMs: Math.max(source.overdueMs, source.publishedAgeMs, enabled ? (tickAgeMs ?? 0) : 0),
  };
}
export function smtp(summary: CaseSummary | undefined): Evidence {
  if (!summary) return { rule: 'SMTP_CASE', condition: 'missing', count: 0 };
  return {
    rule: 'SMTP_CASE',
    condition: summary.open ? 'breach' : summary.historyGap ? 'missing' : 'healthy',
    count: summary.open,
    ageMs: summary.oldestMs,
    changed: summary.newCases > 0,
    escalate: summary.oldestMs >= 300000,
  };
}
export function shutdown(failed: boolean, reviewed: boolean): Evidence {
  return {
    rule: 'STOP_FAILED',
    condition: failed ? 'urgent' : 'healthy',
    count: Number(failed),
    verified: reviewed,
    needsReview: true,
  };
}

export type RuleState = {
  rule: Rule;
  state: 'normal' | 'pending' | 'firing' | 'resolved' | 'data_missing';
  through: number;
  healthy: number;
  review: boolean;
  last?: Alert;
};

/** Advance once per completed window, using a distinct clock per rule. The caller
 * checkpoints state and message atomically before delivery and retries unchanged. */
export function advance(
  prior: RuleState | undefined,
  e: Evidence,
  through: number,
  nextIncident: string,
): { state: RuleState; message?: Alert } {
  const rule = e.rule;
  if (prior && prior.rule !== rule) throw new Error('RULE_MISMATCH');
  if (!count(through) || !count(e.count) || !count(e.ageMs ?? 0)) throw new Error('INVALID_AGGREGATE');
  if (prior && prior.through >= through) return { state: prior };
  const state: RuleState = { rule, state: 'normal', healthy: 0, review: false, ...prior, through };
  const current = prior?.last?.state === 'firing' ? prior.last : undefined;
  const transition = (phase: Alert['state'], severity: Alert['severity']) => {
    if (!current && prior?.last?.incident_id === nextIncident) throw new Error('INCIDENT_ID_REUSE');
    const message: Alert = {
      rule,
      severity,
      state: phase,
      incident_id: current?.incident_id ?? nextIncident,
      revision: (current?.revision ?? 0) + 1,
      count: e.count,
      age_seconds: Math.floor((e.ageMs ?? 0) / 1000),
      runbook_code: instructions[rule],
    };
    if (!isAlert(message)) throw new Error('INVALID_ALERT');
    state.last = message;
    state.state = phase;
    return { state, message };
  };
  if (e.condition === 'missing') {
    state.state = current ? 'firing' : 'data_missing';
    state.healthy = 0;
    return { state };
  }
  if (e.condition === 'healthy') {
    if (!current) {
      state.state = 'normal';
      return { state };
    }
    if (e.verified) state.review = false;
    state.healthy = state.review ? 0 : state.healthy + 1;
    const required = rule === 'STOP_FAILED' || rule === 'SMTP_CASE' ? 1 : 2;
    return state.healthy >= required ? transition('resolved', current.severity) : { state };
  }
  state.healthy = 0;
  state.review ||= e.needsReview === true;
  if (
    !current &&
    e.condition === 'breach' &&
    (rule === 'AUTH_LATENCY' || rule === 'DELIVERY_LAG') &&
    prior?.state !== 'pending'
  ) {
    state.state = 'pending';
    return { state };
  }
  const critical = e.escalate || e.condition === 'urgent' || current?.severity === 'critical';
  const severity = critical ? 'critical' : 'warning';
  if (current && current.severity === severity && !e.changed) return { state };
  return transition('firing', severity);
}
