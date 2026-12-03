import { Inject, Injectable } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { and, count, desc, eq, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import * as schema from '@/common/drizzle/schema';
import {
  CaptchaAsset,
  CaptchaAssetStatus,
  CaptchaChallenge,
  CaptchaChallengeStatus,
  CaptchaConfig,
  CaptchaConfigStatus,
  CaptchaDifficulty,
  CaptchaTemplate,
  CaptchaTemplateStatus,
} from '../../domain/captcha.types';
import {
  CaptchaRepository,
  CreateCaptchaTemplateData,
  VerifyCaptchaAttemptData,
  VerifyCaptchaAttemptResult,
} from '../../domain/repositories/captcha.repository';

type TemplateRow = typeof schema.captchaTemplate.$inferSelect;
type ConfigRow = typeof schema.captchaConfig.$inferSelect;
type AssetRow = typeof schema.captchaAsset.$inferSelect;
type ChallengeRow = typeof schema.captchaChallenge.$inferSelect;

@Injectable()
export class CaptchaRepositoryDrizzle extends CaptchaRepository {
  constructor(@Inject(DRIZZLE_CONNECTION) private readonly db: NodePgDatabase<typeof schema>) {
    super();
  }

  async createTemplate(data: CreateCaptchaTemplateData): Promise<CaptchaTemplate> {
    const [row] = await this.db.insert(schema.captchaTemplate).values(data).returning();
    return this.toTemplate(row);
  }

  async listTemplates(): Promise<CaptchaTemplate[]> {
    const rows = await this.db.select().from(schema.captchaTemplate).orderBy(desc(schema.captchaTemplate.createdAt));
    return rows.map(this.toTemplate);
  }

  async findTemplateById(id: string): Promise<CaptchaTemplate | null> {
    const [row] = await this.db.select().from(schema.captchaTemplate).where(eq(schema.captchaTemplate.id, id)).limit(1);
    return row ? this.toTemplate(row) : null;
  }

  async findTemplateByCode(code: string): Promise<CaptchaTemplate | null> {
    const [row] = await this.db
      .select()
      .from(schema.captchaTemplate)
      .where(eq(schema.captchaTemplate.code, code))
      .limit(1);
    return row ? this.toTemplate(row) : null;
  }

  async listConfigs(templateId: string): Promise<CaptchaConfig[]> {
    const rows = await this.db
      .select()
      .from(schema.captchaConfig)
      .where(eq(schema.captchaConfig.templateId, templateId))
      .orderBy(desc(schema.captchaConfig.version));
    return rows.map(this.toConfig);
  }

  async findConfigById(id: string): Promise<CaptchaConfig | null> {
    const [row] = await this.db.select().from(schema.captchaConfig).where(eq(schema.captchaConfig.id, id)).limit(1);
    return row ? this.toConfig(row) : null;
  }

  async findActiveConfig(templateId: string): Promise<CaptchaConfig | null> {
    const [row] = await this.db
      .select()
      .from(schema.captchaConfig)
      .where(and(eq(schema.captchaConfig.templateId, templateId), eq(schema.captchaConfig.state, 'active')))
      .limit(1);
    return row ? this.toConfig(row) : null;
  }

  async findAssetById(id: string): Promise<CaptchaAsset | null> {
    const [row] = await this.db.select().from(schema.captchaAsset).where(eq(schema.captchaAsset.id, id)).limit(1);
    return row ? this.toAsset(row) : null;
  }

  async findChallengeById(id: string): Promise<CaptchaChallenge | null> {
    const [row] = await this.db
      .select()
      .from(schema.captchaChallenge)
      .where(eq(schema.captchaChallenge.id, id))
      .limit(1);
    return row ? this.toChallenge(row) : null;
  }

  async verifyChallengeAttempt(data: VerifyCaptchaAttemptData): Promise<VerifyCaptchaAttemptResult> {
    return this.db.transaction(async (tx) => {
      const [challenge] = await tx
        .select()
        .from(schema.captchaChallenge)
        .where(eq(schema.captchaChallenge.id, data.challengeId))
        .for('update');
      if (!challenge) return { status: 'not-found' };
      if (challenge.status !== 'pending') return { status: 'closed' };
      const now = new Date();
      const [asset] = await tx
        .select()
        .from(schema.captchaAsset)
        .where(eq(schema.captchaAsset.id, challenge.assetId))
        .for('update');
      const terminal = async (status: CaptchaChallengeStatus) => {
        await tx
          .update(schema.captchaChallenge)
          .set({ status, completedAt: now })
          .where(eq(schema.captchaChallenge.id, challenge.id));
        if (asset && asset.state === 'reserved') {
          await tx
            .update(schema.captchaAsset)
            .set({ state: CaptchaAssetStatus.USED, gcDueAt: now, usedCount: sql`${schema.captchaAsset.usedCount} + 1` })
            .where(eq(schema.captchaAsset.id, asset.id));
        }
      };
      if (challenge.expiresAt <= now || (asset && asset.expiresAt <= now)) {
        await terminal(CaptchaChallengeStatus.EXPIRED);
        return { status: 'expired' };
      }
      if (challenge.attemptsCount >= data.maxAttempts) {
        await terminal(CaptchaChallengeStatus.FAILED);
        return { status: 'too-many-attempts' };
      }
      if (!asset || asset.state !== 'reserved' || !challenge.subjectHash) return { status: 'asset-unavailable' };
      const expected = Buffer.from(asset.answerNormalizedHash);
      const supplied = Buffer.from(data.answerHash);
      const success = expected.length === supplied.length && timingSafeEqual(expected, supplied);
      const attemptsCount = challenge.attemptsCount + 1;
      await tx.insert(schema.captchaAttempt).values({
        challengeId: challenge.id,
        answerHash: data.answerHash,
        isSuccess: success,
        solveTimeMs: Math.max(0, now.getTime() - challenge.createdAt.getTime()),
        ipHash: data.ipHash,
        userAgentHash: data.userAgentHash,
      });
      await tx
        .update(schema.captchaChallenge)
        .set({ attemptsCount })
        .where(eq(schema.captchaChallenge.id, challenge.id));
      const attemptsLeft = success ? 0 : Math.max(0, data.maxAttempts - attemptsCount);
      if (success) {
        await tx.insert(schema.captchaProof).values({
          challengeId: challenge.id,
          tokenDigest: data.proofDigest,
          context: challenge.context,
          subjectHash: challenge.subjectHash,
          expiresAt: new Date(
            Math.min(data.proofExpiresAt.getTime(), challenge.expiresAt.getTime(), asset.expiresAt.getTime()),
          ),
        });
        await terminal(CaptchaChallengeStatus.PASSED);
      } else if (attemptsLeft === 0) {
        await terminal(CaptchaChallengeStatus.FAILED);
      }
      return { status: 'verified', success, attemptsLeft };
    });
  }

  async countAssetsByStatus(): Promise<Array<{ status: string; difficulty: string; count: number }>> {
    const rows = await this.db
      .select({
        status: schema.captchaAsset.state,
        difficulty: schema.captchaAsset.difficulty,
        value: count(),
      })
      .from(schema.captchaAsset)
      .groupBy(schema.captchaAsset.state, schema.captchaAsset.difficulty);
    return rows.map((row) => ({ status: row.status, difficulty: row.difficulty, count: Number(row.value) }));
  }

  async countChallenges(): Promise<{ total: number; passed: number; failed: number; pending: number }> {
    const rows = await this.db
      .select({ status: schema.captchaChallenge.status, value: count() })
      .from(schema.captchaChallenge)
      .groupBy(schema.captchaChallenge.status);
    const map = new Map(rows.map((row) => [row.status, Number(row.value)]));
    return {
      total: rows.reduce((sum, row) => sum + Number(row.value), 0),
      passed: map.get(CaptchaChallengeStatus.PASSED) ?? 0,
      failed: map.get(CaptchaChallengeStatus.FAILED) ?? 0,
      pending: map.get(CaptchaChallengeStatus.PENDING) ?? 0,
    };
  }

  private toTemplate = (row: TemplateRow): CaptchaTemplate => ({
    ...row,
    status: row.status as CaptchaTemplateStatus,
    defaultDifficulty: row.defaultDifficulty as CaptchaDifficulty,
  });

  private toConfig = (row: ConfigRow): CaptchaConfig => ({
    ...row,
    status: row.state as CaptchaConfigStatus,
    configJson: row.configJson ?? {},
  });

  private toAsset = (row: AssetRow): CaptchaAsset => ({
    ...row,
    difficulty: row.difficulty as CaptchaDifficulty,
    status: row.state as CaptchaAssetStatus,
    metadataJson: row.metadataJson ?? {},
  });

  private toChallenge = (row: ChallengeRow): CaptchaChallenge => ({
    ...row,
    context: row.context as CaptchaChallenge['context'],
    status: row.status as CaptchaChallengeStatus,
  });
}
