import type { Client } from 'pg';
import { pgOptions, verifySession, environmentOf } from './pg-policy.cjs';
import { acquire, readPrefix, release } from './migration-history.cjs';
import { programs, catalogVersion } from './schema-head.cjs';
import { SessionClient } from './runtime-pool';
export { createDrizzleConnection } from './runtime-pool';

type DatabaseWork = (client: Client) => Promise<void>;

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
  signal?: AbortSignal,
) {
  const environment = environmentOf(snapshot);
  const options = pgOptions(snapshot.database, environment, job);
  signal?.throwIfAborted();
  const client = new SessionClient(options);
  const stop = new AbortController();
  const abort = () => {
    stop.abort();
    client.destroySocket();
  };
  const interrupted = () => {
    // Keep the original shutdown reason even when pg reports socket closure first.
    // AbortController preserves an earlier internal timeout or driver failure.
    stop.abort(signal?.reason);
    client.destroySocket();
  };
  const fail = (): never => {
    if (signal?.aborted && stop.signal.reason === signal.reason) signal.throwIfAborted();
    throw new Error(job === 'preflight' ? 'DATABASE_PREFLIGHT_FAILED' : 'BOOTSTRAP_FAILED');
  };
  const limit = setTimeout(abort, job === 'preflight' ? 45_000 : 120_000);
  client.on('error', abort);
  if (job === 'bootstrap') {
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
  }
  signal?.addEventListener('abort', interrupted, { once: true });
  try {
    await client.connect();
    stop.signal.throwIfAborted();
    await verifySession(client, options, environment === 'production');
    await acquire(client, stop.signal);
    try {
      stop.signal.throwIfAborted();
      await checkHistory(client, job === 'preflight');
      stop.signal.throwIfAborted();
      if (work) await work(client);
    } finally {
      if (!stop.signal.aborted) await release(client);
    }
    stop.signal.throwIfAborted();
  } catch {
    fail();
  } finally {
    await client.end().catch(() => stop.abort());
    clearTimeout(limit);
    signal?.removeEventListener('abort', interrupted);
    client.off('error', abort);
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
  if (stop.signal.aborted) fail();
}

/** Validate all local settings before opening any socket. Local Docker runs auth before backend seed. */
export async function preflightDatabase(
  snapshot: Record<string, unknown>,
  ...args: ['auth-service', AbortSignal?] | ['backend', DatabaseWork, AbortSignal?]
): Promise<void> {
  const environment = environmentOf(snapshot);
  pgOptions(snapshot.database, environment, args[0]);
  const [work, signal] = args[0] === 'backend' ? ([args[1], args[2]] as const) : ([undefined, args[1]] as const);
  signal?.throwIfAborted();
  if (environment === 'production') await withVerifiedHistory(snapshot, 'preflight', work, signal);
}

export async function bootstrapDatabase(snapshot: Record<string, unknown>, work: DatabaseWork): Promise<void> {
  await withVerifiedHistory(snapshot, 'bootstrap', work);
}
