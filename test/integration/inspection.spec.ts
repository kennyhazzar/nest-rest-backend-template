import { randomUUID, randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { collectSnapshot } from '@/operations/snapshot';
import { assertOwnedDatabase, parseTestDsn } from '../infrastructure/ownership.cjs';
import { policies } from '../infrastructure/pg-grants.cjs';
import { truncateAll } from '../setup/database';

it('observes delayed, orphaned and uncertain deliveries with the snapshot column grants only', async () => {
  await truncateAll();
  const dsn = parseTestDsn();
  const db = new Client({ ...dsn, connectionTimeoutMillis: 5000, query_timeout: 15000 });
  const suffix = randomBytes(6).toString('hex');
  const snapshot = 'snap_' + suffix,
    recovery = 'restore_' + suffix;
  const roles = { snapshot, recovery, database: dsn.database };
  await db.connect();
  try {
    await assertOwnedDatabase(db, dsn);
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      await db.query('CREATE ROLE ' + snapshot + ' NOLOGIN; CREATE ROLE ' + recovery + ' NOLOGIN');
      for (const sql of [policies.bounds, policies.inspections]) {
        await db.query(
          sql.replace(/:"(snapshot|recovery|database)"/g, (_, name: keyof typeof roles) => '"' + roles[name] + '"'),
        );
      }
      const create = async (state: string, terminal = false) => {
        const id = randomUUID();
        await db.query(
          `INSERT INTO public.mail(id,"to",origin,"intentKey",purpose,cycle,state,"createdAt","expiresAt","terminalAt")
          VALUES($1,'example@example.invalid','auth',$2,'lock_alert',1,$3,now()-interval '2 minutes',
            now()+interval '10 minutes',CASE WHEN $4::boolean THEN now() END)`,
          [id, randomUUID(), state, terminal],
        );
        return id;
      };
      const due = await create('queued'),
        delayed = await create('retry_wait');
      await create('queued');
      await db.query(
        `INSERT INTO public.delivery_outbox ("mailId",cycle,state,"nextCheckAt","publishedAt") VALUES
        ($1,1,'ready',now()-interval '65 seconds',NULL),($2,1,'published',now()+interval '10 seconds',now()-interval '90 seconds')`,
        [due, delayed],
      );
      for (const [outcome, action, cycle] of [
        ['smtp_partial', 'close_case', 1],
        ['smtp_partial', 'close_case', 2],
        ['outcome_unknown', 'rearm_publication', 1],
        ['outcome_unknown', 'replace_proven_unsent', 1],
      ] as const) {
        const id = await create(outcome, true);
        await db.query(
          `INSERT INTO public.mail_attempt("mailId",cycle,"workerIncarnation","preparingAt","finishedAt",outcome)
          VALUES ($1,1,$2,now()-interval '60 seconds',now()-interval '40 seconds',$3)`,
          [id, randomUUID(), outcome],
        );
        const replacement = action === 'replace_proven_unsent';
        await db.query(
          `INSERT INTO public.mail_operator_action("requestId","mailRef","expectedCycle","actorId","requestKeyId",
          "requestDigest",action,reason,"evidenceRef","duplicateRiskAcknowledged","replacementMailRef")
          VALUES($1,$2,$3,'owner','key',$4,$5,'fixture',$6,$7,$8)`,
          [
            randomUUID(),
            id,
            cycle,
            '0'.repeat(64),
            action,
            randomUUID(),
            replacement,
            replacement ? randomUUID() : null,
          ],
        );
      }
      await db.query('SET LOCAL ROLE ' + snapshot);
      const { report, privateSample } = await collectSnapshot(db);
      expect(report.counters).toMatchObject({
        dueCount: 1,
        overdueMs: 65000,
        publishedCount: 1,
        publishedAgeMs: 90000,
        invalidPublications: 1,
        oldestIntentMs: 120000,
        openUnknown: 1,
        openPartial: 1,
        unknown5m: 2,
        partial5m: 2,
        oldestCaseMs: 40000,
        caseCount: 4,
        lockouts5m: 7,
      });
      expect(privateSample.cases.filter((c) => c.resolved)).toHaveLength(2);
      await expect(db.query('SELECT "to" FROM public.mail LIMIT 0')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await db.query('ROLLBACK');
    }
  } finally {
    await db.end();
  }
});
