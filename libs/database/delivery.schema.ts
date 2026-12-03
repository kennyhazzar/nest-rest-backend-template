import {
  pgTable,
  pgSequence,
  check,
  unique,
  customType,
  uuid,
  varchar,
  text,
  boolean,
  timestamp,
  integer,
  index,
  uniqueIndex,
  pgEnum,
  jsonb,
} from 'drizzle-orm/pg-core';

import { sql } from 'drizzle-orm';
import { passwordResetToken, user } from './users.schema';

// Enums
export const notificationTypeEnum = pgEnum('NotificationType', ['SYSTEM', 'INFO', 'WARNING', 'SUCCESS', 'ERROR']);
export const notificationChannelEnum = pgEnum('NotificationChannel', ['in_app', 'email', 'telegram', 'sms']);
export const notificationDeliveryStatusEnum = pgEnum('NotificationDeliveryStatus', ['pending', 'sent', 'failed']);

// notification_template table
export const notificationTemplate = pgTable(
  'notification_template',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deletedAt', { withTimezone: true }),
    name: varchar('name', { length: 100 }).notNull(),
    systemKey: text('systemKey').unique(),
    subject: varchar('subject', { length: 500 }).notNull(),
    content: text('content').notNull(),
    isActive: boolean('isActive').default(true),
  },
  (table) => [
    uniqueIndex('IDX_notification_template_name').on(table.name),
    index('IDX_notification_template_createdAt').on(table.createdAt),
    index('IDX_notification_template_updatedAt').on(table.updatedAt),
    index('IDX_notification_template_deletedAt').on(table.deletedAt),
  ],
);

// notification table
export const notification = pgTable(
  'notification',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deletedAt', { withTimezone: true }),
    userId: uuid('userId')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 255 }).notNull(),
    content: text('content').notNull(),
    type: notificationTypeEnum('type').default('INFO'),
    operationId: uuid('operationId'),
    policyClass: text('policyClass').notNull().default('optional'),
    state: text('state', { enum: ['visible', 'linked', 'suppressed', 'legacy_reported', 'legacy_hold'] }).notNull(),
    terminalAt: timestamp('terminalAt', { withTimezone: true }),
    channel: notificationChannelEnum('channel').notNull().default('in_app'),
    status: notificationDeliveryStatusEnum('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('nextAttemptAt', { withTimezone: true }),
    sentAt: timestamp('sentAt', { withTimezone: true }),
    failedAt: timestamp('failedAt', { withTimezone: true }),
    errorMessage: text('errorMessage'),
    isRead: boolean('isRead').default(false),
    metadata: jsonb('metadata'),
  },
  (table) => [
    unique('UQ_notification_operation_channel').on(table.operationId, table.channel),
    check(
      'CK_notification_state',
      sql`${table.state} in ('visible','linked','suppressed','legacy_reported','legacy_hold') and ${table.policyClass} = 'optional'`,
    ),
    index('IDX_notification_userId').on(table.userId),
    index('IDX_notification_channel').on(table.channel),
    index('IDX_notification_status').on(table.status),
    index('IDX_notification_nextAttemptAt').on(table.nextAttemptAt),
    index('IDX_notification_isRead').on(table.isRead),
    index('IDX_notification_type').on(table.type),
    index('IDX_notification_createdAt').on(table.createdAt),
    index('IDX_notification_updatedAt').on(table.updatedAt),
    index('IDX_notification_deletedAt').on(table.deletedAt),
  ],
);

// Enums
export const mailStatusEnum = pgEnum('MailStatus', ['pending', 'sent', 'failed']);
export const mailTemplateTypeEnum = pgEnum('MailTemplateType', [
  'welcome',
  'reset-password',
  'contact-form',
  'magic-link-login',
  'oauth-first-login',
  'oauth-account-linked',
  'notification',
]);

// mail_template table
export const mailTemplate = pgTable(
  'mail_template',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deletedAt', { withTimezone: true }),
    name: mailTemplateTypeEnum('name').notNull(),
    systemKey: text('systemKey').unique(),
    subject: varchar('subject', { length: 500 }).notNull(),
    content: text('content'),
    isActive: boolean('isActive').default(true),
  },
  (table) => [
    uniqueIndex('IDX_mail_template_name').on(table.name),
    index('IDX_mail_template_createdAt').on(table.createdAt),
    index('IDX_mail_template_updatedAt').on(table.updatedAt),
    index('IDX_mail_template_deletedAt').on(table.deletedAt),
  ],
);

// mail table
export const mail = pgTable(
  'mail',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deletedAt', { withTimezone: true }),
    to: varchar('to', { length: 255 }).notNull(),
    subject: varchar('subject', { length: 500 }).notNull().default(''),
    templateId: uuid('templateId').references(() => mailTemplate.id, { onDelete: 'set null' }),
    origin: text('origin').notNull(),
    intentKey: text('intentKey'),
    requestKeyId: varchar('requestKeyId', { length: 64 }),
    requestDigest: text('requestDigest'),
    purpose: text('purpose', {
      enum: ['welcome', 'notice_optional', 'lock_alert', 'recovery_user', 'recovery_admin', 'direct', 'legacy'],
    }).notNull(),
    templateKey: mailTemplateTypeEnum('templateKey'),
    recipientUserId: uuid('recipientUserId').references(() => user.id, { onDelete: 'set null' }),
    notificationId: uuid('notificationId').references(() => notification.id, { onDelete: 'restrict' }),
    recoveryId: uuid('recoveryId').references(() => passwordResetToken.id, { onDelete: 'set null' }),
    expectedEpoch: integer('expectedEpoch'),
    lockEpisodeUntil: timestamp('lockEpisodeUntil', { withTimezone: true }),
    state: text('state', {
      enum: [
        'queued',
        'preparing',
        'dispatching',
        'retry_wait',
        'smtp_accepted',
        'smtp_partial',
        'outcome_unknown',
        'failed_permanent',
        'failed_exhausted',
        'suppressed',
        'expired',
        'legacy_reported',
        'legacy_hold',
      ],
    }).notNull(),
    cycle: integer('cycle').notNull().default(1),
    expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
    deadlineAt: timestamp('deadlineAt', { withTimezone: true }),
    workerIncarnation: uuid('workerIncarnation'),
    terminalAt: timestamp('terminalAt', { withTimezone: true }),
    reasonCode: varchar('reasonCode', { length: 64 }),
    status: mailStatusEnum('status').default('pending'),
    variables: jsonb('variables').notNull().default({}),
    attempts: integer('attempts').default(0),
    errorMessage: text('errorMessage'),
    sentAt: timestamp('sentAt', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('UQ_mail_intent')
      .on(table.origin, table.intentKey)
      .where(sql`${table.origin} <> 'legacy'`),
    unique('UQ_mail_notification').on(table.notificationId),
    unique('UQ_mail_recovery').on(table.recoveryId),
    index('IDX_mail_attempt_deadline')
      .on(table.deadlineAt, table.id)
      .where(sql`${table.state} in ('preparing','dispatching')`),
    index('IDX_mail_unsent_expiry')
      .on(table.expiresAt, table.id)
      .where(sql`${table.state} in ('queued','retry_wait','preparing')`),
    index('IDX_mail_terminal_date')
      .on(table.terminalAt, table.id)
      .where(sql`${table.terminalAt} is not null`),
    check(
      'CK_mail_state',
      sql`${table.state} in ('queued','preparing','dispatching','retry_wait','smtp_accepted','smtp_partial','outcome_unknown','failed_permanent','failed_exhausted','suppressed','expired','legacy_reported','legacy_hold')`,
    ),
    check(
      'CK_mail_purpose',
      sql`${table.purpose} in ('welcome','notice_optional','lock_alert','recovery_user','recovery_admin','direct','legacy')`,
    ),
    check(
      'CK_mail_fence',
      sql`(${table.state} in ('preparing','dispatching')) = (${table.workerIncarnation} is not null) and (${table.state} in ('preparing','dispatching')) = (${table.deadlineAt} is not null)`,
    ),
    check(
      'CK_mail_terminal',
      sql`(${table.state} not in ('queued','preparing','dispatching','retry_wait')) = (${table.terminalAt} is not null)`,
    ),
    check(
      'CK_mail_identity',
      sql`(${table.origin} = 'legacy' and ${table.purpose} = 'legacy' and ${table.state} in ('legacy_reported','legacy_hold')) or (${table.origin} <> 'legacy' and ${table.purpose} <> 'legacy' and ${table.intentKey} is not null and ${table.cycle} >= 1)`,
    ),
    index('IDX_mail_createdAt').on(table.createdAt),
    index('IDX_mail_updatedAt').on(table.updatedAt),
    index('IDX_mail_deletedAt').on(table.deletedAt),
  ],
);

export const mailPayloadNonceSeq = pgSequence('mail_payload_nonce_seq', {
  startWith: 1,
  increment: 1,
  cache: 1,
  cycle: false,
});

export const deliveryOutbox = pgTable(
  'delivery_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventType: text('eventType').notNull().default('mail.submit'),
    schemaVersion: integer('schemaVersion').notNull().default(1),
    mailId: uuid('mailId')
      .notNull()
      .references(() => mail.id, { onDelete: 'restrict' }),
    cycle: integer('cycle').notNull(),
    state: text('state', { enum: ['ready', 'leased', 'published', 'consumed', 'parked', 'closed'] })
      .notNull()
      .default('ready'),
    generation: integer('generation').notNull().default(0),
    owner: uuid('owner'),
    leaseUntil: timestamp('leaseUntil', { withTimezone: true }),
    publishCount: integer('publishCount').notNull().default(0),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    nextCheckAt: timestamp('nextCheckAt', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('publishedAt', { withTimezone: true }),
    closedAt: timestamp('closedAt', { withTimezone: true }),
    reasonCode: varchar('reasonCode', { length: 64 }),
  },
  (t) => [
    unique('UQ_delivery_outbox_cycle').on(t.mailId, t.cycle),
    index('IDX_delivery_outbox_due')
      .on(t.nextCheckAt, t.id)
      .where(sql`${t.state} in ('ready','leased','published')`),
    index('IDX_delivery_outbox_closed')
      .on(t.closedAt, t.id)
      .where(sql`${t.state} in ('consumed','closed')`),
    check(
      'CK_outbox_protocol',
      sql`${t.eventType} = 'mail.submit' and ${t.schemaVersion} = 1 and ${t.cycle} >= 1 and ${t.generation} >= 0 and ${t.publishCount} >= 0`,
    ),
    check('CK_outbox_state', sql`${t.state} in ('ready','leased','published','consumed','parked','closed')`),
    check(
      'CK_outbox_owner',
      sql`(${t.state} = 'leased') = (${t.owner} is not null) and (${t.state} = 'leased') = (${t.leaseUntil} is not null)`,
    ),
  ],
);

export const mailAttempt = pgTable(
  'mail_attempt',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mailId: uuid('mailId')
      .notNull()
      .references(() => mail.id, { onDelete: 'restrict' }),
    cycle: integer('cycle').notNull(),
    workerIncarnation: uuid('workerIncarnation').notNull(),
    preparingAt: timestamp('preparingAt', { withTimezone: true }).notNull().defaultNow(),
    dispatchStartedAt: timestamp('dispatchStartedAt', { withTimezone: true }),
    finishedAt: timestamp('finishedAt', { withTimezone: true }),
    outcome: varchar('outcome', { length: 64 }),
    reasonCode: varchar('reasonCode', { length: 64 }),
    acceptedCount: integer('acceptedCount'),
    rejectedCount: integer('rejectedCount'),
  },
  (t) => [
    unique('UQ_mail_attempt_cycle').on(t.mailId, t.cycle),
    index('IDX_mail_attempt_finished')
      .on(t.finishedAt, t.id)
      .where(sql`${t.finishedAt} is not null`),
    check(
      'CK_mail_attempt_counts',
      sql`${t.cycle} >= 1 and coalesce(${t.acceptedCount},0) >= 0 and coalesce(${t.rejectedCount},0) >= 0`,
    ),
  ],
);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
export const mailPayload = pgTable(
  'mail_payload',
  {
    mailId: uuid('mailId')
      .primaryKey()
      .references(() => mail.id, { onDelete: 'cascade' }),
    format: integer('format').notNull().default(1),
    keyId: varchar('keyId', { length: 64 }).notNull(),
    nonce: bytea('nonce').notNull(),
    tag: bytea('tag').notNull(),
    ciphertext: bytea('ciphertext').notNull(),
    expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('IDX_mail_payload_expiry').on(t.expiresAt, t.mailId),
    check(
      'CK_mail_payload_shape',
      sql`${t.format} = 1 and octet_length(${t.nonce}) = 12 and octet_length(${t.tag}) = 16 and octet_length(${t.ciphertext}) between 1 and 32768`,
    ),
  ],
);

export const mailOperatorAction = pgTable(
  'mail_operator_action',
  {
    requestId: uuid('requestId').primaryKey(),
    mailRef: uuid('mailRef').notNull(),
    replacementMailRef: uuid('replacementMailRef'),
    expectedCycle: integer('expectedCycle').notNull(),
    actorId: text('actorId').notNull(),
    requestKeyId: varchar('requestKeyId', { length: 64 }).notNull(),
    requestDigest: text('requestDigest').notNull(),
    action: text('action', { enum: ['rearm_publication', 'close_case', 'replace_proven_unsent'] }).notNull(),
    reason: varchar('reason', { length: 64 }).notNull(),
    evidenceRef: uuid('evidenceRef'),
    duplicateRiskAcknowledged: boolean('duplicateRiskAcknowledged').notNull().default(false),
    decidedAt: timestamp('decidedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('UQ_mail_operator_replacement')
      .on(t.mailRef, t.expectedCycle)
      .where(sql`${t.action} = 'replace_proven_unsent'`),
    index('IDX_mail_operator_date').on(t.decidedAt, t.requestId),
    check(
      'CK_mail_operator_action',
      sql`${t.action} in ('rearm_publication','close_case','replace_proven_unsent') and ${t.expectedCycle} >= 0 and (${t.action} <> 'replace_proven_unsent' or (${t.duplicateRiskAcknowledged} and ${t.evidenceRef} is not null))`,
    ),
  ],
);
