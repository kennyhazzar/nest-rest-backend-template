import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import { sql, SQL } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import * as schema from '@/common/drizzle/schema';
import { resolveRetentionPolicy, RetentionPolicy } from './retention-policy';

type Tx = Parameters<Parameters<NodePgDatabase<typeof schema>['transaction']>[0]>[0];
interface Deletion {
  table: string;
  key: string;
  order: SQL;
  eligible: SQL;
  limit?: number;
  relatedLock?: { join: SQL; lock: SQL };
}
const age = (days: number) => sql`CURRENT_TIMESTAMP - ${days}::integer * interval '1 day'`;
const skew = sql`interval '5 minutes'`;
const liveMail = sql`('queued','retry_wait','preparing','dispatching')`;
const noMailChildren = sql`NOT EXISTS (SELECT 1 FROM mail_payload p WHERE p."mailId"=t.id)
  AND NOT EXISTS (SELECT 1 FROM delivery_outbox o WHERE o."mailId"=t.id)
  AND NOT EXISTS (SELECT 1 FROM mail_attempt a WHERE a."mailId"=t.id)`;

/** First lock the parent, then re-read the FK predicates under a fresh READ COMMITTED snapshot. */
async function deleteBatch(tx: Tx, plan: Deletion): Promise<number> {
  const name = sql.identifier(plan.table);
  const key = sql.identifier(plan.key);
  const locked = await tx.execute<{
    id: string;
  }>(sql`SELECT t.${key} AS id FROM ${name} t ${plan.relatedLock?.join ?? sql.empty()}
    WHERE ${plan.eligible} ORDER BY ${plan.order},t.${key} LIMIT ${plan.limit ?? 100}
    FOR UPDATE OF t SKIP LOCKED ${plan.relatedLock?.lock ?? sql.empty()}`);
  if (!locked.rows.length) return 0;
  const ids = sql.join(
    locked.rows.map((r) => sql`${r.id}::uuid`),
    sql`,`,
  );
  const removed = await tx.execute(sql`DELETE FROM ${name} t WHERE t.${key} IN (${ids}) AND (${plan.eligible})`);
  return removed.rowCount ?? 0;
}

function deletionPlans(p: RetentionPolicy): Deletion[] {
  const terminalConfigTime = sql`CASE WHEN t.state='failed' THEN t."failedAt" ELSE coalesce(t."retiredAt",t."createdAt") END`;
  return [
    {
      table: 'mail_payload',
      key: 'mailId',
      order: sql`t."expiresAt"`,
      eligible: sql`t."expiresAt" <= CURRENT_TIMESTAMP OR EXISTS
      (SELECT 1 FROM mail m WHERE m.id=t."mailId" AND (m.state NOT IN ${liveMail} OR
        (m.purpose IN ('recovery_user','recovery_admin') AND NOT EXISTS
          (SELECT 1 FROM password_reset_token r JOIN "user" u ON u.id=r."userId" WHERE r.id=m."recoveryId" AND r."userId"=m."recipientUserId"
           AND r."revokedAt" IS NULL AND NOT r."isUsed" AND r."expiresAt">CURRENT_TIMESTAMP AND u."deletedAt" IS NULL
           AND u.blocked IS NOT TRUE AND u.email=m."to" AND u."tokenVersion"=m."expectedEpoch" AND r."tokenVersion"=u."tokenVersion"))))`,
    },
    {
      table: 'refresh',
      key: 'id',
      order: sql`t."expiresAt"`,
      eligible: sql`t."expiresAt" < ${age(p.refreshHistoryDays)} - ${skew}`,
    },
    {
      table: 'auth_session',
      key: 'id',
      order: sql`t."expiresAt"`,
      eligible: sql`t."expiresAt" < ${age(p.sessionHistoryDays)} - ${skew}
      AND NOT EXISTS (SELECT 1 FROM refresh r WHERE r."sessionId"=t.id)`,
    },
    {
      table: 'password_reset_token',
      key: 'id',
      limit: 50,
      order: sql`t."expiresAt"`,
      eligible: sql`t."expiresAt" < ${age(p.recoveryHistoryDays)}
      AND NOT EXISTS(SELECT 1 FROM mail m LEFT JOIN mail_payload a ON a."mailId"=m.id
        WHERE m."recoveryId"=t.id AND (m.state IN ${liveMail} OR a."mailId" IS NOT NULL))`,
    },
    {
      table: 'magic_link_token',
      key: 'id',
      order: sql`t."expiresAt"`,
      eligible: sql`t."expiresAt" < ${age(p.magicHistoryDays)} AND NOT EXISTS(SELECT 1 FROM mail m LEFT JOIN mail_payload a ON a."mailId"=m.id WHERE m.origin='magic_link' AND m."intentKey"=t.id::text AND (m.state IN ${liveMail} OR a."mailId" IS NOT NULL))`,
    },
    {
      table: 'captcha_proof',
      key: 'id',
      order: sql`t."expiresAt"`,
      eligible: sql`t."expiresAt" < ${age(p.proofHistoryDays)}`,
    },
    {
      table: 'captcha_attempt',
      key: 'id',
      order: sql`t."createdAt"`,
      eligible: sql`EXISTS
      (SELECT 1 FROM captcha_challenge h WHERE h.id=t."challengeId" AND h.status <> 'pending' AND h."expiresAt" < ${age(p.challengeHistoryDays)})`,
    },
    {
      table: 'captcha_challenge',
      key: 'id',
      order: sql`t."expiresAt"`,
      eligible: sql`t.status <> 'pending' AND t."expiresAt" < ${age(p.challengeHistoryDays)}
      AND NOT EXISTS (SELECT 1 FROM captcha_proof c WHERE c."challengeId"=t.id)
      AND NOT EXISTS (SELECT 1 FROM captcha_attempt c WHERE c."challengeId"=t.id)`,
    },
    {
      table: 'captcha_build_slot',
      key: 'id',
      limit: 50,
      order: sql`t."finishedAt"`,
      // Preserve the failed-difficulty guard if an operator is concurrently re-opening its parent.
      relatedLock: {
        join: sql`JOIN captcha_config parent ON parent.id=t."configId"`,
        lock: sql`FOR SHARE OF parent SKIP LOCKED`,
      },
      eligible: sql`t.state IN ('done','cancelled','failed') AND t."finishedAt" < ${age(p.buildHistoryDays)}
      AND NOT EXISTS(SELECT 1 FROM captcha_asset a WHERE a."slotId"=t.id)
      AND (t.state<>'failed' OR EXISTS(SELECT 1 FROM captcha_config c WHERE c.id=t."configId" AND
        (c.state='retired' OR (c.state='failed' AND c."failedAt" < ${age(p.configHistoryDays)}
          AND NOT EXISTS(SELECT 1 FROM captcha_build_slot work WHERE work."configId"=c.id AND work.state IN ('pending','claimed'))))))`,
    },
    {
      table: 'captcha_config',
      key: 'id',
      order: terminalConfigTime,
      eligible: sql`t.state IN ('retired','failed') AND ${terminalConfigTime} < ${age(p.configHistoryDays)}
      AND NOT EXISTS(SELECT 1 FROM captcha_asset a WHERE a."configId"=t.id) AND NOT EXISTS(SELECT 1 FROM captcha_build_slot b WHERE b."configId"=t.id)`,
    },
    {
      table: 'delivery_outbox',
      key: 'id',
      order: sql`t."closedAt"`,
      eligible: sql`t.state IN ('consumed','closed') AND t."closedAt" < ${age(p.outboxHistoryDays)}
      AND EXISTS(SELECT 1 FROM mail m WHERE m.id=t."mailId" AND (m.state NOT IN ${liveMail} OR t.cycle<m.cycle))
      AND NOT EXISTS(SELECT 1 FROM mail_attempt a WHERE a."mailId"=t."mailId" AND a.cycle=t.cycle AND a."finishedAt" IS NULL)`,
    },
    {
      table: 'mail_attempt',
      key: 'id',
      order: sql`t."finishedAt"`,
      eligible: sql`t."finishedAt" < ${age(p.attemptHistoryDays)}
      AND (t.outcome IS NULL OR t.outcome NOT IN ('outcome_unknown','smtp_partial') OR t."finishedAt" < ${age(p.mailHistoryDays)})
      AND EXISTS (SELECT 1 FROM mail m WHERE m.id=t."mailId" AND (m.state NOT IN ${liveMail} OR t.cycle<m.cycle))`,
    },
    {
      table: 'mail',
      key: 'id',
      order: sql`t."terminalAt"`,
      eligible: sql`t.state NOT IN ${liveMail} AND t."notificationId" IS NULL AND t."terminalAt" < ${age(p.mailHistoryDays)} AND ${noMailChildren}`,
    },
    {
      table: 'notification',
      key: 'id',
      order: sql`t."deletedAt"`,
      eligible: sql`t.channel='in_app' AND t."deletedAt" < ${age(p.notificationDeletedDays)}`,
    },
    {
      table: 'notification',
      key: 'id',
      order: sql`t."updatedAt"`,
      eligible: sql`t.channel='in_app' AND t."isRead" IS TRUE AND t."updatedAt" < ${age(p.notificationReadDays)}`,
    },
    {
      table: 'notification',
      key: 'id',
      order: sql`t."createdAt"`,
      eligible: sql`t.channel='in_app' AND t."createdAt" < ${age(p.notificationUnreadDays)}`,
    },
    {
      table: 'notification',
      key: 'id',
      order: sql`t."terminalAt"`,
      eligible: sql`t.channel <> 'in_app' AND t.state IN ('legacy_hold','legacy_reported') AND t."terminalAt" < ${age(p.mailHistoryDays)}
       AND NOT EXISTS(SELECT 1 FROM mail m WHERE m."notificationId"=t.id)`,
    },
    {
      table: 'mail_operator_action',
      key: 'requestId',
      order: sql`t."decidedAt"`,
      eligible: sql`t."decidedAt" < ${age(p.operatorHistoryDays)}`,
    },
  ];
}

async function expirePending(tx: Tx): Promise<number> {
  const expired = await tx.execute<{
    id: string;
    assetId: string;
  }>(sql`SELECT id,"assetId" FROM captcha_challenge WHERE status='pending'
    AND "expiresAt" < CURRENT_TIMESTAMP ORDER BY "expiresAt",id LIMIT 50 FOR UPDATE SKIP LOCKED`);
  if (!expired.rows.length) return 0;
  const ids = sql.join(
    expired.rows.map((h) => sql`${h.id}::uuid`),
    sql`,`,
  );
  const assets = sql.join(
    expired.rows.map((h) => sql`${h.assetId}::uuid`),
    sql`,`,
  );
  await tx.execute(
    sql`UPDATE captcha_challenge SET status='expired',"completedAt"=CURRENT_TIMESTAMP WHERE id IN (${ids}) AND status='pending'`,
  );
  await tx.execute(
    sql`UPDATE captcha_asset SET state='used',"usedCount"="usedCount"+1,"gcDueAt"=CURRENT_TIMESTAMP WHERE id IN (${assets}) AND state='reserved'`,
  );
  return expired.rows.length;
}

async function deleteLinkedMail(tx: Tx, p: RetentionPolicy): Promise<number> {
  const before = age(p.mailHistoryDays);
  const parents = await tx.execute<{
    id: string;
  }>(sql`SELECT n.id FROM notification n INNER JOIN mail t ON t."notificationId"=n.id
    WHERE n.channel='email' AND t.state NOT IN ${liveMail} AND t."terminalAt" < ${before} AND ${noMailChildren}
    ORDER BY t."terminalAt",n.id LIMIT 50 FOR UPDATE OF n SKIP LOCKED`);
  if (!parents.rows.length) return 0;
  const ids = sql.join(
    parents.rows.map((r) => sql`${r.id}::uuid`),
    sql`,`,
  );
  await tx.execute(sql`SELECT id FROM mail WHERE "notificationId" IN (${ids}) ORDER BY id FOR UPDATE`);
  const removed = await tx.execute<{
    notificationId: string;
  }>(sql`DELETE FROM mail t WHERE t."notificationId" IN (${ids})
    AND t.state NOT IN ${liveMail} AND t."terminalAt" < ${before} AND ${noMailChildren} RETURNING "notificationId"`);
  if (!removed.rows.length) return 0;
  await tx.execute(
    sql`DELETE FROM notification WHERE id IN (${sql.join(
      removed.rows.map((r) => sql`${r.notificationId}::uuid`),
      sql`,`,
    )})`,
  );
  return removed.rows.length * 2;
}

@Injectable()
export class RetentionService implements OnModuleDestroy {
  private readonly logger = new Logger(RetentionService.name);
  private readonly plans: ReadonlyArray<(tx: Tx) => Promise<number>>;
  private cursor = 0;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(
    @Inject(DRIZZLE_CONNECTION) private readonly db: NodePgDatabase<typeof schema>,
    config: ConfigService,
    @Optional() private readonly lifecycle?: RuntimeLifecycle,
  ) {
    lifecycle?.onDrain(() => {
      this.stopped = true;
    });
    const policy = resolveRetentionPolicy(config.get<unknown>('retention'));
    this.plans = [
      expirePending,
      ...deletionPlans(policy).map((plan) => (tx: Tx) => deleteBatch(tx, plan)),
      (tx) => deleteLinkedMail(tx, policy),
    ];
  }

  @Interval(60_000)
  async sweep(): Promise<void> {
    if (this.running || this.stopped || this.lifecycle?.accepting === false) return;
    this.running = this.lifecycle ? this.lifecycle.track('retention', () => this.runOnce()) : this.runOnce();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  private async runOnce(): Promise<void> {
    const deadline = performance.now() + 2000;
    for (let i = 0; i < 10 && !this.stopped && performance.now() < deadline; i++) {
      const current = this.cursor;
      this.cursor = (this.cursor + 1) % this.plans.length;
      try {
        const count = await this.db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout='1s'`);
          await tx.execute(sql`SET LOCAL statement_timeout='5s'`);
          return this.stopped ? 0 : this.plans[current](tx);
        });
        if (count) this.logger.debug({ operation: 'retention_batch', step: current, count });
      } catch {
        this.logger.warn({ operation: 'retention_batch_deferred', step: current });
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    await this.running;
  }
}
