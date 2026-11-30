import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import Redis from 'ioredis';
import { eq, sql } from 'drizzle-orm';
import { RoleType } from '../../apps/backend/src/enums/role-type.enum';
import { UserRoleRepositoryDrizzle } from '../../apps/backend/src/modules/users/infrastructure/repositories/drizzle/user-role-repository.drizzle';
import * as schema from '../../apps/backend/src/common/drizzle/schema';
import { assertTestDatabaseOwned, closeTestDb, getTestDb, runMigrations, truncateAll } from '../setup/database';
import { parseTestDsn } from '../infrastructure/ownership.cjs';

describe('Disposable PostgreSQL and Redis infrastructure', () => {
  afterAll(async () => {
    await closeTestDb();
  });

  it('proves the real Docker and PostgreSQL instance before accessing test data', async () => {
    await expect(assertTestDatabaseOwned()).resolves.toBeUndefined();
    const db = await getTestDb();
    const result = await db.execute<{ database: string }>(sql`SELECT current_database() AS database`);
    expect(result.rows[0].database).toBe(parseTestDsn().database);
  });

  it('applies committed migrations on the clean database and records them once', async () => {
    await runMigrations();
    const db = await getTestDb();
    const first = await db.execute<{ hash: string }>(sql`SELECT hash FROM drizzle.__drizzle_migrations ORDER BY id`);
    const journal = JSON.parse(
      readFileSync(path.resolve(__dirname, '../../drizzle/migrations/meta/_journal.json'), 'utf8'),
    ) as { entries: unknown[] };
    expect(first.rows).toHaveLength(journal.entries.length);
    const tables = await db.execute<{ challenge: string; mail: string }>(
      sql`SELECT to_regclass('public.captcha_challenge') AS challenge, to_regclass('public.mail') AS mail`,
    );
    expect(tables.rows[0]).toEqual({ challenge: 'captcha_challenge', mail: 'mail' });
    await runMigrations();
    expect(
      (await db.execute<{ hash: string }>(sql`SELECT hash FROM drizzle.__drizzle_migrations ORDER BY id`)).rows,
    ).toEqual(first.rows);
  });

  it('executes real repository create, read, update, and soft-delete operations', async () => {
    const db = await getTestDb();
    const repository = new UserRoleRepositoryDrizzle(db);
    const name = `integration-${randomBytes(6).toString('hex')}`;
    const created = await repository.create({ name, type: RoleType.USER, description: 'M0 disposable role' });
    expect((await repository.findById(created.id))?.name).toBe(name);
    await repository.update(created.id, { description: 'Updated in PostgreSQL' });
    expect((await repository.findById(created.id))?.description).toBe('Updated in PostgreSQL');
    await repository.delete(created.id);
    expect(await repository.findById(created.id)).toBeNull();
    const rows = await db.select().from(schema.userRole).where(eq(schema.userRole.id, created.id));
    expect(rows[0].deletedAt).toBeInstanceOf(Date);
  });

  it('refuses cleanup with a forged ownership proof and leaves the data intact', async () => {
    const db = await getTestDb();
    const [role] = await db
      .insert(schema.userRole)
      .values({ name: `safety-${randomBytes(6).toString('hex')}`, type: RoleType.USER })
      .returning();
    const [user] = await db
      .insert(schema.user)
      .values({
        email: `${randomBytes(6).toString('hex')}@example.test`,
        roleId: role.id,
        name: 'Safety',
        surname: 'Probe',
      })
      .returning();
    const original = process.env.TEST_PROOF_FILE;
    if (!original) throw new Error('Runner proof is required');
    const forged = path.join(path.dirname(original), 'forged-ownership.json');
    const value = JSON.parse(readFileSync(original, 'utf8')) as Record<string, unknown>;
    writeFileSync(forged, JSON.stringify({ ...value, nonce: '0'.repeat(64) }), { mode: 0o600 });
    try {
      process.env.TEST_PROOF_FILE = forged;
      await expect(truncateAll()).rejects.toThrow(/Docker identity/);
      expect(await db.select().from(schema.user).where(eq(schema.user.id, user.id))).toHaveLength(1);
    } finally {
      process.env.TEST_PROOF_FILE = original;
      unlinkSync(forged);
    }
    await truncateAll();
    expect(await db.select().from(schema.user).where(eq(schema.user.id, user.id))).toHaveLength(0);
    expect(await db.select().from(schema.userRole).where(eq(schema.userRole.id, role.id))).toHaveLength(1);
  });

  it('refuses a real database with a missing ownership marker', async () => {
    const client = new Client({ ...parseTestDsn(), connectionTimeoutMillis: 5000, query_timeout: 5000 });
    await assertTestDatabaseOwned();
    await client.connect();
    try {
      await client.query('ALTER TABLE codex_test_provenance.owner RENAME TO owner_saved');
      await expect(truncateAll()).rejects.toThrow(/ownership marker is missing/);
    } finally {
      await client.query('ALTER TABLE codex_test_provenance.owner_saved RENAME TO owner');
      await client.end();
    }
    await expect(assertTestDatabaseOwned()).resolves.toBeUndefined();
  });

  it('round-trips a scoped key through the real disposable Redis', async () => {
    const url = process.env.TEST_REDIS_URL;
    const runId = process.env.TEST_RUN_ID;
    if (!url || !runId) throw new Error('Disposable Redis configuration is required');
    const redis = new Redis(url, { maxRetriesPerRequest: 1, connectTimeout: 5000, retryStrategy: () => null });
    const key = `${runId}:integration:${randomBytes(6).toString('hex')}`;
    try {
      expect(await redis.get(`${runId}:owner`)).toMatch(/^[a-f0-9]{64}$/);
      expect(await redis.set(key, 'real-redis', 'EX', 30)).toBe('OK');
      expect(await redis.get(key)).toBe('real-redis');
    } finally {
      await redis.del(key);
      await redis.quit();
    }
  });
});
