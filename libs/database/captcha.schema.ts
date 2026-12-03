import {
  type AnyPgColumn,
  unique,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { user } from '@libs/database/users.schema';

export const captchaTemplateTypeEnum = pgEnum('captcha_template_type', ['image_text', 'math_expression']);
export const captchaTemplateStatusEnum = pgEnum('captcha_template_status', ['draft', 'active', 'archived']);
export const captchaConfigStatusEnum = pgEnum('captcha_config_status', ['draft', 'active', 'archived']);
export const captchaDifficultyEnum = pgEnum('captcha_difficulty', ['easy', 'medium', 'hard']);
export const captchaAssetStatusEnum = pgEnum('captcha_asset_status', [
  'available',
  'reserved',
  'used',
  'expired',
  'archived',
]);
export const captchaChallengeContextEnum = pgEnum('captcha_challenge_context', [
  'login',
  'register',
  'password_reset',
  'api_sensitive_action',
]);
export const captchaChallengeStatusEnum = pgEnum('captcha_challenge_status', [
  'pending',
  'passed',
  'failed',
  'expired',
]);
export const captchaFallbackStrategyEnum = pgEnum('captcha_fallback_strategy', [
  'deny_suspicious_allow_trusted',
  'allow_with_delay',
  'deny_all_suspicious',
]);

export const captchaTemplate = pgTable(
  'captcha_template',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
    code: varchar('code', { length: 128 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    type: captchaTemplateTypeEnum('type').notNull().default('image_text'),
    status: captchaTemplateStatusEnum('status').notNull().default('draft'),
    defaultDifficulty: captchaDifficultyEnum('defaultDifficulty').notNull().default('medium'),
    generator: varchar('generator', { length: 128 }).notNull(),
  },
  (table) => [
    uniqueIndex('UQ_captcha_template_code').on(table.code),
    index('IDX_captcha_template_status').on(table.status),
  ],
);

export const captchaConfig = pgTable(
  'captcha_config',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    state: text('state', { enum: ['draft', 'preparing', 'ready', 'active', 'retired', 'failed'] }).notNull(),
    pepperId: varchar('pepperId', { length: 64 }).notNull(),
    retiredAt: timestamp('retiredAt', { withTimezone: true }),
    failedAt: timestamp('failedAt', { withTimezone: true }),
    activatedAt: timestamp('activatedAt', { withTimezone: true }),
    templateId: uuid('templateId')
      .notNull()
      .references(() => captchaTemplate.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    status: captchaConfigStatusEnum('status').notNull().default('draft'),
    configJson: jsonb('configJson').$type<Record<string, unknown>>().notNull().default({}),
    createdByUserId: uuid('createdByUserId').references(() => user.id, { onDelete: 'set null' }),
  },
  (table) => [
    uniqueIndex('UQ_captcha_config_active')
      .on(table.templateId)
      .where(sql`${table.state} = 'active'`),
    check('CK_captcha_config_state', sql`${table.state} in ('draft','preparing','ready','active','retired','failed')`),
    check('CK_captcha_config_failure_time', sql`(${table.state} = 'failed') = (${table.failedAt} is not null)`),
    uniqueIndex('UQ_captcha_config_template_version').on(table.templateId, table.version),
    index('IDX_captcha_config_template_status').on(table.templateId, table.status),
  ],
);

export const captchaAsset = pgTable(
  'captcha_asset',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    generatedAt: timestamp('generatedAt', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
    templateId: uuid('templateId')
      .notNull()
      .references(() => captchaTemplate.id, { onDelete: 'cascade' }),
    configId: uuid('configId')
      .notNull()
      .references(() => captchaConfig.id, { onDelete: 'cascade' }),
    storageKey: text('storageKey').notNull(),
    identityVersion: text('identityVersion', { enum: ['legacy', 'v2'] }).notNull(),
    state: text('state', {
      enum: ['staging', 'available', 'reserved', 'used', 'expired', 'archived', 'abandoned', 'gc_pending'],
    }).notNull(),
    slotId: uuid('slotId').references((): AnyPgColumn => captchaBuildSlot.id, { onDelete: 'set null' }),
    generation: integer('generation').notNull().default(0),
    contentSHA256: text('contentSHA256'),
    objectVersionId: text('objectVersionId'),
    gcDueAt: timestamp('gcDueAt', { withTimezone: true }),
    gcGeneration: integer('gcGeneration').notNull().default(0),
    answerHash: text('answerHash').notNull(),
    answerNormalizedHash: text('answerNormalizedHash').notNull(),
    difficulty: captchaDifficultyEnum('difficulty').notNull().default('medium'),
    status: captchaAssetStatusEnum('status').notNull().default('available'),
    usedCount: integer('usedCount').notNull().default(0),
    maxUses: integer('maxUses').notNull().default(1),
    metadataJson: jsonb('metadataJson').$type<Record<string, unknown>>().notNull().default({}),
  },
  (table) => [
    uniqueIndex('UQ_captcha_v2_key')
      .on(table.storageKey)
      .where(sql`${table.identityVersion} = 'v2'`),
    unique('UQ_captcha_candidate_generation').on(table.slotId, table.generation),
    index('IDX_captcha_version_stock')
      .on(table.configId, table.difficulty, table.expiresAt, table.id)
      .where(sql`${table.state} = 'available'`),
    index('IDX_captcha_asset_gc')
      .on(table.gcDueAt, table.id)
      .where(sql`${table.state} in ('abandoned','gc_pending','expired','used','archived')`),
    check(
      'CK_captcha_asset_state',
      sql`${table.state} in ('staging','available','reserved','used','expired','archived','abandoned','gc_pending')`,
    ),
    check(
      'CK_captcha_asset_identity',
      sql`${table.identityVersion} in ('legacy','v2') and (${table.identityVersion} <> 'v2' or (${table.maxUses} = 1 and ${table.contentSHA256} is not null and ${table.contentSHA256} ~ '^[0-9a-f]{64}$'))`,
    ),
    check('CK_captcha_generations', sql`${table.generation} >= 0 and ${table.gcGeneration} >= 0`),
    index('IDX_captcha_asset_pool').on(table.templateId, table.difficulty, table.status, table.expiresAt),
    index('IDX_captcha_asset_config').on(table.configId),
  ],
);

export const captchaChallenge = pgTable(
  'captcha_challenge',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completedAt', { withTimezone: true }),
    expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
    assetId: uuid('assetId')
      .notNull()
      .references(() => captchaAsset.id, { onDelete: 'restrict' }),
    context: captchaChallengeContextEnum('context').notNull().default('login'),
    subjectHash: text('subjectHash'),
    riskScore: integer('riskScore').notNull().default(0),
    status: captchaChallengeStatusEnum('status').notNull().default('pending'),
    attemptsCount: integer('attemptsCount').notNull().default(0),
  },
  (table) => [
    index('IDX_captcha_challenge_status_expiresAt').on(table.status, table.expiresAt),
    index('IDX_captcha_challenge_context_createdAt').on(table.context, table.createdAt),
  ],
);

export const captchaAttempt = pgTable(
  'captcha_attempt',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    challengeId: uuid('challengeId')
      .notNull()
      .references(() => captchaChallenge.id, { onDelete: 'cascade' }),
    answerHash: text('answerHash').notNull(),
    isSuccess: boolean('isSuccess').notNull().default(false),
    solveTimeMs: integer('solveTimeMs'),
    ipHash: text('ipHash'),
    userAgentHash: text('userAgentHash'),
  },
  (table) => [
    index('IDX_captcha_attempt_challengeId').on(table.challengeId),
    index('IDX_captcha_attempt_createdAt').on(table.createdAt),
  ],
);

/** Successful challenge proof. Raw proof leaves the transaction only after commit. */
export const captchaProof = pgTable(
  'captcha_proof',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    challengeId: uuid('challengeId')
      .notNull()
      .references(() => captchaChallenge.id, { onDelete: 'cascade' }),
    tokenDigest: text('tokenDigest').notNull(),
    context: captchaChallengeContextEnum('context').notNull(),
    subjectHash: text('subjectHash').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumedAt', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('UQ_captcha_proof_challenge').on(table.challengeId),
    uniqueIndex('UQ_captcha_proof_digest').on(table.tokenDigest),
    check('CK_captcha_proof_digest', sql`${table.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    check('CK_captcha_proof_subject', sql`${table.subjectHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const captchaPolicy = pgTable(
  'captcha_policy',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
    context: captchaChallengeContextEnum('context').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    minRiskForCaptcha: integer('minRiskForCaptcha').notNull().default(60),
    difficultyStrategy: jsonb('difficultyStrategy').$type<Record<string, unknown>>().notNull().default({}),
    fallbackStrategy: captchaFallbackStrategyEnum('fallbackStrategy')
      .notNull()
      .default('deny_suspicious_allow_trusted'),
    poolLowWatermark: integer('poolLowWatermark').notNull().default(20),
    poolTargetSize: integer('poolTargetSize').notNull().default(100),
  },
  (table) => [uniqueIndex('UQ_captcha_policy_context').on(table.context)],
);

export const captchaBuildSlot = pgTable(
  'captcha_build_slot',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    configId: uuid('configId')
      .notNull()
      .references(() => captchaConfig.id, { onDelete: 'restrict' }),
    batchId: uuid('batchId').notNull(),
    batchSize: integer('batchSize').notNull().default(1),
    retryFailed: boolean('retryFailed').notNull().default(false),
    ordinal: integer('ordinal').notNull(),
    difficulty: captchaDifficultyEnum('difficulty').notNull(),
    state: text('state', { enum: ['pending', 'claimed', 'done', 'failed', 'cancelled'] })
      .notNull()
      .default('pending'),
    generation: integer('generation').notNull().default(0),
    owner: uuid('owner'),
    leaseUntil: timestamp('leaseUntil', { withTimezone: true }),
    nextCheckAt: timestamp('nextCheckAt', { withTimezone: true }).notNull().defaultNow(),
    attemptCount: integer('attemptCount').notNull().default(0),
    winnerAssetId: uuid('winnerAssetId').references((): AnyPgColumn => captchaAsset.id, { onDelete: 'set null' }),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finishedAt', { withTimezone: true }),
    reasonCode: varchar('reasonCode', { length: 64 }),
  },
  (t) => [
    unique('UQ_captcha_slot_ordinal').on(t.batchId, t.ordinal),
    check('CK_captcha_slot_batch_size', sql`${t.batchSize} between 1 and 500 and ${t.ordinal} < ${t.batchSize}`),
    unique('UQ_captcha_slot_winner').on(t.winnerAssetId),
    index('IDX_captcha_slot_due')
      .on(t.nextCheckAt, t.id)
      .where(sql`${t.state} in ('pending','claimed')`),
    index('IDX_captcha_slot_stock').on(t.configId, t.difficulty, t.state),
    check(
      'CK_captcha_slot_state',
      sql`${t.state} in ('pending','claimed','done','failed','cancelled') and ${t.ordinal} >= 0 and ${t.attemptCount} >= 0 and ${t.generation} >= 0`,
    ),
    check(
      'CK_captcha_slot_owner',
      sql`(${t.state} = 'claimed') = (${t.owner} is not null) and (${t.state} = 'claimed') = (${t.leaseUntil} is not null)`,
    ),
  ],
);

export const captchaGcCursor = pgTable('captcha_gc_cursor', {
  namespace: text('namespace').primaryKey(),
  ownerId: uuid('ownerId').notNull().defaultRandom(),
  keyMarker: text('keyMarker'),
  versionMarker: text('versionMarker'),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
});
