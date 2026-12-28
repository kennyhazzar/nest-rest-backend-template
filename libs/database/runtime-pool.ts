import type { ConfigService } from '@nestjs/config';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { Client, Pool } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { pgOptions, verifySession } from './pg-policy.cjs';

export type ServiceRole = 'backend' | 'auth-service';
const PROBE_MS = 950;
const CHECKOUT_MS = { backend: 10_000, 'auth-service': 6_000 };

// Keep driver-specific stream access here. pg-pool's login timer stops before onConnect,
// and an idle pg.Client.end() can wait indefinitely on a half-open connection.
export class SessionClient extends Client {
  declare readonly connection: { stream: Socket };
  declare readonly once: EventEmitter['once'];
  declare readonly on: EventEmitter['on'];
  declare readonly off: EventEmitter['off'];
  declare readonly connect: () => Promise<void>;
  declare readonly query: (text: string) => Promise<unknown>;
  readonly startedAt = performance.now();
  private closing?: Promise<void>;

  constructor(options: ReturnType<typeof pgOptions>) {
    super(options);
  }

  destroySocket(): void {
    this.connection.stream.destroy();
  }

  // pg-pool removes a client from its limit before calling end(callback). Bound
  // every eviction, including release(true) and idle timeout, not just pool.end().
  end(): Promise<void>;
  end(callback: () => void): void;
  end(callback?: () => void): Promise<void> | void {
    const closed = (this.closing ??= this.closeSession());
    if (!callback) return closed;
    void closed.then(callback, () => {
      this.destroySocket();
      callback();
    });
  }

  private async closeSession() {
    const forced = setTimeout(() => this.destroySocket(), 1000);
    try {
      await super.end();
    } finally {
      clearTimeout(forced);
    }
  }

  expireLease(): void {
    // Mark an established client as ending before closing its socket. pg-pool
    // must not hand it out between release() and the asynchronous close event.
    void this.end().catch(() => this.destroySocket());
    this.destroySocket();
  }
}

type Lease = { timer: NodeJS.Timeout; expired: boolean; settling: boolean; fail: () => void };
type Checkout = SessionClient & { release: (destroy?: boolean) => void };
type CheckoutCallback = (err?: Error, client?: Checkout, release?: Checkout['release']) => void;

const settlement = new AsyncLocalStorage<object>();

/** Only the backend's fenced delivery results may use the post-cancellation reserve. */
export function recordDeliveryDecision<T>(db: NodePgDatabase, write: () => Promise<T>): Promise<T> {
  return settlement.run(db, write);
}

function guardCheckouts(
  pool: Pool,
  leases: Map<SessionClient, Lease>,
  lifecycle: RuntimeLifecycle,
  canSettle: () => boolean,
) {
  const connect: (done: CheckoutCallback) => void = pool.connect.bind(pool);
  const cancelled = () => lifecycle.signal.aborted || lifecycle.remaining() <= 0;
  // Pool.query uses the callback form. Drizzle transactions and probes use promises.
  // Capture the request's scope now: pg-pool can serve a waiter from a different
  // request's release callback, whose async context must not grant write access.
  pool.connect = (callback?: CheckoutCallback) => {
    const settling = canSettle();
    const checkout = (done: CheckoutCallback) => {
      if (!settling && cancelled()) return done(new Error('DATABASE_CANCELLED'));
      connect((error, client, release) => {
        if (error || !client) return done(error ?? new Error('DATABASE_CHECKOUT_FAILED'));
        const lease = leases.get(client);
        if (!lease || lease.expired || (!settling && cancelled())) {
          client.release(true);
          return done(new Error('DATABASE_CANCELLED'));
        }
        lease.settling = settling;
        done(undefined, client, release);
      });
    };
    if (callback) return checkout(callback);
    return new Promise<Checkout>((resolve, reject) =>
      checkout((error, client) => {
        if (client) resolve(client);
        else reject(error ?? new Error('DATABASE_CHECKOUT_FAILED'));
      }),
    );
  };
  lifecycle.signal.addEventListener(
    'abort',
    () => {
      for (const lease of leases.values()) if (!lease.settling) lease.fail();
    },
    { once: true },
  );
}

function makeProbe(pool: Pool, maximum: number, lifecycle?: RuntimeLifecycle) {
  let flight: Promise<boolean> | undefined;
  let cancel: (() => void) | undefined;
  lifecycle?.onDrain(() => cancel?.());
  return function probeDatabase(): Promise<boolean> {
    if (pool.ending || lifecycle?.accepting === false) return Promise.resolve(false);
    if (flight) return flight;
    if (pool.waitingCount || (pool.totalCount >= maximum && !pool.idleCount)) return Promise.resolve(false);

    const deadline = performance.now() + PROBE_MS;
    const result = Promise.withResolvers<boolean>();
    flight = result.promise;
    let active: Checkout | undefined;
    let expired = false;
    const stop = () => {
      expired = true;
      result.resolve(false);
      active?.expireLease();
    };
    cancel = stop;
    const timer = setTimeout(stop, PROBE_MS);
    // Keep ownership until the original checkout really settles. A late TLS login
    // must return its lease without executing SQL or admitting another probe early.
    const run = async () => {
      try {
        active = await pool.connect();
        if (!active || expired || performance.now() >= deadline) {
          expired = true;
          return false;
        }
        await active.query('SELECT 1');
        return !expired && performance.now() < deadline;
      } catch {
        expired = true;
        return false;
      } finally {
        clearTimeout(timer);
        active?.release(expired);
        cancel = undefined;
        flight = undefined;
      }
    };
    void run().then(result.resolve, result.reject);
    return result.promise;
  };
}

export function createDrizzleConnection<TSchema extends Record<string, unknown>>(
  config: ConfigService,
  role: ServiceRole,
  schema: TSchema,
  lifecycle?: RuntimeLifecycle,
) {
  const environment = config.getOrThrow<string>('host.environment');
  const options = pgOptions(config.getOrThrow('database'), environment, role);
  const clients = new Map<SessionClient, Promise<void>>();
  const leases = new Map<SessionClient, Lease>();
  const budget = CHECKOUT_MS[role];
  class OwnedClient extends SessionClient {
    constructor(opts: ReturnType<typeof pgOptions>) {
      super(opts);
      clients.set(
        this,
        new Promise<void>((resolve) =>
          this.once('end', () => {
            clients.delete(this);
            resolve();
          }),
        ),
      );
    }
  }

  const pool = new Pool({
    ...options,
    Client: OwnedClient,
    async onConnect(client: SessionClient) {
      const deadline = client.startedAt + options.connectionTimeoutMillis;
      try {
        const remaining = Math.floor(deadline - performance.now());
        if (!(remaining > 0)) throw new Error('DATABASE_SESSION_TIMEOUT');
        await verifySession(client, options, environment === 'production', remaining, budget);
        if (performance.now() >= deadline) throw new Error('DATABASE_SESSION_TIMEOUT');
      } catch (error) {
        client.destroySocket();
        throw error;
      }
    },
  });
  pool.on('error', () => console.error('DATABASE_POOL_CONNECTION_LOST'));
  pool.on('acquire', (client: SessionClient) => {
    const fail = () => {
      if (leases.get(client) !== lease || lease.expired) return;
      lease.expired = true;
      // Do not release here: the original borrower still owns that obligation.
      client.expireLease();
    };
    const lease = { timer: setTimeout(fail, budget), expired: false, settling: false, fail };
    leases.set(client, lease);
    client.on('error', fail);
  });
  pool.on('release', (_error: unknown, client: SessionClient) => {
    const lease = leases.get(client);
    if (!lease) return;
    clearTimeout(lease.timer);
    client.off('error', lease.fail);
    leases.delete(client);
  });

  // Drizzle 0.45 executes BEGIN before its own try/finally in pool mode.
  // Own the checkout around the entire client-mode transaction, including BEGIN.
  const db = drizzle(pool, { schema });
  if (lifecycle) guardCheckouts(pool, leases, lifecycle, () => role === 'backend' && settlement.getStore() === db);
  const sessions = new WeakMap<SessionClient, NodePgDatabase<TSchema>>();
  db.transaction = async (operation, transactionConfig) => {
    const client: Checkout = await pool.connect();
    let discard = true;
    let committing = false;
    try {
      let session = sessions.get(client);
      if (!session) {
        session = drizzle(client, { schema });
        sessions.set(client, session);
      }
      const result = await session.transaction(async (tx) => {
        if (leases.get(client)?.expired) throw new Error('DATABASE_CANCELLED');
        const value = await operation(tx);
        committing = true;
        return value;
      }, transactionConfig);
      discard = false;
      return result;
    } catch (error) {
      // A failed rollback can mask the transport failure while awaiting COMMIT.
      if (committing) throw new Error('DATABASE_COMMIT_UNCONFIRMED', { cause: error });
      throw error;
    } finally {
      client.release(discard || leases.get(client)?.expired);
    }
  };
  let closing: Promise<void> | undefined;
  const destroy = () => {
    for (const client of clients.keys()) client.destroySocket();
  };
  const shutdown = async () => {
    // pg-pool removes idle clients from its list before the sockets finish closing.
    const watch = setTimeout(destroy, 1000);
    try {
      await pool.end();
      await Promise.all(clients.values());
    } finally {
      clearTimeout(watch);
    }
  };
  const close = () => (closing ??= shutdown());
  lifecycle?.onForce(() => {
    void close().catch(() => undefined); // the Nest hook awaits the same promise
    destroy();
  });
  return Object.assign(db, {
    probeDatabase: makeProbe(pool, options.max ?? 10, lifecycle),
    onApplicationShutdown: close,
  });
}
