import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@/common/drizzle/schema';
import { PasswordServiceAdapter } from '@libs/auth/password-service.adapter';
import { deliveryOutbox, mail, mailTemplate } from '@libs/database/delivery.schema';
import { MailTemplateType } from '@/modules/mail/domain';
import { TemplateRepositoryDrizzle } from '@/modules/mail/infrastructure/repositories/template.repository.drizzle';
import { checkMailTemplates } from '@/modules/mail/infrastructure/templates/template-preflight';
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
  it('checks a read-only template cutover, concurrent reactivation and pending delivery compatibility', async () => {
    await seedFixture(async (ctx, pool, db, seed) => {
      await runOwnedMigrations(ctx.signal);
      const repo = new TemplateRepositoryDrizzle(db);
      const name = MailTemplateType.WELCOME;
      const formatError = 'unsupported_template_format';
      const content = '<mjml><mj-body /></mjml>';
      await expect(repo.create({ name, content, subject: 'Fixture' })).rejects.toThrow(formatError);
      await seed.migrateAndSeed();
      await expect(checkMailTemplates(drizzle(pool), ctx.dsn.user, ctx.dsn.user)).rejects.toThrow('operator_forbidden');
      const actor = 'template_op_' + randomBytes(8).toString('hex');
      const password = randomBytes(32).toString('hex');
      await pool.query('CREATE ROLE m3_delivery_operator NOLOGIN');
      await pool.query('CREATE ROLE ' + actor + " LOGIN PASSWORD '" + password + "'");
      await pool.query('GRANT m3_delivery_operator TO ' + actor);
      const operator = new Pool({
        ...ctx.dsn,
        user: actor,
        password,
        max: 1,
        connectionTimeoutMillis: 5000,
        query_timeout: 15000,
      });
      const check = () => checkMailTemplates(drizzle(operator), ctx.dsn.user, actor);
      const current = async () => (await db.select().from(mailTemplate).where(eq(mailTemplate.name, name)))[0];
      try {
        await expect(check()).rejects.toThrow();
        await pool.query('GRANT SELECT(name,"isActive","deletedAt",content) ON mail_template TO ' + actor);
        await pool.query('GRANT SELECT(id,"templateKey",purpose,origin,state,"expiresAt",cycle) ON mail TO ' + actor);
        await pool.query('GRANT SELECT("mailId",cycle,state) ON delivery_outbox TO ' + actor);
        const initial = await check();
        expect(initial.ok).toBe(true);
        expect(initial.templates).toHaveLength(7);
        expect(initial.templates.filter((r) => r.status === 'fallback')).toHaveLength(4);
        await pool.query('ALTER TABLE mail ENABLE ROW LEVEL SECURITY');
        try {
          await expect(check()).rejects.toThrow();
        } finally {
          await pool.query('ALTER TABLE mail DISABLE ROW LEVEL SECURITY');
        }
        const notice = eq(mailTemplate.name, MailTemplateType.NOTIFICATION);
        for (const body of ['{{!comment}}', '{{#if content}}{{content}}{{/if}}']) {
          await db.update(mailTemplate).set({ content: body }).where(notice);
          await expect(check()).resolves.toMatchObject({
            ok: false,
            templates: expect.arrayContaining([{ name: MailTemplateType.NOTIFICATION, status: 'render_failed' }]),
          });
        }
        await db.update(mailTemplate).set({ content: ' ' }).where(notice);
        await expect(check()).resolves.toMatchObject({ ok: true });
        await db.update(mailTemplate).set({ content: null }).where(notice);
        const contact = eq(mailTemplate.name, MailTemplateType.CONTACT_FORM);
        await db.update(mailTemplate).set({ content: '{{unknownHelper value}}' }).where(contact);
        await expect(check()).resolves.toMatchObject({
          ok: false,
          templates: expect.arrayContaining([{ name: MailTemplateType.CONTACT_FORM, status: 'render_failed' }]),
        });
        await db.update(mailTemplate).set({ content: '<p>{{value}}</p>' }).where(contact);
        await expect(check()).resolves.toMatchObject({ ok: true });
        const original = await current();
        const { id } = original;
        const target = eq(mailTemplate.id, id);
        await expect(repo.update(id, { content, subject: 'Rejected' })).rejects.toThrow(formatError);
        expect(await current()).toEqual(original);
        // Simulate records left by the former renderer, bypassing the new authoring rules.
        await db.update(mailTemplate).set({ isActive: null, content }).where(target);
        await expect(check()).resolves.toMatchObject({
          ok: false,
          templates: expect.arrayContaining([{ name, status: 'ambiguous' }]),
        });
        await db.update(mailTemplate).set({ isActive: true }).where(target);
        await expect(check()).resolves.toMatchObject({
          ok: false,
          templates: expect.arrayContaining([{ name, status: formatError }]),
        });
        await repo.update(id, { isActive: false });
        const inactive = await current();
        await expect(check()).resolves.toMatchObject({
          ok: true,
          templates: expect.arrayContaining([{ name, status: 'inactive_legacy' }]),
        });
        await Promise.all(
          ['One', 'Two'].map((subject) =>
            expect(repo.update(id, { isActive: true, subject })).rejects.toThrow(formatError),
          ),
        );
        expect(await current()).toEqual(inactive);
        const sentinel = randomUUID();
        await repo.update(id, { content: '<p>' + sentinel + ' {{userName}}</p>', subject: 'Custom', isActive: true });
        const staleEdit = await pool.query(
          'UPDATE mail_template SET content=NULL WHERE id=$1 AND content=$2 AND "isActive"=false',
          [id, content],
        );
        expect(staleEdit.rowCount).toBe(0);
        const repaired = await current();
        await seed.migrateAndSeed();
        expect(await current()).toEqual(repaired);
        const [intent] = await db
          .insert(mail)
          .values({
            to: 'fixture@example.test',
            origin: 'direct',
            intentKey: randomUUID(),
            purpose: 'direct',
            templateKey: name,
            state: 'queued',
            expiresAt: new Date(Date.now() + 3600000),
          })
          .returning();
        const pending = eq(mail.id, intent.id);
        await db.insert(deliveryOutbox).values({ mailId: intent.id, cycle: 1 });
        const publication = eq(deliveryOutbox.mailId, intent.id);
        const direct = await check();
        expect(direct).toMatchObject({ ok: false, counts: { queued: 1, directReviewRequired: 1 } });
        expect(JSON.stringify(direct).includes(sentinel)).toBe(false);
        await repo.update(id, { content: '' });
        await expect(check()).resolves.toMatchObject({ ok: false, counts: { queued: 1, directReviewRequired: 1 } });
        await db.update(mail).set({ purpose: 'welcome', origin: 'registration' }).where(pending);
        await expect(check()).resolves.toMatchObject({ ok: true, counts: { queued: 1, directReviewRequired: 0 } });
        await db.update(deliveryOutbox).set({ state: 'parked' }).where(publication);
        await expect(check()).resolves.toMatchObject({ ok: false, counts: { parked: 1 } });
        await db
          .update(deliveryOutbox)
          .set({ state: 'leased', owner: randomUUID(), leaseUntil: intent.expiresAt })
          .where(publication);
        await expect(check()).resolves.toMatchObject({ ok: false, counts: { leased: 1 } });
        await db.update(deliveryOutbox).set({ state: 'ready', owner: null, leaseUntil: null }).where(publication);
        for (const state of ['preparing', 'dispatching'] as const) {
          await db
            .update(mail)
            .set({ state, workerIncarnation: randomUUID(), deadlineAt: intent.expiresAt })
            .where(pending);
          await expect(check()).resolves.toMatchObject({ ok: false, counts: { [state]: 1 } });
        }
        await db.update(mail).set({ state: 'retry_wait', workerIncarnation: null, deadlineAt: null }).where(pending);
        await repo.delete(id);
        await expect(check()).resolves.toMatchObject({ ok: false, counts: { retry_wait: 1, unavailable: 1 } });
        await db
          .update(mail)
          .set({ expiresAt: new Date(0) })
          .where(pending);
        const final = await check();
        expect(final).toMatchObject({
          ok: true,
          counts: { expired: 1 },
          templates: expect.arrayContaining([{ name, status: 'deleted' }]),
        });
        await expect(check()).resolves.toEqual(final);
      } finally {
        await operator.end();
      }
    });
  }, 90000);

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
      await expect(seed.migrateAndSeed('restart')).rejects.toThrow('SEED_STATE_INVALID');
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
      await expect(seed.migrateAndSeed('install')).rejects.toThrow('BOOTSTRAP_ADMIN_UNEXPECTED');
      await pool.query('UPDATE template_seed_state SET "catalogVersion"=0');
      await expect(seed.migrateAndSeed('restart')).rejects.toThrow('SEED_CATALOG_INCOMPATIBLE');
      await pool.query('UPDATE template_seed_state SET "catalogVersion"=1');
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
      const before = await pool.query('SELECT * FROM template_seed_state');
      await Promise.all([seed.migrateAndSeed('restart'), seed.migrateAndSeed('restart')]);
      expect((await pool.query('SELECT * FROM template_seed_state')).rows).toEqual(before.rows);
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
