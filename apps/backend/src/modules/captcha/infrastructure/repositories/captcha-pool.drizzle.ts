import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnApplicationBootstrap,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import * as schema from '@/common/drizzle/schema';
import { CaptchaConfig, CaptchaConfigStatus, CaptchaDifficulty } from '../../domain/captcha.types';
import { CaptchaPoolRepository, IssueChallenge } from '../../domain/repositories/captcha-pool.repository';
import { CaptchaSettings } from '../captcha-settings';

export type CaptchaTx = Parameters<Parameters<NodePgDatabase<typeof schema>['transaction']>[0]>[0];
export type BuildSlot = {
  id: string;
  configId: string;
  templateId: string;
  difficulty: CaptchaDifficulty;
  generation: number;
  owner: string;
  attemptCount: number;
  configJson: Record<string, unknown>;
};
export type Candidate = { id: string; storageKey: string; contentSHA256: string; objectVersionId: string | null };
const cfg = schema.captchaConfig;
const difficulties = Object.values(CaptchaDifficulty);

function asConfig(row: typeof cfg.$inferSelect): CaptchaConfig {
  return { ...row, status: row.state as CaptchaConfigStatus, configJson: row.configJson ?? {} };
}
function conflict(): never {
  throw new ConflictException('captcha.config.changed');
}
async function lockedConfig(tx: CaptchaTx, id: string) {
  const candidates = await tx.execute<{ id: string }>(
    sql`SELECT t.id FROM captcha_template t JOIN captcha_config c ON c."templateId"=t.id WHERE c.id=${id} FOR UPDATE OF t`,
  );
  if (!candidates.rows.length) throw new NotFoundException('captcha.config.notFound');
  const [config] = await tx.select().from(cfg).where(eq(cfg.id, id)).for('update');
  if (!config) throw new NotFoundException('captcha.config.notFound');
  return config;
}
async function limits(tx: CaptchaTx) {
  const r = await tx.execute<{
    low: number;
    target: number;
    valid: boolean;
  }>(sql`SELECT coalesce(max("poolLowWatermark"),20) AS low,coalesce(max("poolTargetSize"),100) AS target,
    coalesce(bool_and("poolLowWatermark">=1 AND "poolLowWatermark"<="poolTargetSize" AND "poolTargetSize"<=500),true) AS valid FROM captcha_policy WHERE enabled`);
  if (!r.rows[0].valid) throw new Error('captcha.policy.watermarksInvalid');
  return r.rows[0];
}
function stockQuery(configId: string, ttl: number) {
  return sql`SELECT difficulty,count(*)::int AS size FROM captcha_asset WHERE "configId"=${configId} AND state='available' AND "identityVersion"='v2'
    AND "usedCount"=0 AND "maxUses"=1 AND "expiresAt" > CURRENT_TIMESTAMP + ${ttl}::integer * interval '1 second' GROUP BY difficulty`;
}
async function addSlots(
  tx: CaptchaTx,
  id: string,
  batch: string,
  difficulty: CaptchaDifficulty,
  count: number,
  retryFailed = false,
) {
  await tx.execute(sql`INSERT INTO captcha_build_slot ("configId","batchId","batchSize","retryFailed",ordinal,difficulty,state,generation,"attemptCount","nextCheckAt")
    SELECT ${id},${batch},${count},${retryFailed},i,${difficulty},'pending',0,0,CURRENT_TIMESTAMP FROM generate_series(0,${count}::integer-1) i`);
}

@Injectable()
export class PostgresCaptchaPool extends CaptchaPoolRepository implements OnApplicationBootstrap {
  constructor(
    @Inject(DRIZZLE_CONNECTION) private readonly db: NodePgDatabase<typeof schema>,
    private readonly settings: CaptchaSettings,
  ) {
    super();
  }

  async onApplicationBootstrap() {
    // Includes newly PASSED challenges until every still-valid proof is consumed or expires.
    const check = await this.db.execute<{ blocked: boolean }>(sql`SELECT EXISTS(SELECT 1 FROM captcha_config c
      WHERE c."pepperId" IS DISTINCT FROM ${this.settings.pepperId} AND
      ((${this.settings.issue} AND c.state='active') OR EXISTS (
        SELECT 1 FROM captcha_asset a JOIN captcha_challenge h ON h."assetId"=a.id
        WHERE a."configId"=c.id AND ((h.status='pending' AND h."expiresAt">CURRENT_TIMESTAMP) OR EXISTS
          (SELECT 1 FROM captcha_proof p WHERE p."challengeId"=h.id AND p."consumedAt" IS NULL AND p."expiresAt">CURRENT_TIMESTAMP)))) ) AS blocked`);
    if (check.rows[0].blocked) throw new Error('captcha.pepper.drainRequired');
  }

  async createDraft(templateId: string, configJson: Record<string, unknown>, createdByUserId?: string | null) {
    return this.db.transaction(async (tx) => {
      const t = await tx.execute(sql`SELECT id FROM captcha_template WHERE id=${templateId} FOR UPDATE`);
      if (!t.rowCount) throw new NotFoundException('captcha.template.notFound');
      const v = await tx.execute<{ next: number }>(
        sql`SELECT coalesce(max(version),0)+1 AS next FROM captcha_config WHERE "templateId"=${templateId}`,
      );
      const [row] = await tx
        .insert(cfg)
        .values({
          templateId,
          version: v.rows[0].next,
          configJson,
          createdByUserId,
          state: 'draft',
          pepperId: this.settings.pepperId,
        })
        .returning();
      return asConfig(row);
    });
  }

  async stock(configId: string) {
    const rows = await this.db.execute<{ difficulty: CaptchaDifficulty; size: number }>(
      stockQuery(configId, this.settings.challengeTtl),
    );
    return difficulties.map((difficulty) => ({
      difficulty,
      size: rows.rows.find((r) => r.difficulty === difficulty)?.size ?? 0,
    }));
  }

  async activate(configId: string, expectedActiveConfigId: string | null): Promise<CaptchaConfig> {
    if (expectedActiveConfigId === undefined) throw new BadRequestException('captcha.config.expectedActiveRequired');
    const result = await this.db.transaction(async (tx) => {
      const target = await lockedConfig(tx, configId);
      if (target.pepperId !== this.settings.pepperId) conflict();
      if (target.state === 'active') return asConfig(target);
      const [current] = await tx
        .select({ id: cfg.id })
        .from(cfg)
        .where(and(eq(cfg.templateId, target.templateId), eq(cfg.state, 'active')));
      if ((current?.id ?? null) !== expectedActiveConfigId || target.state !== 'ready') conflict();
      const bounds = await limits(tx);
      const stock = await tx.execute<{ size: number }>(stockQuery(configId, this.settings.challengeTtl));
      if (stock.rows.length !== difficulties.length || stock.rows.some((r) => r.size < bounds.low)) {
        await tx.update(cfg).set({ state: 'preparing' }).where(eq(cfg.id, configId));
        return null;
      }
      if (current)
        await tx
          .update(cfg)
          .set({ state: 'retired', retiredAt: sql`CURRENT_TIMESTAMP` })
          .where(eq(cfg.id, current.id));
      const [row] = await tx
        .update(cfg)
        .set({ state: 'active', activatedAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(cfg.id, configId))
        .returning();
      return asConfig(row);
    });
    if (!result) throw new ConflictException('captcha.config.poolNotReady');
    return result;
  }

  async prepare(
    configId: string,
    count: number,
    difficulty: CaptchaDifficulty,
    clientRequestId?: string,
    retryFailedFlag?: boolean,
  ) {
    const requestId = (clientRequestId ?? randomUUID()).toLowerCase();
    const retryFailed = retryFailedFlag ?? false;
    if (!this.settings.generate) throw new ServiceUnavailableException('captcha.generation.paused');
    if (!Number.isInteger(count) || count < 1 || count > 500 || !difficulties.includes(difficulty))
      throw new ConflictException('captcha.batch.invalid');
    return this.db.transaction(async (tx) => {
      const c = await lockedConfig(tx, configId);
      // A requestId shared across two templates must also be serialized.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${requestId}, 72842))`);
      // Every surviving slot retains the complete receipt even after its siblings are collected.
      const existing = await tx.execute<{
        configId: string;
        difficulty: CaptchaDifficulty;
        batchSize: number;
        retryFailed: boolean;
      }>(
        sql`SELECT DISTINCT "configId",difficulty,"batchSize","retryFailed" FROM captcha_build_slot WHERE "batchId"=${requestId}`,
      );
      if (existing.rows.length) {
        const [receipt] = existing.rows;
        if (
          existing.rows.length !== 1 ||
          receipt.configId !== c.id ||
          receipt.difficulty !== difficulty ||
          receipt.batchSize !== count ||
          receipt.retryFailed !== retryFailed
        )
          conflict();
      } else {
        if (c.pepperId !== this.settings.pepperId || c.state === 'retired' || (c.state === 'failed' && !retryFailed))
          conflict();
        const failed = await tx.execute(
          sql`SELECT id FROM captcha_build_slot WHERE "configId"=${configId} AND difficulty=${difficulty} AND state='failed' LIMIT 1`,
        );
        if (failed.rowCount && !retryFailed) conflict();
        if (retryFailed)
          await tx.execute(
            sql`UPDATE captcha_build_slot SET state='cancelled',"finishedAt"=CURRENT_TIMESTAMP WHERE "configId"=${configId} AND difficulty=${difficulty} AND state='failed'`,
          );
        if (c.state === 'draft' || c.state === 'failed')
          await tx.update(cfg).set({ state: 'preparing', failedAt: null }).where(eq(cfg.id, configId));
        await addSlots(tx, configId, requestId, difficulty, count, retryFailed);
      }
      return { queued: true as const, batchId: requestId, count, difficulty };
    });
  }

  async issue(input: IssueChallenge): Promise<{ id: string; ttl: number } | null> {
    if (!this.settings.issue) throw new ServiceUnavailableException('captcha.issuance.paused');
    return this.db.transaction(async (tx) => {
      const t = await tx.execute(
        sql`SELECT id FROM captcha_template WHERE id=${input.templateId} AND status='active' FOR SHARE`,
      );
      if (!t.rowCount) throw new NotFoundException('captcha.template.notFound');
      const [c] = await tx
        .select({ id: cfg.id })
        .from(cfg)
        .where(
          and(eq(cfg.templateId, input.templateId), eq(cfg.state, 'active'), eq(cfg.pepperId, this.settings.pepperId)),
        );
      if (!c) return null;
      const valid = sql`"templateId"=${input.templateId} AND "configId"=${c.id} AND difficulty=${input.difficulty} AND "identityVersion"='v2'
        AND state='available' AND "usedCount"=0 AND "maxUses"=1 AND "expiresAt">CURRENT_TIMESTAMP + ${this.settings.challengeTtl}::integer * interval '1 second'`;
      const hinted = input.hint
        ? await tx.execute<{ id: string }>(
            sql`SELECT id FROM captcha_asset WHERE id=${input.hint} AND ${valid} FOR UPDATE SKIP LOCKED`,
          )
        : null;
      const id =
        hinted?.rows[0]?.id ??
        (
          await tx.execute<{ id: string }>(
            sql`SELECT id FROM captcha_asset WHERE ${valid} ORDER BY "expiresAt",id LIMIT 1 FOR UPDATE SKIP LOCKED`,
          )
        ).rows[0]?.id;
      if (!id) return null;
      await tx.execute(sql`UPDATE captcha_asset SET state='reserved' WHERE id=${id}`);
      const [h] = await tx
        .insert(schema.captchaChallenge)
        .values({
          assetId: id,
          context: input.context,
          subjectHash: input.subjectHash,
          riskScore: input.riskScore,
          expiresAt: sql`CURRENT_TIMESTAMP + ${this.settings.challengeTtl}::integer * interval '1 second'`,
        })
        .returning({ id: schema.captchaChallenge.id });
      return { id: h.id, ttl: this.settings.challengeTtl };
    });
  }

  private hintCursor = '';
  async hints() {
    const h = await this.db.execute<{
      templateId: string;
      configId: string;
      difficulty: CaptchaDifficulty;
      assetId: string;
    }>(sql`SELECT a."templateId",a."configId",a.difficulty,a.id AS "assetId"
      FROM captcha_asset a JOIN captcha_config c ON c.id=a."configId" WHERE a.state='available' AND a."identityVersion"='v2'
      AND c.state='active' AND c."pepperId"=${this.settings.pepperId} AND a."expiresAt">CURRENT_TIMESTAMP + ${this.settings.challengeTtl}::integer*interval '1 second'
      ${this.hintCursor ? sql`AND a.id>${this.hintCursor}` : sql.empty()} ORDER BY a.id LIMIT 100`);
    this.hintCursor = h.rows.length === 100 ? h.rows[h.rows.length - 1].assetId : '';
    return h.rows;
  }
  private cursor = '';
  async replenish(accepting: () => boolean = () => true) {
    if (!this.settings.generate) return;
    const ids = await this.db.execute<{
      id: string;
    }>(sql`SELECT id FROM captcha_config WHERE state IN ('preparing','active','ready') AND "pepperId"=${this.settings.pepperId}
      ${this.cursor ? sql`AND id>${this.cursor}` : sql.empty()} ORDER BY id LIMIT 10`);
    for (const { id } of ids.rows) {
      if (!accepting()) return;
      this.cursor = id;
      await this.db.transaction(async (tx) => {
        const c = await lockedConfig(tx, id);
        if (!['active', 'preparing', 'ready'].includes(c.state) || c.pepperId !== this.settings.pepperId) return;
        const bounds = await limits(tx);
        const stock = await tx.execute<{ difficulty: CaptchaDifficulty; size: number }>(
          stockQuery(id, this.settings.challengeTtl),
        );
        const active = await tx.execute<{
          difficulty: CaptchaDifficulty;
          n: number;
          failed: boolean;
        }>(sql`SELECT difficulty,
          count(*) FILTER(WHERE state IN ('pending','claimed'))::int AS n,bool_or(state='failed') AS failed
          FROM captcha_build_slot WHERE "configId"=${id} AND state IN ('pending','claimed','failed') GROUP BY difficulty`);
        let budget = 50;
        let ready = true;
        for (const difficulty of difficulties) {
          const n = stock.rows.find((x) => x.difficulty === difficulty)?.size ?? 0;
          if (n >= bounds.low) continue;
          ready = false;
          const jobs = active.rows.find((x) => x.difficulty === difficulty);
          const count = Math.min(budget, bounds.target - n - (jobs?.n ?? 0));
          if (count > 0 && !jobs?.failed) {
            await addSlots(tx, id, randomUUID(), difficulty, count);
            budget -= count;
          }
        }
        if (c.state !== 'active') {
          const failed = active.rows.some((x) => x.failed) && !active.rows.some((x) => x.n) && budget === 50;
          const state = ready ? 'ready' : failed ? 'failed' : 'preparing';
          await tx
            .update(cfg)
            .set({ state, failedAt: state === 'failed' ? sql`clock_timestamp()` : null })
            .where(eq(cfg.id, id));
        }
      });
    }
    if (ids.rows.length < 10) this.cursor = '';
  }

  async claim(): Promise<BuildSlot | null> {
    if (!this.settings.generate) return null;
    const owner = randomUUID();
    const r = await this.db.execute<BuildSlot>(sql`WITH pick AS (
      SELECT b.id FROM captcha_build_slot b JOIN captcha_config c ON c.id=b."configId"
      WHERE b.state IN ('pending','claimed') AND b."nextCheckAt" <= clock_timestamp()
      AND c.state IN ('preparing','ready','active') AND c."pepperId"=${this.settings.pepperId}
      ORDER BY b."nextCheckAt",b.id LIMIT 1 FOR UPDATE OF b SKIP LOCKED)
      UPDATE captcha_build_slot b SET state='claimed',owner=${owner},generation=b.generation+1,"attemptCount"=b."attemptCount"+1,
        "leaseUntil"=clock_timestamp()+interval '60 seconds',"nextCheckAt"=clock_timestamp()+interval '60 seconds'
      FROM pick,captcha_config c WHERE b.id=pick.id AND c.id=b."configId" RETURNING b.id,b."configId",b.difficulty,b.generation,b.owner,b."attemptCount",c."templateId",c."configJson"`);
    return r.rows[0] ?? null;
  }

  async previous(slot: BuildSlot): Promise<Candidate | null> {
    return (
      (
        await this.db.execute<Candidate>(sql`SELECT id,"storageKey","contentSHA256","objectVersionId" FROM captcha_asset
      WHERE "slotId"=${slot.id} AND state='staging' AND "expiresAt">CURRENT_TIMESTAMP+${this.settings.challengeTtl}::integer*interval '1 second' ORDER BY generation DESC LIMIT 1`)
      ).rows[0] ?? null
    );
  }

  private async lockOwner(tx: CaptchaTx, slot: BuildSlot): Promise<boolean> {
    const c = await lockedConfig(tx, slot.configId);
    if (c.pepperId !== this.settings.pepperId || !['active', 'preparing', 'ready'].includes(c.state)) return false;
    const r =
      await tx.execute(sql`SELECT id FROM captcha_build_slot WHERE id=${slot.id} AND state='claimed' AND generation=${slot.generation}
      AND owner=${slot.owner} AND "leaseUntil">clock_timestamp() FOR UPDATE`);
    return Boolean(r.rowCount);
  }

  async stage(
    slot: BuildSlot,
    candidate: Candidate,
    hashes: { answerHash: string; answerNormalizedHash: string },
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockOwner(tx, slot))) return false;
      await tx.execute(
        sql`UPDATE captcha_asset SET state='abandoned',"gcDueAt"=CURRENT_TIMESTAMP WHERE "slotId"=${slot.id} AND state='staging'`,
      );
      await tx.execute(sql`INSERT INTO captcha_asset (id,"templateId","configId","slotId",generation,"identityVersion",state,"storageKey","contentSHA256","answerHash","answerNormalizedHash",difficulty,"expiresAt")
        VALUES (${candidate.id},${slot.templateId},${slot.configId},${slot.id},${slot.generation},'v2','staging',${candidate.storageKey},${candidate.contentSHA256},
          ${hashes.answerHash},${hashes.answerNormalizedHash},${slot.difficulty},CURRENT_TIMESTAMP+interval '24 hours')`);
      return true;
    });
  }

  async finish(slot: BuildSlot, candidate: Candidate, version: string | null): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockOwner(tx, slot))) return false;
      const finalized = await tx.execute(sql`UPDATE captcha_asset SET state='available',"objectVersionId"=${version}
        WHERE id=${candidate.id} AND "slotId"=${slot.id} AND state='staging' AND "contentSHA256"=${candidate.contentSHA256}
        AND "expiresAt">CURRENT_TIMESTAMP+${this.settings.challengeTtl}::integer*interval '1 second'`);
      if (!finalized.rowCount) return false;
      await tx.execute(sql`UPDATE captcha_build_slot SET state='done',"winnerAssetId"=${candidate.id},owner=NULL,"leaseUntil"=NULL,
        "finishedAt"=CURRENT_TIMESTAMP WHERE id=${slot.id}`);
      return true;
    });
  }

  async retry(slot: BuildSlot, terminal = false) {
    const done = terminal || slot.attemptCount >= 5;
    const delay = [5, 30, 120, 600][slot.attemptCount - 1] ?? 600;
    await this.db.transaction(async (tx) => {
      if (!(await this.lockOwner(tx, slot))) return;
      await tx.execute(sql`UPDATE captcha_build_slot SET state=${done ? 'failed' : 'pending'},owner=NULL,"leaseUntil"=NULL,"reasonCode"=${done ? 'generation_failed' : 'generation_retry'},
        "nextCheckAt"=CURRENT_TIMESTAMP+ ${delay}::integer*interval '1 second',"finishedAt"=CASE WHEN ${done} THEN CURRENT_TIMESTAMP END WHERE id=${slot.id}`);
      if (done)
        await tx.execute(
          sql`UPDATE captcha_asset SET state='abandoned',"gcDueAt"=CURRENT_TIMESTAMP WHERE "slotId"=${slot.id} AND state='staging'`,
        );
    });
  }
}
