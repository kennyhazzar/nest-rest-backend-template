import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, statfs } from 'node:fs/promises';
import type { Client } from 'pg';

export type InspectionCase = {
  attempt_id: string;
  kind: 'outcome_unknown' | 'smtp_partial';
  finished_at: string;
  resolved: boolean;
};

type Counts = {
  dueCount: number;
  overdueMs: number;
  publishedCount: number;
  publishedAgeMs: number;
  parkedCount: number;
  expiredLeases: number;
  expiredPreparing: number;
  expiredDispatching: number;
  oldestIntentMs: number;
  invalidPublications: number;
  lockouts5m: number;
  unfinishedAttempts: number;
};

export type SnapshotCounters = Counts & {
  openUnknown: number;
  openPartial: number;
  oldestCaseMs: number;
  unknown5m: number;
  partial5m: number;
  caseCount: number;
};

const snapshotQuery = `
  SELECT transaction_timestamp() AS observed, q.*, m.*,
    (SELECT count(*)::int FROM public.mail_attempt WHERE "finishedAt" IS NULL) AS "unfinishedAttempts"
  FROM (
    SELECT count(*) FILTER(WHERE "nextCheckAt"<=transaction_timestamp() AND state<>'parked')::int AS "dueCount",
      greatest(0,floor(1000*extract(epoch FROM transaction_timestamp() -
        min("nextCheckAt") FILTER(WHERE state<>'parked'))))::float8 AS "overdueMs",
      count(*) FILTER(WHERE state='published')::int AS "publishedCount",
      count(*) FILTER(WHERE state='published' AND "publishedAt" IS NULL)::int AS missing,
      greatest(0,floor(1000*extract(epoch FROM transaction_timestamp() -
        min("publishedAt") FILTER(WHERE state='published'))))::float8 AS "publishedAgeMs",
      count(*) FILTER(WHERE state='parked')::int AS "parkedCount",
      count(*) FILTER(WHERE state='leased' AND "leaseUntil"<=transaction_timestamp())::int AS "expiredLeases"
    FROM public.delivery_outbox WHERE state IN ('ready','leased','published','parked')
  ) q CROSS JOIN (
    SELECT count(*) FILTER(WHERE m.state='preparing' AND m."deadlineAt"<=transaction_timestamp())::int AS "expiredPreparing",
      count(*) FILTER(WHERE m.state='dispatching' AND m."deadlineAt"<=transaction_timestamp())::int AS "expiredDispatching",
      greatest(0,floor(1000*extract(epoch FROM transaction_timestamp() -
        min(m."createdAt") FILTER(WHERE m.state IN ('queued','retry_wait','preparing','dispatching')
          AND m."terminalAt" IS NULL AND m."deletedAt" IS NULL AND m."expiresAt">transaction_timestamp()))))::float8 AS "oldestIntentMs",
      count(*) FILTER(WHERE m.state IN ('queued','retry_wait') AND NOT EXISTS (
        SELECT 1 FROM public.delivery_outbox o WHERE o."mailId"=m.id AND o.cycle=m.cycle
          AND o.state IN ('ready','leased','published','parked')))::int AS "invalidPublications",
      count(*) FILTER(WHERE m.origin='auth' AND m.purpose='lock_alert'
        AND m."createdAt">transaction_timestamp()-interval '5 minutes'
        AND m."createdAt"<=transaction_timestamp())::int AS "lockouts5m"
    FROM public.mail m WHERE m.state IN ('queued','retry_wait','preparing','dispatching')
      OR (m.origin='auth' AND m.purpose='lock_alert' AND m."createdAt">transaction_timestamp()-interval '5 minutes')
  ) m`;

const casesQuery = `
  SELECT a.id AS attempt_id, a.outcome AS kind, a."finishedAt" AS finished_at,
    EXISTS(SELECT 1 FROM public.mail_operator_action d
      WHERE d."mailRef"=a."mailId" AND d."expectedCycle"=a.cycle
        AND (d.action='close_case' OR
          (d.action='replace_proven_unsent' AND a.outcome='outcome_unknown' AND d."replacementMailRef" IS NOT NULL))
    ) AS resolved
  FROM public.mail_attempt a WHERE a.outcome IN ('outcome_unknown','smtp_partial')
  ORDER BY a.id LIMIT 10001`;

export async function collectSnapshot(client: Pick<Client, 'query'>) {
  const {
    rows: [{ observed, missing, ...counts }],
  } = await client.query<Counts & { observed: Date; missing: number }>(snapshotQuery);
  if (missing !== 0 || Object.values(counts).some((n) => typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0))
    throw new Error('SNAPSHOT_INCOMPLETE');
  const { rows } = await client.query<Omit<InspectionCase, 'finished_at'> & { finished_at: Date }>(casesQuery);
  if (rows.length > 10000) throw new Error('SNAPSHOT_OVERFLOW');
  const counters: SnapshotCounters = {
    ...counts,
    openUnknown: 0,
    openPartial: 0,
    oldestCaseMs: 0,
    unknown5m: 0,
    partial5m: 0,
    caseCount: rows.length,
  };
  const cases: InspectionCase[] = rows.map(({ attempt_id, kind, finished_at, resolved }) => {
    const age = observed.getTime() - finished_at.getTime();
    if (!Number.isSafeInteger(age) || age < 0) throw new Error('SNAPSHOT_TIME_INVALID');
    if (age < 300_000) counters[kind === 'smtp_partial' ? 'partial5m' : 'unknown5m']++;
    if (!resolved) {
      counters[kind === 'smtp_partial' ? 'openPartial' : 'openUnknown']++;
      counters.oldestCaseMs = Math.max(counters.oldestCaseMs, age);
    }
    return { attempt_id, kind, finished_at: finished_at.toISOString(), resolved };
  });
  const sampleId = randomUUID();
  return {
    report: { sampleId, observedAt: observed.toISOString(), counters },
    privateSample: { v: 1, sampleId, cases },
  };
}

const directory = '/run/inspection';
const tmpfs = 0x01021994;
export async function publishCases(
  sample: Awaited<ReturnType<typeof collectSnapshot>>['privateSample'],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== 1000 ||
    (stat.mode & 0o7777) !== 0o700 ||
    (await realpath(directory)) !== directory ||
    (await statfs(directory)).type !== tmpfs ||
    (await readdir(directory)).length
  )
    throw new Error('SNAPSHOT_MOUNT_INVALID');
  const file = await open(
    directory + '/cases.json',
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== 1000 || (info.mode & 0o7777) !== 0o600 || info.nlink !== 1)
      throw new Error('SNAPSHOT_OUTPUT_INVALID');
    await file.writeFile(JSON.stringify(sample), { signal });
  } finally {
    await file.close();
  }
}
