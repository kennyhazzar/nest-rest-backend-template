import { ConfigService } from '@nestjs/config';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@/common/drizzle/schema';
import { PasswordServiceAdapter } from '@libs/auth/password-service.adapter';
import { MigrationService } from '@/modules/migration/migration.service';
import { UserSeedService } from '@/modules/migration/user-seed.service';
import { RolesSeedService } from '@/modules/migration/roles-seed.service';
import { NotificationTemplateSeedService } from '@/modules/migration/notification-template-seed.service';
import { RolePermissionRepositoryDrizzle } from '@/modules/users/infrastructure/repositories/drizzle/role-permission-repository.drizzle';
import { RoleType } from '@/enums/role-type.enum';
import { withEnvironment } from '../infrastructure/environment.cjs';
import { assertOwnedDatabase } from '../infrastructure/ownership.cjs';
import { runOwnedMigrations } from '../infrastructure/migrations.cjs';

type Context = Awaited<ReturnType<typeof import('../infrastructure/environment.cjs').createEnvironment>>;
async function seedFixture(
  run: (ctx: Context, pool: Pool, db: NodePgDatabase<typeof schema>, service: MigrationService) => Promise<void>,
) {
  await withEnvironment('integration', async (ctx) => {
    const pool = new Pool({ ...ctx.dsn, connectionTimeoutMillis: 5000, query_timeout: 15000 });
    try {
      const client = await pool.connect();
      try {
        await assertOwnedDatabase(client, ctx.dsn, ctx.proofPath);
      } finally {
        client.release();
      }
      const config = new ConfigService(ctx.config),
        db = drizzle(pool, { schema });
      const service = new MigrationService(
        db,
        new UserSeedService(config, new PasswordServiceAdapter(config)),
        new RolesSeedService(),
        new NotificationTemplateSeedService(),
      );
      await run(ctx, pool, db, service);
    } finally {
      await pool.end();
    }
  });
}

describe('transactional template seed on disposable PostgreSQL', () => {
  it('preserves the M2 meaning of nullable blocked on the same legacy administrator', async () => {
    await seedFixture(async (ctx, pool, _db, seed) => {
      await runOwnedMigrations(ctx.signal, '0001');
      const role = (
        await pool.query("INSERT INTO user_role(name,type) VALUES ('owned legacy administrator','admin') RETURNING id")
      ).rows[0].id;
      const account = (
        await pool.query(
          'INSERT INTO "user"(email,name,surname,"roleId",blocked,verified,"tokenVersion") VALUES ($1,$2,$2,$3,NULL,true,7) RETURNING id',
          ['legacy-admin@example.invalid', 'existing', role],
        )
      ).rows[0].id;
      await runOwnedMigrations(ctx.signal);
      for (const blocked of [null, false, true]) {
        await pool.query('UPDATE "user" SET blocked=$2 WHERE id=$1', [account, blocked]);
        if (blocked === true) await expect(seed.migrateAndSeed()).rejects.toThrow('BOOTSTRAP_ADMIN_REVIEW');
        else await seed.migrateAndSeed();
        const users = await pool.query(
          'SELECT id,"roleId",blocked,verified,"tokenVersion",password IS NULL AS passwordless FROM "user"',
        );
        expect(users.rows).toEqual([
          { id: account, roleId: role, blocked, verified: true, tokenVersion: 7, passwordless: true },
        ]);
        expect(
          (await pool.query('SELECT count(*)::int AS n FROM role_permission WHERE "isActive" IS TRUE')).rows[0].n,
        ).toBe(0);
      }
    });
  }, 90000);

  it('rolls back a partial bootstrap and preserves IDs, tombstones and custom/effective grants on two concurrent starts', async () => {
    await seedFixture(async (ctx, pool, db, seed) => {
      await runOwnedMigrations(ctx.signal);
      await pool.query(
        "CREATE FUNCTION m3_fail_seed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_SEED_ROLLBACK'; END $$",
      );
      await pool.query(
        'CREATE TRIGGER m3_fail_seed BEFORE INSERT ON mail_template FOR EACH ROW EXECUTE FUNCTION m3_fail_seed()',
      );
      // Keep Drizzle SQL parameters (including credential hashes) outside Jest assertion output.
      let failed = false;
      try {
        await seed.migrateAndSeed();
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
      for (const table of ['"user"', 'user_role', 'role_permission', 'mail_template', 'notification_template']) {
        expect((await pool.query('SELECT count(*)::int AS n FROM ' + table)).rows[0].n).toBe(0);
      }
      await pool.query('DROP TRIGGER m3_fail_seed ON mail_template');
      await Promise.all([seed.migrateAndSeed(), seed.migrateAndSeed()]);
      const initial = await pool.query('SELECT id FROM role_permission ORDER BY id');
      expect(initial.rowCount).toBe(48);
      expect((await pool.query('SELECT count(*)::int AS n FROM "user"')).rows[0].n).toBe(1);
      expect(await db.select({ id: schema.mailTemplate.id }).from(schema.mailTemplate)).toHaveLength(7);
      await pool.query('UPDATE role_permission SET "isActive"=false WHERE id=$1', [initial.rows[0].id]);
      await pool.query('UPDATE role_permission SET "deletedAt"=now() WHERE id=$1', [initial.rows[1].id]);
      await pool.query('DELETE FROM role_permission WHERE id=$1', [initial.rows[2].id]);
      const custom = (
        await pool.query(
          "INSERT INTO role_permission(\"roleType\",action,subject,description) VALUES('public','read','UserAdmin','custom') RETURNING id",
        )
      ).rows[0].id;
      await pool.query("INSERT INTO user_role(name,type,description) VALUES ('custom user role','user','original')");
      await pool.query('UPDATE mail_template SET "deletedAt"=now() WHERE name=\'welcome\'');
      await pool.query("UPDATE notification_template SET content='edited',\"isActive\"=false WHERE name='welcome'");
      await Promise.all([seed.migrateAndSeed(), seed.migrateAndSeed()]);
      const rows = await pool.query(
        'SELECT id,"isActive" AS enabled,"deletedAt" IS NOT NULL AS deleted,"systemKey" AS key FROM role_permission',
      );
      expect(rows.rowCount).toBe(49);
      expect(rows.rows.find((v) => v.id === initial.rows[0].id)?.enabled).toBe(false);
      expect(rows.rows.find((v) => v.id === initial.rows[1].id)?.deleted).toBe(true);
      expect(rows.rows.find((v) => v.id === custom)).toMatchObject({ key: null, enabled: true });
      expect(rows.rows.filter((v) => v.enabled === false)).toHaveLength(2);
      expect(
        (await pool.query('SELECT "deletedAt" IS NOT NULL AS dead FROM mail_template WHERE name=\'welcome\'')).rows[0]
          .dead,
      ).toBe(true);
      expect(
        (await pool.query('SELECT content,"isActive" FROM notification_template WHERE name=\'welcome\'')).rows[0],
      ).toMatchObject({ content: 'edited', isActive: false });
      expect(
        (await pool.query("SELECT description FROM user_role WHERE name='custom user role'")).rows[0].description,
      ).toBe('original');
      const selected = (
        await pool.query('SELECT id FROM role_permission WHERE "roleType"=\'user\' AND "systemKey" IS NOT NULL')
      ).rows;
      const customUser = (
        await pool.query(
          "INSERT INTO role_permission(\"roleType\",action,subject) VALUES ('user','read','UserAdmin') RETURNING id",
        )
      ).rows[0].id;
      await new RolePermissionRepositoryDrizzle(db).deleteByRoleType(RoleType.USER);
      await seed.migrateAndSeed();
      const removed = await pool.query(
        'SELECT id FROM role_permission WHERE id=ANY($1::uuid[]) AND "deletedAt" IS NOT NULL',
        [selected.map((row) => row.id)],
      );
      expect(removed.rowCount).toBe(selected.length);
      expect((await pool.query('SELECT id FROM role_permission WHERE id=$1', [customUser])).rowCount).toBe(0);
    });
  }, 90000);

  it('keeps installed ownership and cannot promote an existing user through bootstrap', async () => {
    await seedFixture(async (ctx, pool, _db, seed) => {
      await runOwnedMigrations(ctx.signal, '0001');
      const {
        rows: [role],
      } = await pool.query("INSERT INTO user_role(name,type) VALUES ('original custom','user') RETURNING id");
      await pool.query('INSERT INTO "user"(email,name,surname,"roleId",verified) VALUES ($1,$2,$2,$3,true)', [
        ctx.config.admin.email,
        'existing',
        role.id,
      ]);
      await runOwnedMigrations(ctx.signal);
      await expect(seed.migrateAndSeed()).rejects.toThrow('BOOTSTRAP_ADMIN_REVIEW');
      expect((await pool.query('SELECT "roleId" FROM "user"')).rows[0].roleId).toBe(role.id);
      expect((await pool.query('SELECT count(*)::int AS n FROM role_permission')).rows[0].n).toBe(0);
      const admin = (
        await pool.query("INSERT INTO user_role(name,type) VALUES ('legacy assigned admin','admin') RETURNING id")
      ).rows[0].id;
      await pool.query('INSERT INTO "user"(email,name,surname,"roleId",verified) VALUES ($1,$2,$2,$3,true)', [
        'imported-admin@example.invalid',
        'existing admin',
        admin,
      ]);
      await seed.migrateAndSeed();
      expect(
        (await pool.query('SELECT count(*)::int AS n FROM role_permission WHERE "isActive" IS TRUE')).rows[0].n,
      ).toBe(0);
      expect((await pool.query('SELECT count(*)::int AS n FROM role_permission')).rows[0].n).toBe(48);
      expect((await pool.query('SELECT count(*)::int AS n FROM mail_template')).rows[0].n).toBe(0);
      expect(
        (await pool.query('SELECT "systemKey" FROM user_role WHERE id=$1', [role.id])).rows[0].systemKey,
      ).toBeNull();
    });
  }, 90000);
});
