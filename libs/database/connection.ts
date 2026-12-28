import type { ConfigService } from '@nestjs/config';
import type { Socket } from 'node:net';
import { Client, Pool } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { pgOptions, verifySession, environmentOf } from './pg-policy.cjs';
import { acquire, readPrefix, release } from './migration-history.cjs';
import { programs, catalogVersion } from './schema-head.cjs';

type ServiceRole = 'backend' | 'auth-service';
type DatabaseWork = (client: Client) => Promise<void>;

// pg-pool stops its connection timer before calling onConnect. Give each new
// client its own monotonic start time so TLS, login and verification share one budget.
class SessionClient extends Client {
  declare readonly connection: { stream: Socket };
  readonly startedAt = performance.now();
}

/** A service owns its pool. Nest closes it after workers have had a chance to drain. */
export function createDrizzleConnection<TSchema extends Record<string, unknown>>(
  config: ConfigService,
  role: ServiceRole,
  schema: TSchema,
): NodePgDatabase<TSchema> {
  const environment = config.getOrThrow<string>('host.environment');
  const options = pgOptions(config.getOrThrow('database'), environment, role);
  const pool = new Pool({
    ...options,
    Client: SessionClient,
    async onConnect(client: SessionClient) {
      const deadline = client.startedAt + options.connectionTimeoutMillis;
      try {
        const remaining = Math.floor(deadline - performance.now());
        if (!(remaining > 0)) throw new Error('DATABASE_SESSION_TIMEOUT');
        await verifySession(client, options, environment === 'production', remaining);
        if (performance.now() >= deadline) throw new Error('DATABASE_SESSION_TIMEOUT');
      } catch (error) {
        // pg-pool removes this client on hook rejection and awaits client.end().
        // Force its socket closed even if an invalid peer ignores graceful termination.
        client.connection.stream.destroy();
        throw error;
      }
    },
  });
  // An idle client can error outside a query. Never forward a driver message to logs.
  pool.on('error', () => console.error('DATABASE_POOL_CONNECTION_LOST'));
  return Object.assign(drizzle(pool, { schema }), {
    async onApplicationShutdown() {
      await pool.end();
    },
  });
}

/** Runtime checks the exact prefix and seed marker. Only the release job inspects the full catalog. */
async function checkHistory(client: Client, installed: boolean) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    if ((await readPrefix(client, programs)) !== programs.length) throw new Error('MIGRATION_HISTORY_INCOMPLETE');
    const { rows } = await client.query('SELECT id, mode, "catalogVersion" FROM public.template_seed_state');
    const seed = rows[0];
    if (
      rows.length !== 1 ||
      seed.id !== true ||
      !Number.isInteger(seed.catalogVersion) ||
      seed.catalogVersion < 0 ||
      seed.catalogVersion > catalogVersion ||
      !['fresh_pending', 'existing', 'initialized'].includes(seed.mode) ||
      (installed && (seed.mode !== 'initialized' || seed.catalogVersion !== catalogVersion))
    ) {
      throw new Error('SEED_STATE_INVALID');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** The dedicated session retains the migration lock across the read and seed transactions. */
async function withVerifiedHistory(
  snapshot: Record<string, unknown>,
  job: 'preflight' | 'bootstrap',
  work?: DatabaseWork,
) {
  const environment = environmentOf(snapshot);
  const options = pgOptions(snapshot.database, environment, job);
  const client = new Client(options);
  const stop = new AbortController();
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= client.end().catch(() => undefined));
  const abort = () => {
    stop.abort();
    void close();
  };
  const limit = setTimeout(abort, job === 'preflight' ? 45_000 : 120_000);
  client.on('error', abort);
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    await client.connect();
    await verifySession(client, options, environment === 'production');
    await acquire(client, stop.signal);
    try {
      await checkHistory(client, job === 'preflight');
      stop.signal.throwIfAborted();
      if (work) await work(client);
    } finally {
      if (!stop.signal.aborted) await release(client);
    }
    stop.signal.throwIfAborted();
  } catch {
    throw new Error(job === 'preflight' ? 'DATABASE_PREFLIGHT_FAILED' : 'BOOTSTRAP_FAILED');
  } finally {
    await close();
    clearTimeout(limit);
    client.off('error', abort);
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

/** Validate all local settings before opening any socket. Local Docker runs auth before backend seed. */
export async function preflightDatabase(
  snapshot: Record<string, unknown>,
  ...args: ['auth-service'] | ['backend', DatabaseWork]
): Promise<void> {
  const environment = environmentOf(snapshot);
  pgOptions(snapshot.database, environment, args[0]);
  if (environment === 'production') await withVerifiedHistory(snapshot, 'preflight', args[1]);
}

export async function bootstrapDatabase(snapshot: Record<string, unknown>, work: DatabaseWork): Promise<void> {
  await withVerifiedHistory(snapshot, 'bootstrap', work);
}
