import { readFileSync } from 'node:fs';
import { policies } from '../infrastructure/pg-grants.cjs';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { preflightDatabase, bootstrapDatabase } from '@libs/database/connection';
import { pgOptions, verifySession } from '@libs/database/pg-policy.cjs';
import { programs, catalogVersion } from '@libs/database/schema-head.cjs';
import { loadPrograms } from '../../apps/backend/scripts/migration-executor.cjs';
import { DrizzleProvider as auth } from '../../apps/auth-service/src/drizzle.provider';
import { DrizzleProvider as backend } from '@/common/drizzle/drizzle.provider';
import { hashArgon2Password } from '@libs/auth/argon2-hash';
import { verify } from 'argon2';
import offline from '../../drizzle.config';

const database = {
  host: 'db.example.test',
  port: 5432,
  username: 'runtime',
  password: 'synthetic',
  db: 'owned',
  ssl: true,
};
const profile = { host: { environment: 'production' }, database };
const identity = {
  database: database.db,
  actor: database.username,
  writable: true,
  encrypted: true,
  privileged: false,
};

describe('PostgreSQL trust policy', () => {
  it('exercises the documented PostgreSQL grants verbatim in the disposable runner', () => {
    const runbook = readFileSync('docs/postgres-roles.md', 'utf8').replaceAll('\r\n', '\n');
    for (const sql of Object.values(policies)) expect(runbook).toContain(sql);
  });
  it('pins offline generation and the exact packaged history for all services', () => {
    expect(offline).toEqual({
      schema: './apps/backend/src/common/drizzle/schema/index.ts',
      out: './drizzle/migrations',
      dialect: 'postgresql',
    });
    expect(programs).toEqual(loadPrograms('drizzle/migrations').map(({ when, hash }) => ({ when, hash })));
    expect(catalogVersion).toBe(1);
  });

  it('uses the same normalized Argon2id material for installation without legacy keys', async () => {
    const password = 'Synthetic!a1\u0065\u0301';
    const hash = await hashArgon2Password(password);
    expect(hash.startsWith('$argon2id$v=19$m=65536,t=3,p=4$')).toBe(true);
    expect(await verify(hash, password.normalize())).toBe(true);
  });

  it.each(['backend', 'auth-service', 'bootstrap', 'preflight', 'operator', 'migrate'] as const)(
    'selects verified TLS for %s without forwarding arbitrary driver input',
    (purpose) => {
      const o = pgOptions({ ...database, connectionString: 'rejected', options: 'ignored' }, 'production', purpose);
      expect(o).not.toHaveProperty('connectionString');
      expect(o.options).toContain('search_path=');
      expect(new Client(o).ssl).toMatchObject({
        servername: database.host,
        checkServerIdentity: expect.any(Function),
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
      });
      expect(() => pgOptions({ ...database, ssl: false }, 'production', purpose)).toThrow('DATABASE_CONFIG_INVALID');
      expect(() => pgOptions({ ...database, ssl: undefined }, 'production', purpose)).toThrow(
        'DATABASE_CONFIG_INVALID',
      );
      expect(() => pgOptions({ ...database, host: '127.0.0.1' }, 'production', purpose)).toThrow('TLS_DNS_INVALID');
    },
  );

  it.each(['PGPASSWORD', 'PGOPTIONS', 'PGUSER', 'PGSSLMODE', 'PGSSLNEGOTIATION', 'PGREPLICATION', 'PGHOST'])(
    'rejects implicit settings in %s',
    (key) => {
      const prior = process.env[key];
      try {
        process.env[key] = 'ignored';
        expect(() => pgOptions(database, 'production', 'backend')).toThrow('DATABASE_CONFIG_INVALID');
      } finally {
        if (prior === undefined) delete process.env[key];
        else process.env[key] = prior;
      }
    },
  );

  it.each([
    { actor: 'unrelated' },
    { database: 'unrelated' },
    { writable: false },
    { encrypted: false },
    { privileged: true },
  ])('checks the actual primary, login, TLS and separation of duties before a query', async (bad) => {
    const client = { query: async () => ({ rows: [{ ...identity, ...bad }] }) };
    await expect(verifySession(client, pgOptions(database, 'production', 'backend'), true)).rejects.toThrow(
      'DATABASE_SESSION_INVALID',
    );
  });

  it('creates two independent pools with different limits and an awaited shutdown hook', async () => {
    const config = new ConfigService(profile);
    for (const factory of [auth, backend]) {
      const db = factory.useFactory(config);
      if (!('$client' in db) || !('onApplicationShutdown' in db) || typeof db.onApplicationShutdown !== 'function')
        throw new Error('Pool lifecycle missing');
      const pool = db.$client;
      if (!pool || typeof pool !== 'object' || !('options' in pool)) throw new Error('Pool options missing');
      expect(pool.options).toMatchObject({
        ssl: { rejectUnauthorized: true, servername: database.host },
        connectionTimeoutMillis: factory === auth ? 1000 : 5000,
        onConnect: expect.any(Function),
      });
      if (factory === auth) expect(pool.options).toMatchObject({ lock_timeout: 1000, statement_timeout: 3000 });
      await db.onApplicationShutdown();
      expect(pool).toHaveProperty('ended', true);
    }
  });
});

describe('service startup gate', () => {
  afterEach(() => jest.restoreAllMocks());

  function session(visit?: (stage: string) => void) {
    const state = {
      shape: { mandatory: true, pk: true, cols: ['id:integer', 'hash:text', 'created_at:bigint'] },
      history: programs.map(({ when, hash }, i) => ({ id: 3 * i + 1, hash, created_at: String(when) })),
      seed: [{ id: true, mode: 'initialized', catalogVersion }],
      sql: [] as string[],
    };
    const connected = jest.spyOn(Client.prototype, 'connect').mockImplementation(async () => visit?.('connect'));
    const closed = jest.spyOn(Client.prototype, 'end').mockImplementation(async () => visit?.('finish_connection'));
    jest.spyOn(Client.prototype, 'query').mockImplementation(async (stmt: unknown) => {
      const sql = typeof stmt === 'string' ? stmt : (stmt as { text: string }).text;
      state.sql.push(sql);
      visit?.(sql);
      if (sql.includes('pg_stat_ssl')) return { rows: [identity] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('AS present')) return { rows: [{ present: true }] };
      if (sql.includes('AS cols')) return { rows: [state.shape] };
      if (sql.includes('ORDER BY id')) return { rows: state.history };
      if (sql.includes('FROM public.template_seed_state')) return { rows: state.seed };
      if (/^(?:BEGIN|ROLLBACK|COMMIT|SELECT pg_advisory_unlock)/.test(sql)) return { rows: [] };
      throw new Error('Unexpected SQL');
    });
    return { state, connected, closed };
  }

  it.each(['connect', 'pg_stat_ssl', 'pg_try_advisory_lock', 'FROM public.template_seed_state', 'finish_connection'])(
    'returns the original drain reason after interrupted production preflight at %s',
    async (stage) => {
      const shutdown = new AbortController();
      const { closed } = session((at) => {
        if (!at.includes(stage)) return;
        shutdown.abort();
        if (stage !== 'finish_connection') throw new Error('test.socket_closed');
      });
      const result = await preflightDatabase(profile, 'auth-service', shutdown.signal).catch((error: unknown) => error);
      expect(shutdown.signal.aborted).toBe(true);
      expect(result).toBe(shutdown.signal.reason);
      expect(closed).toHaveBeenCalledTimes(1);
    },
  );

  it('does not reclassify a failed preflight when the drain signal arrives during cleanup', async () => {
    const shutdown = new AbortController();
    const { state } = session((stage) => {
      if (stage === 'finish_connection') shutdown.abort();
    });
    state.seed = [];
    await expect(preflightDatabase(profile, 'auth-service', shutdown.signal)).rejects.toThrow(
      'DATABASE_PREFLIGHT_FAILED',
    );
    expect(shutdown.signal.aborted).toBe(true);
  });

  it('gates only production and reconciles the initialized backend once, under the same advisory lock', async () => {
    const { state, connected, closed } = session();
    const reconcile = jest.fn(async () => {
      state.sql.push('RECONCILE');
    });
    await preflightDatabase({ ...profile, host: { environment: 'test' } }, 'auth-service');
    expect(connected).not.toHaveBeenCalled();
    await preflightDatabase(profile, 'backend', reconcile);
    expect(state.sql.slice(-3)).toEqual(['COMMIT', 'RECONCILE', expect.stringContaining('pg_advisory_unlock')]);
    await preflightDatabase(profile, 'auth-service');
    expect(connected).toHaveBeenCalledTimes(2);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledTimes(2);
    expect(state.sql).toContain('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  });

  it.each([
    'bad-shape',
    'missing',
    'future',
    'hash',
    'timestamp',
    'old-seed',
    'missing-seed',
    'new-seed',
    'pending',
    'duplicate',
  ])('rejects %s before starting a service and releases ownership', async (fault) => {
    const { state, closed } = session();
    switch (fault) {
      case 'bad-shape':
        state.shape.pk = false;
        break;
      case 'missing':
        state.history.pop();
        break;
      case 'future':
        state.history.push(state.history[0]);
        break;
      case 'hash':
        state.history[0].hash = 'different';
        break;
      case 'timestamp':
        state.history[0].created_at = '1';
        break;
      case 'old-seed':
        state.seed[0].catalogVersion--;
        break;
      case 'new-seed':
        state.seed[0].catalogVersion++;
        break;
      case 'missing-seed':
        state.seed = [];
        break;
      case 'pending':
        state.seed[0].mode = 'fresh_pending';
        break;
      case 'duplicate':
        state.seed.push(state.seed[0]);
        break;
    }
    const reconcile = jest.fn();
    await expect(preflightDatabase(profile, 'backend', reconcile)).rejects.toThrow('DATABASE_PREFLIGHT_FAILED');
    expect(reconcile).not.toHaveBeenCalled();
    expect(state.sql.slice(-2)).toEqual(['ROLLBACK', expect.stringContaining('pg_advisory_unlock')]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('permits a pending installation only to the bootstrap job and sanitizes a failed write', async () => {
    const { state, closed } = session();
    state.seed[0].mode = 'fresh_pending';
    const seed = jest.fn(async () => {
      throw new Error('fixture write');
    });
    await expect(bootstrapDatabase(profile, seed)).rejects.toThrow('BOOTSTRAP_FAILED');
    expect(seed).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledTimes(1);
  });
});
