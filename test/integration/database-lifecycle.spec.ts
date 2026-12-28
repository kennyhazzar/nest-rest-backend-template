import { randomInt } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { createDrizzleConnection } from '@libs/database/runtime-pool';
import { assertTestDatabaseOwned } from '../setup/database';
import { parseTestDsn } from '../infrastructure/ownership.cjs';

describe('Runtime PostgreSQL leases on disposable sessions', () => {
  beforeAll(async () => {
    await assertTestDatabaseOwned();
  });

  it.each(['backend', 'auth-service'] as const)(
    'sets and enforces the %s limits and recovers after a real lock timeout',
    async (role) => {
      const dsn = parseTestDsn();
      const config = new ConfigService({
        host: { environment: 'test' },
        database: {
          host: dsn.host,
          port: dsn.port,
          username: dsn.user,
          password: dsn.password,
          db: dsn.database,
          poolMax: 1,
        },
      });
      const db = createDrizzleConnection(config, role, {});
      const blocker = new Client({ ...dsn, connectionTimeoutMillis: 5000, query_timeout: 5000 });
      const key = randomInt(1, 2147483647);
      try {
        await blocker.connect();
        await blocker.query('SELECT pg_advisory_lock($1::bigint)', [key]);
        const settings = await db.execute<{
          version: number;
          lock: string;
          statement: string;
          idle: string;
          transaction: string | null;
        }>(sql`
        SELECT current_setting('server_version_num')::integer AS version,
          current_setting('lock_timeout') AS lock,
          current_setting('statement_timeout') AS statement,
          current_setting('idle_in_transaction_session_timeout') AS idle,
          current_setting('transaction_timeout',true) AS transaction`);
        const backend = role === 'backend';
        expect(settings.rows[0]).toMatchObject({
          lock: '1s',
          statement: backend ? '5s' : '3s',
          idle: backend ? '8s' : '5s',
          transaction: settings.rows[0].version >= 170000 ? (backend ? '10s' : '6s') : null,
        });
        await expect(
          db.transaction(async (tx) => {
            expect(await db.probeDatabase()).toBe(false);
            await tx.execute(sql`SELECT pg_advisory_xact_lock(${key}::bigint)`);
          }),
        ).rejects.toMatchObject({ cause: { code: '55P03' } });
        expect(db.$client.totalCount).toBe(0);
        expect(await db.probeDatabase()).toBe(true);
        expect(await db.transaction((tx) => tx.transaction(async () => 7))).toBe(7);
      } finally {
        await Promise.all([blocker.end(), db.onApplicationShutdown()]);
      }
    },
  );
});
