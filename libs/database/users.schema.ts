import {
  pgTable,
  uuid,
  varchar,
  boolean,
  text,
  timestamp,
  integer,
  index,
  uniqueIndex,
  pgEnum,
  jsonb,
  check,
  foreignKey,
  unique,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Enums
export const roleTypeEnum = pgEnum('RoleType', ['admin', 'manager', 'user', 'public']);
export const actionsEnum = pgEnum('Actions', ['create', 'read', 'update', 'delete']);
export const subjectsEnum = pgEnum('Subjects', [
  'User',
  'UserAdmin',
  'UserRole',
  'File',
  'FileAdmin',
  'Notification',
  'AdminDashboard',
  'AdminAccessLog',
  'AdminSettings',
  'CaptchaAdmin',
]);
export const genderEnum = pgEnum('Gender', ['male', 'female']);
export const themeEnum = pgEnum('Theme', ['light', 'dark', 'auto', 'system']);
// user_role table
export const userRole = pgTable(
  'user_role',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deletedAt', { withTimezone: true }),
    name: varchar('name', { length: 100 }).notNull().unique(),
    systemKey: text('systemKey').unique(),
    description: varchar('description', { length: 255 }).default(''),
    type: roleTypeEnum('type').notNull().default('user'),
  },
  (table) => [
    index('idx_user_role_type').on(table.type),
    index('IDX_user_role_createdAt').on(table.createdAt),
    index('IDX_user_role_updatedAt').on(table.updatedAt),
    index('IDX_user_role_deletedAt').on(table.deletedAt),
  ],
);

// user table
export const user = pgTable(
  'user',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deletedAt', { withTimezone: true }),
    email: varchar('email', { length: 100 }).notNull(),
    forgotConfirmKey: varchar('forgotConfirmKey'),
    emailConfirmKey: varchar('emailConfirmKey'),
    verified: boolean('verified').default(false),
    password: varchar('password', { length: 255 }),
    name: varchar('name', { length: 100 }).notNull(),
    surname: varchar('surname', { length: 100 }).notNull(),
    middleName: varchar('middleName', { length: 100 }),
    phone: varchar('phone', { length: 20 }),
    roleId: uuid('roleId')
      .notNull()
      .references(() => userRole.id, { onDelete: 'set null' }),
    gender: genderEnum('gender').default('male'),
    birthday: timestamp('birthday', { withTimezone: true }),
    blocked: boolean('blocked').default(false),
    failedLoginAttempts: integer('failedLoginAttempts').default(0).notNull(),
    failedLoginWindowStartedAt: timestamp('failedLoginWindowStartedAt', { withTimezone: true }),
    lockedUntil: timestamp('lockedUntil', { withTimezone: true }),
    tokenVersion: integer('tokenVersion').default(1).notNull(),
    country: varchar('country', { length: 2 }).default('RU'),
    language: varchar('language', { length: 6 }).default('ru'),
    locale: varchar('locale', { length: 6 }).default('ru_RU'),
    theme: themeEnum('theme').default('light'),
    notificationChannels: jsonb('notificationChannels').$type<string[]>(),
  },
  (table) => [
    uniqueIndex('uniq_user_email').on(table.email),
    index('IDX_user_createdAt').on(table.createdAt),
    index('IDX_user_updatedAt').on(table.updatedAt),
    index('IDX_user_deletedAt').on(table.deletedAt),
  ],
);

// role_permission table
export const rolePermission = pgTable(
  'role_permission',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deletedAt', { withTimezone: true }),
    roleType: roleTypeEnum('roleType').notNull(),
    systemKey: text('systemKey').unique(),
    action: actionsEnum('action').notNull(),
    subject: subjectsEnum('subject').notNull(),
    description: varchar('description', { length: 255 }),
    isActive: boolean('isActive').default(true),
  },
  (table) => [
    unique('UQ_permission_role_action_subject').on(table.roleType, table.action, table.subject),
    index('isactive_role_idx').on(table.isActive, table.roleType),
    index('isactive_role_permission_idx').on(table.isActive, table.roleType, table.action, table.subject),
    index('IDX_role_permission_createdAt').on(table.createdAt),
    index('IDX_role_permission_updatedAt').on(table.updatedAt),
    index('IDX_role_permission_deletedAt').on(table.deletedAt),
  ],
);

export const authSession = pgTable(
  'auth_session',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('userId')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    tokenVersion: integer('tokenVersion').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revokedAt', { withTimezone: true }),
  },
  (table) => [
    unique('UQ_auth_session_id_user').on(table.id, table.userId),
    index('IDX_auth_session_expiry_id').on(table.expiresAt, table.id),
    index('IDX_auth_session_user').on(table.userId),
    check('CK_auth_session_epoch', sql`${table.tokenVersion} >= 1`),
    check('CK_auth_session_expiry', sql`${table.expiresAt} > ${table.createdAt}`),
  ],
);

// One live refresh generation per stable session/family.
export const refresh = pgTable(
  'refresh',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deletedAt', { withTimezone: true }),
    userId: uuid('userId')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    sessionId: uuid('sessionId').notNull(),
    tokenDigest: text('tokenDigest').notNull(),
    consumedAt: timestamp('consumedAt', { withTimezone: true }),
    expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
    isRevoked: boolean('isRevoked').default(false).notNull(),
    fingerprint: text('fingerprint').notNull(),
    userAgent: text('userAgent').notNull(),
  },
  (table) => [
    foreignKey({
      name: 'FK_refresh_session_user',
      columns: [table.sessionId, table.userId],
      foreignColumns: [authSession.id, authSession.userId],
    }).onDelete('cascade'),
    index('IDX_refresh_user_all').on(table.userId),
    index('IDX_refresh_family_all').on(table.sessionId, table.userId),
    index('IDX_refresh_expiry_id').on(table.expiresAt, table.id),
    uniqueIndex('UQ_refresh_digest').on(table.tokenDigest),
    uniqueIndex('UQ_refresh_live_session')
      .on(table.sessionId)
      .where(sql`${table.consumedAt} IS NULL AND ${table.isRevoked} = false AND ${table.deletedAt} IS NULL`),
    check('CK_refresh_digest', sql`${table.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    index('IDX_refresh_createdAt').on(table.createdAt),
    index('IDX_refresh_updatedAt').on(table.updatedAt),
    index('IDX_refresh_deletedAt').on(table.deletedAt),
  ],
);

// password_reset_token table
export const passwordResetToken = pgTable(
  'password_reset_token',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    userId: uuid('userId')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    tokenDigest: text('tokenDigest').notNull().unique(),
    tokenVersion: integer('tokenVersion').notNull(),
    revokedAt: timestamp('revokedAt', { withTimezone: true }),
    expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
    isUsed: boolean('isUsed').default(false).notNull(),
  },
  (table) => [
    index('IDX_prt_userId').on(table.userId),
    index('IDX_prt_expiresAt').on(table.expiresAt),
    uniqueIndex('IDX_prt_token').on(table.tokenDigest),
    check('CK_prt_digest', sql`${table.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    check('CK_prt_epoch', sql`${table.tokenVersion} >= 1`),
  ],
);

// magic_link_token table
export const magicLinkToken = pgTable(
  'magic_link_token',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deletedAt', { withTimezone: true }),
    email: varchar('email', { length: 255 }).notNull(),
    tokenDigest: text('tokenDigest').notNull().unique(),
    expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
    isUsed: boolean('isUsed').default(false),
    fingerprint: text('fingerprint').notNull(),
    userAgent: text('userAgent').notNull(),
  },
  (table) => [
    index('IDX_magic_link_token_email').on(table.email),
    index('IDX_magic_link_token_expires').on(table.expiresAt),
    uniqueIndex('IDX_magic_link_token_token').on(table.tokenDigest),
    check('CK_magic_digest', sql`${table.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    index('IDX_magic_link_token_createdAt').on(table.createdAt),
    index('IDX_magic_link_token_updatedAt').on(table.updatedAt),
    index('IDX_magic_link_token_deletedAt').on(table.deletedAt),
  ],
);

export const templateSeedState = pgTable(
  'template_seed_state',
  {
    id: boolean('id').primaryKey().default(true),
    mode: text('mode', { enum: ['fresh_pending', 'existing', 'initialized'] }).notNull(),
    catalogVersion: integer('catalogVersion').notNull().default(0),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('CK_seed_singleton', sql`${table.id}`),
    check('CK_seed_mode', sql`${table.mode} in ('fresh_pending','existing','initialized')`),
    check('CK_seed_version', sql`${table.catalogVersion} >= 0`),
  ],
);
