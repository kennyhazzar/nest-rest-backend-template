import { randomUUID } from 'node:crypto';
import * as rules from '@libs/observability/rules';
import { Measurements, observationMissing, percentile99, type Cursor } from '@libs/observability/measurements';
import { type WireEvent } from '@libs/observability/events';
import { verifyDelivery } from '../infrastructure/operational-signals.cjs';

const boot_id = randomUUID();
const other = randomUUID();
const now = Date.now();
const rpc = (seq: number, duration_ms = 5): WireEvent => ({
  v: 1,
  time: new Date(now).toISOString(),
  level: 'info',
  boot_id,
  seq,
  service: 'backend',
  event: 'rpc_complete',
  request_id: randomUUID(),
  call_id: randomUUID(),
  side: 'client',
  outcome: 'success',
  rpc: 'Login',
  code: 'RPC_COMPLETE',
  duration_ms,
});

function windowClock() {
  let at = now;
  let previous: rules.RuleState | undefined;
  return (evidence: Parameters<typeof rules.advance>[1]) => {
    const result = rules.advance(previous, evidence, ++at, randomUUID());
    previous = result.state;
    return result;
  };
}

it('deduplicates replicas and aggregates histogram buckets separately from correlation and server denials', () => {
  const cursors = new Map<string, Cursor>();
  const sample = new Measurements(cursors);
  for (let i = 1; i <= 100; i++) {
    const call = rpc(i, i > 98 ? 2501 : 10);
    sample.accept(call, now);
    sample.accept(call, now);
    sample.accept(
      { ...call, boot_id: other, side: 'server', service: 'auth-service', code: 'ACCOUNT_LOCKED', outcome: 'denied' },
      now,
    );
  }
  expect(sample.auth).toMatchObject({ calls: 100, lockedDenials: 100, technical: 0 });
  expect(sample.gap).toBe(false);
  expect([...sample.series.keys()]).toEqual(['rpc client Login success', 'rpc server Login denied']);
  expect(percentile99(sample.auth.durations)).toBe(5000);
  expect(percentile99([])).toBeUndefined();
  const next = new Measurements(cursors);
  next.accept(rpc(100), now);
  expect(next.auth.calls).toBe(0);
  next.accept(rpc(102), now);
  expect(next.gap).toBe(true);
  const evaluate = windowClock();
  expect(evaluate(rules.latency(sample.auth)).state.state).toBe('pending');
  expect(evaluate(rules.latency(sample.auth)).message?.rule).toBe('AUTH_LATENCY');
  expect(evaluate(rules.latency(next.auth)).state.state).toBe('firing');
  const normal = new Measurements(new Map());
  for (let i = 1; i <= 100; i++) normal.accept(rpc(i, 2500), now);
  expect(evaluate(rules.latency(normal.auth)).message).toBeUndefined();
  expect(evaluate(rules.latency(normal.auth)).message?.state).toBe('resolved');
});

it('treats a quiet replica, dropped events, malformed input, and absent snapshots as distinct evidence', () => {
  const cursors = new Map<string, Cursor>();
  const sample = new Measurements(cursors);
  const base = { v: 1, service: 'backend', time: new Date(now).toISOString(), level: 'info', boot_id };
  const beat = {
    ...base,
    seq: 1,
    event: 'heartbeat',
    code: 'HEARTBEAT',
    accepting: true,
    consumer: 'ready',
    active_count: 0,
    tick_age_ms: 5,
    dropped_count: 1,
  };
  sample.accept(beat, now);
  expect(sample.gap).toBe(true);
  const cursor = cursors.get('backend/' + boot_id);
  expect(observationMissing(cursor, now - 30000, now + 44999)).toBe(false);
  expect(observationMissing(cursor, now - 30000, now + 45000)).toBe(true);
  expect(observationMissing(undefined, now, now + 45000)).toBe(true);
  const second = new Measurements(cursors);
  second.accept({ ...beat, seq: 2 }, now);
  expect(second.gap).toBe(false);
  second.accept({ ...beat, extra: true }, now);
  expect(second.gap).toBe(true);
  const evaluate = windowClock();
  const healthy = rules.observation(false, 0, 0, false);
  expect(evaluate(rules.observation(true, 0, 0, false)).message?.rule).toBe('OBS_GAP');
  for (let i = 0; i < 3; i++) expect(evaluate(healthy).state.state).toBe('firing');
  expect(evaluate(rules.observation(false, 0, 0, true)).state.state).toBe('firing');
  expect(evaluate(healthy).message?.state).toBe('resolved');
  expect(evaluate(rules.observation(false, 0, 2, false)).message?.revision).toBe(1);
});

it('keeps transport failures separate from peer rejection and rotation uncertainty', () => {
  const sample = new Measurements(new Map());
  const evaluate = windowClock();
  for (let i = 1; i <= 9; i++) sample.accept({ ...rpc(i), outcome: i <= 3 ? 'transport_unavailable' : 'success' }, now);
  expect(sample.auth).toMatchObject({ technical: 3, rejected: 0 });
  expect(evaluate(rules.authentication(sample.auth)).state.state).toBe('data_missing');
  sample.accept(rpc(10), now);
  expect(evaluate(rules.authentication(sample.auth)).message?.rule).toBe('AUTH_IO');
  expect(rules.authentication({ ...sample.auth, calls: 61 }).condition).toBe('healthy');
  expect(rules.authentication({ ...sample.auth, calls: 60 }).condition).toBe('breach');
  const sparse = new Measurements(new Map());
  sparse.accept({ ...rpc(1), outcome: 'peer_rejected' }, now);
  expect(rules.authentication(sparse.auth).condition).toBe('urgent');
  sparse.accept({ ...rpc(2), outcome: 'refresh_unknown', rpc: 'RefreshTokens' }, now);
  expect(evaluate(rules.authentication(sparse.auth)).message?.severity).toBe('critical');
  for (let i = 0; i < 3; i++)
    expect(evaluate(rules.authentication({ ...sample.auth, technical: 0 })).state.state).toBe('firing');
  expect(evaluate(rules.authentication({ ...sample.auth, technical: 0 }, true)).state.state).toBe('firing');
  expect(evaluate(rules.authentication({ ...sample.auth, technical: 0 })).message?.state).toBe('resolved');
});

it('counts only 429 responses from the two quota-protected operations and uses the latest SQL window once', () => {
  const sample = new Measurements(new Map());
  const base = { v: 1, service: 'backend', time: new Date(now).toISOString(), level: 'info', boot_id };
  let seq = 0;
  const blocked = (route: string, method = 'POST') =>
    sample.accept(
      {
        ...base,
        seq: ++seq,
        event: 'http_complete',
        code: 'HTTP_COMPLETE',
        status: 429,
        method,
        route,
        request_id: randomUUID(),
        duration_ms: 3,
        outcome: 'quota_blocked',
      },
      now,
    );
  for (let i = 0; i < 9; i++) blocked('/api/v1/auth/login');
  blocked('/api/v1/captcha/challenges');
  blocked('/api/v1/auth/refresh');
  blocked('/api/v1/auth/login', 'GET');
  expect(sample.gap).toBe(false);
  expect(sample.auth.blocked).toBe(9);
  expect(rules.protection(sample.auth, 0, true).condition).toBe('healthy');
  expect(sample.series.has('http POST /api/v1/captcha/challenges 429 quota_blocked')).toBe(true);
  blocked('/api/v1/auth/forgot-password');
  expect(sample.auth.calls).toBe(0);
  expect(sample.auth.blocked).toBe(10);
  expect(rules.protection(sample.auth, 0, true).condition).toBe('breach');
  const previous = new Measurements(new Map());
  expect(rules.protection(previous.auth, 3, true).condition).toBe('breach');
  expect(rules.protection(previous.auth, 2, true).condition).toBe('healthy');
  expect(rules.protection(previous.auth, undefined, true).condition).toBe('missing');
  sample.accept(
    {
      ...base,
      seq: ++seq,
      event: 'quota',
      code: 'AUTH_QUOTA',
      duration_ms: 12,
      outcome: 'quota_unavailable',
      operation: 'forgot',
    },
    now,
  );
  expect(rules.protection(sample.auth, 0, false).condition).toBe('urgent');
});

it('separates tick health and publication integrity and requires two fresh observations', () => {
  const healthy = {
    overdueMs: 30000,
    publishedAgeMs: 120000,
    parkedCount: 0,
    invalidPublications: 0,
    expiredLeases: 0,
    expiredPreparing: 0,
    expiredDispatching: 0,
  };
  const normal = rules.delivery(healthy, 10, true);
  expect(normal.condition).toBe('healthy');
  expect(rules.delivery(healthy, 31000, true).condition).toBe('breach');
  expect(rules.delivery(healthy, undefined, true).condition).toBe('missing');
  expect(rules.delivery(healthy, undefined, false).condition).toBe('healthy');
  for (const key of [
    'overdueMs',
    'publishedAgeMs',
    'expiredLeases',
    'expiredPreparing',
    'expiredDispatching',
  ] as const) {
    const late = rules.delivery({ ...healthy, [key]: healthy[key] + 1 }, 0, true);
    const evaluate = windowClock();
    expect(evaluate(late).state.state).toBe('pending');
    expect(evaluate(late).message?.state).toBe('firing');
    expect(evaluate(normal).message).toBeUndefined();
    expect(evaluate(rules.delivery(undefined, undefined, true)).state.state).toBe('firing');
    expect(evaluate(normal).message).toBeUndefined();
    expect(evaluate(normal).message?.state).toBe('resolved');
  }
  for (const key of ['parkedCount', 'invalidPublications']) {
    expect(windowClock()(rules.delivery({ ...healthy, [key]: 1 }, 0, true)).message?.severity).toBe('critical');
  }
  const sample = new Measurements(new Map());
  const base = { v: 1, service: 'backend', time: new Date(now).toISOString(), level: 'info', boot_id };
  ['TICK_COMPLETED', 'TICK_FAILED', 'ENQUEUE_FAILED', 'KEY_UNAVAILABLE'].forEach((code, i) =>
    sample.accept({ ...base, event: 'worker', seq: i + 1, code, duration_ms: 55 }, now),
  );
  expect(sample.worker).toEqual({ completed: 1, failed: 1, enqueueFailed: 1, keyUnavailable: 1 });
  sample.accept(
    {
      ...base,
      event: 'lifecycle',
      seq: 5,
      code: 'LIFECYCLE',
      phase: 'exit',
      outcome: 'timeout',
      active_count: 1,
      duration_ms: 30000,
      budget_ms: 25000,
      dropped_count: 0,
    },
    now,
  );
  expect(sample.stopFailed).toBe(true);
  const stop = windowClock();
  expect(stop(rules.shutdown(sample.stopFailed, false)).message?.severity).toBe('critical');
  expect(stop(rules.shutdown(false, false)).state.state).toBe('firing');
  expect(stop(rules.shutdown(false, true)).message?.state).toBe('resolved');
});

it('retains unresolved attempts over history gaps and never re-opens a confirmed case after decision expiry', () => {
  const first: rules.PrivateCase = {
    attempt_id: randomUUID(),
    kind: 'smtp_partial',
    finished_at: new Date(now - 4000).toISOString(),
    resolved: false,
  };
  const second: rules.PrivateCase = { ...first, attempt_id: randomUUID(), kind: 'outcome_unknown' };
  const read = (previous: rules.PrivateCase[], cases: rules.PrivateCase[], at = now) => {
    const sampleId = randomUUID();
    return rules.reconcileCases(
      previous,
      { sampleId, observedAt: new Date(at).toISOString(), counters: { caseCount: cases.length } },
      { v: 1, sampleId, cases },
    );
  };
  const evaluate = windowClock();
  const opened = read([], [first, second]);
  const start = evaluate(rules.smtp(opened.summary)).message!;
  expect(start).toMatchObject({ count: 2, severity: 'warning', revision: 1 });
  const gap = read(opened.ledger, [{ ...first, resolved: true }]);
  expect(gap.summary).toMatchObject({ open: 1, newCases: 0, historyGap: true });
  expect(evaluate(rules.smtp(gap.summary)).state.state).toBe('firing');
  const late = read(gap.ledger, [first, second], now + 296000);
  expect(late.summary).toMatchObject({ open: 1, oldestMs: 300000, historyGap: false });
  expect(evaluate(rules.smtp(late.summary)).message).toMatchObject({
    severity: 'critical',
    revision: 2,
    incident_id: start.incident_id,
  });
  const solved = read(late.ledger, [first, { ...second, resolved: true }], now + 300000);
  expect(evaluate(rules.smtp(solved.summary)).message).toMatchObject({
    state: 'resolved',
    revision: 3,
    incident_id: start.incident_id,
  });
  expect(read(solved.ledger, [first, second]).summary.open).toBe(0);
  const newEpisode = evaluate(rules.smtp(opened.summary)).message!;
  expect(newEpisode.incident_id).not.toBe(start.incident_id);
  expect(rules.isAlert(newEpisode)).toBe(true);
  expect(rules.isAlert({ ...newEpisode, attempt_id: first.attempt_id })).toBe(false);
  expect(rules.isAlert({ ...newEpisode, runbook_code: 'CHECK_RESTART' })).toBe(false);
  expect(() => read([], [first, first])).toThrow('CASE_SAMPLE_INCOMPLETE');
  expect(() => read([first], [{ ...first, kind: 'outcome_unknown' }])).toThrow('CASE_SAMPLE_INCOMPLETE');
  expect(() =>
    rules.reconcileCases(
      [],
      { sampleId: boot_id, observedAt: new Date().toISOString(), counters: { caseCount: 1 } },
      { v: 1, sampleId: other, cases: [first] },
    ),
  ).toThrow('CASE_SAMPLE_INCOMPLETE');
  const report = rules.advance(undefined, rules.smtp(opened.summary), now, randomUUID());
  expect(rules.advance(report.state, rules.smtp(opened.summary), now, randomUUID()).message).toBeUndefined();
});

it('acknowledges and resolves an incident over isolated HTTPS despite 503, lost acknowledgement and restart', async () => {
  await verifyDelivery(rules);
}, 30000);
