import { bigint, boolean, check, pgSchema, serial, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const migrationNamespace = pgSchema('drizzle');

// The runner creates the original tracking table before the first application migration.
export const migrationHistory = migrationNamespace.table(
  '__drizzle_migrations',
  {
    id: serial('id').primaryKey(),
    hash: text('hash').notNull(),
    createdAt: bigint('created_at', { mode: 'bigint' }).notNull(),
  },
  (t) => [unique('UQ_template_migration_when').on(t.createdAt)],
);

export const m3Upgrade = migrationNamespace.table(
  '__m3_upgrade',
  {
    id: boolean('id').primaryKey().default(true),
    cutoverAt: timestamp('cutoverAt', { withTimezone: true }).notNull().defaultNow(),
    phase: text('phase', { enum: ['converting', 'ready'] })
      .notNull()
      .default('converting'),
  },
  (t) => [
    check('CK_m3_upgrade_singleton', sql`${t.id}`),
    check('CK_m3_upgrade_phase', sql`${t.phase} in ('converting','ready')`),
  ],
);
