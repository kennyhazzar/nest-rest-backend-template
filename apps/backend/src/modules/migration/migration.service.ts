import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { catalogVersion as CATALOG_VERSION } from '@libs/database/schema-head.cjs';
import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import * as schema from '@/common/drizzle/schema';
import { UserSeedService } from './user-seed.service';
import { RolesSeedService } from './roles-seed.service';
import { NotificationTemplateSeedService, notificationDefaults } from './notification-template-seed.service';
import { mailTemplateDefaults } from '@/modules/mail/infrastructure/services/template-seed.service';
import { rolePermissionsConfig, rolesConfig } from './configs/roles.config';

type SeedMode = 'local' | 'install' | 'restart';
const CATALOG_SHA256 = '6097a836f080a37a5e46eea0bce46d487144f8dc95a7f323903d1da6d328aea0';

@Injectable()
export class MigrationService {
  constructor(
    @Inject(DRIZZLE_CONNECTION) private readonly db: NodePgDatabase<typeof schema>,
    private readonly users: UserSeedService,
    private readonly roles: RolesSeedService,
    private readonly templates: NotificationTemplateSeedService,
  ) {}

  async migrateAndSeed(mode: SeedMode = 'local'): Promise<void> {
    try {
      await this.applyCatalog(mode);
      return;
    } catch (error) {
      if (error instanceof Error && /^(?:BOOTSTRAP_[A-Z_]+|SEED_[A-Z_]+|admin\.passwordWeak)$/.test(error.message))
        throw error;
    }
    // Driver error causes can contain bootstrap credentials or their hashes.
    throw new Error('SEED_WRITE_FAILED');
  }

  private async applyCatalog(mode: SeedMode): Promise<void> {
    const bytes = JSON.stringify([
      CATALOG_VERSION,
      rolesConfig,
      rolePermissionsConfig,
      mailTemplateDefaults,
      notificationDefaults,
    ]);
    if (createHash('sha256').update(bytes).digest('hex') !== CATALOG_SHA256) throw new Error('SEED_CATALOG_CHECKSUM');
    const { templateSeedState: state } = schema;
    const [snapshot] = await this.db.select({ mode: state.mode }).from(state).where(eq(state.id, true));
    if (!snapshot) throw new Error('SEED_STATE_MISSING');
    // Argon2 runs outside the transaction. Recheck provenance after obtaining the singleton lock.
    if (mode === 'restart' && snapshot.mode !== 'initialized') throw new Error('SEED_STATE_INVALID');
    const candidate = await this.users.prepare(snapshot.mode === 'fresh_pending', mode === 'install');
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      const [current] = await tx.select().from(state).where(eq(state.id, true)).for('update');
      if (!current || current.catalogVersion > CATALOG_VERSION) throw new Error('SEED_CATALOG_INCOMPATIBLE');
      if (mode === 'restart' && (current.mode !== 'initialized' || current.catalogVersion !== CATALOG_VERSION))
        throw new Error('SEED_CATALOG_INCOMPATIBLE');
      if (mode === 'install' && snapshot.mode !== current.mode) throw new Error('SEED_STATE_CHANGED');
      const fresh = current.mode === 'fresh_pending';
      if (fresh) {
        await tx.execute(sql`LOCK TABLE "user",user_role,role_permission,mail_template,notification_template,
          mail,notification,captcha_template,captcha_policy,file,system_setting,access_log,magic_link_token IN SHARE ROW EXCLUSIVE MODE`);
        const { rows } = await tx.execute<{ occupied: boolean }>(sql`SELECT
          EXISTS(SELECT FROM "user") OR EXISTS(SELECT FROM user_role) OR EXISTS(SELECT FROM role_permission)
          OR EXISTS(SELECT FROM mail_template) OR EXISTS(SELECT FROM notification_template)
          OR EXISTS(SELECT FROM mail) OR EXISTS(SELECT FROM notification) OR EXISTS(SELECT FROM captcha_template)
          OR EXISTS(SELECT FROM captcha_policy) OR EXISTS(SELECT FROM file) OR EXISTS(SELECT FROM system_setting)
          OR EXISTS(SELECT FROM access_log) OR EXISTS(SELECT FROM magic_link_token) AS occupied`);
        if (!candidate || rows[0].occupied) throw new Error('BOOTSTRAP_EXISTING_DATA');
      }
      await this.roles.apply(tx, fresh);
      await this.users.apply(tx, fresh ? candidate : undefined);
      // Version-one defaults missing on an upgraded installation can represent an intentional deletion.
      // A working login can restore missing catalog grants disabled, never initialize
      // the singleton, create an administrator, or recreate historic templates.
      if (mode === 'restart') return;
      await this.templates.apply(tx, fresh ? 0 : Math.max(1, current.catalogVersion));
      await tx
        .update(state)
        .set({ mode: 'initialized', catalogVersion: CATALOG_VERSION, updatedAt: sql`now()` })
        .where(eq(state.id, true));
    });
  }
}
