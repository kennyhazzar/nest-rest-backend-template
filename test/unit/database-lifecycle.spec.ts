import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { Client, Pool } from 'pg';
import { sql } from 'drizzle-orm';
import { ConfigService } from '@nestjs/config';
import {
  createDrizzleConnection,
  recordDeliveryDecision,
  type SessionClient,
  type ServiceRole,
} from '@libs/database/runtime-pool';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { drizzle } from 'drizzle-orm/node-postgres';
import { LoginHandler } from '../../apps/auth-service/src/modules/auth/application/handlers/login.handler';
import { LoginCommand } from '../../apps/auth-service/src/modules/auth/application/commands/login.command';
import { authFixture } from './auth-core.fixture';

// Local protocol fixture. No credentials, real SQL engine or external database.
async function postgresPeer(answer: (statement: string, socket: Socket) => void, holdFin?: () => void) {
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: !!holdFin }, (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.once('data', () => {
      socket.on('data', (query: Buffer) => {
        if (query[0] === 88) return holdFin ? holdFin() : socket.end();
        answer(query.subarray(5, -1).toString().toLowerCase(), socket);
      });
      socket.write(Buffer.from('5200000008000000005a0000000549', 'hex'));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test.loopback_port');
  return {
    host: '127.0.0.1',
    port: address.port,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done())));
    },
  };
}

function complete(socket: Socket) {
  // CommandComplete("OK") and ReadyForQuery
  socket.write(Buffer.from('43000000074f4b005a0000000549', 'hex'));
}

function runtime(
  peer: { host: string; port: number },
  lifecycle?: RuntimeLifecycle,
  role: ServiceRole = 'auth-service',
) {
  const config = new ConfigService({
    host: { environment: 'test' },
    database: { host: peer.host, port: peer.port, username: 'probe', password: 'test', db: 'owned', poolMax: 1 },
  });
  return createDrizzleConnection(config, role, {}, lifecycle);
}

function identity() {
  return { rows: [{ actor: 'probe', database: 'owned', writable: true, privileged: false }] };
}

describe('Runtime client watchdogs with a muted PostgreSQL peer', () => {
  beforeEach(() =>
    jest.useFakeTimers({
      doNotFake: ['Date', 'nextTick', 'hrtime', 'setImmediate', 'clearImmediate', 'queueMicrotask'],
    }),
  );
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each(['rollback', 'idle'])('closes a half-open connection evicted by %s before pool shutdown', async (reason) => {
    const terminated = Promise.withResolvers<void>();
    const statements: string[] = [];
    const peer = await postgresPeer(
      (statement, socket) => {
        statements.push(statement);
        complete(socket);
      },
      () => terminated.resolve(),
    );
    const db = runtime(peer);
    jest.spyOn(Client.prototype, 'query').mockResolvedValueOnce(identity());
    const removed = Promise.withResolvers<SessionClient>();
    db.$client.once('remove', (client: SessionClient) => removed.resolve(client));
    try {
      if (reason === 'rollback') {
        const business = new Error('test.rejected');
        await expect(
          db.transaction(async () => {
            throw business;
          }),
        ).rejects.toBe(business);
        expect(statements).toEqual(['begin', 'rollback']);
      } else {
        expect(await db.probeDatabase()).toBe(true);
        await jest.advanceTimersByTimeAsync(10_000);
      }
      await terminated.promise;
      expect(db.$client.totalCount).toBe(0);
      await jest.advanceTimersByTimeAsync(1000);
      const client = await removed.promise;
      expect(client.connection.stream.destroyed).toBe(true);
      expect(db.$client.ending).toBe(false);
    } finally {
      await Promise.all([db.onApplicationShutdown(), peer.close()]);
    }
  });

  it('prevents a login from opening a session when password verification returns after cancellation', async () => {
    const lifecycle = new RuntimeLifecycle();
    lifecycle.serve();
    const db = runtime({ host: '127.0.0.1', port: 1 }, lifecycle);
    const verifying = Promise.withResolvers<void>();
    const verified = Promise.withResolvers<boolean>();
    const fixture = authFixture();
    fixture.passwords.verifyPassword.mockImplementationOnce(() => {
      verifying.resolve();
      return verified.promise;
    });
    fixture.state.withUserTransaction = (_id, run) => db.transaction(() => run(fixture.state.transaction));
    const login = new LoginHandler(fixture.state, fixture.passwords, fixture.issuer, fixture.config);
    const connect = jest.spyOn(Client.prototype, 'connect').mockImplementation(() => {
      throw new Error('test.unexpected_connection');
    });
    const mutate = jest.fn().mockResolvedValue(undefined);
    const active = lifecycle.track('auth', async () => {
      await expect(login.execute(new LoginCommand(fixture.user.email, 'unit-password', '', ''))).rejects.toThrow(
        'DATABASE_CANCELLED',
      );
      await expect(db.$client.query('select 4')).rejects.toThrow('DATABASE_CANCELLED');
      await expect(recordDeliveryDecision(db, () => db.transaction(mutate))).rejects.toThrow('DATABASE_CANCELLED');
    });
    await verifying.promise;
    const stopping = lifecycle.stop(db.onApplicationShutdown);
    await jest.advanceTimersByTimeAsync(15_001);
    verified.resolve(true);
    await active;
    expect((await stopping).timedOut).toBe(true);
    expect(connect).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
    expect(fixture.state.transaction.createSession).not.toHaveBeenCalled();
    expect(fixture.issuer.issueTokens).not.toHaveBeenCalled();
  });

  it('cancels the currently borrowed session when its owner reaches the I/O deadline', async () => {
    const lifecycle = new RuntimeLifecycle();
    lifecycle.serve();
    const waiting = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const peer = await postgresPeer((statement, socket) => {
      if (statement === 'select 5') reached.resolve();
      else complete(socket);
    });
    const db = runtime(peer, lifecycle);
    jest.spyOn(Client.prototype, 'query').mockResolvedValueOnce(identity());
    try {
      const active = lifecycle.track('auth', async () => {
        await waiting.promise;
        await expect(db.transaction((tx) => tx.execute(sql`select 5`))).rejects.toThrow();
      });
      const stopping = lifecycle.stop(db.onApplicationShutdown);
      await jest.advanceTimersByTimeAsync(14_950);
      waiting.resolve();
      await reached.promise;
      await jest.advanceTimersByTimeAsync(50);
      await active;
      expect((await stopping).timedOut).toBe(true);
      expect(db.$client.totalCount).toBe(0);
    } finally {
      await Promise.all([db.onApplicationShutdown(), peer.close()]);
    }
  });

  it('reserves the final write window for delivery decisions without lending it to a queued caller', async () => {
    const lifecycle = new RuntimeLifecycle();
    lifecycle.serve();
    const waiting = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const statements: string[] = [];
    const peer = await postgresPeer((statement, socket) => {
      statements.push(statement);
      complete(socket);
    });
    const db = runtime(peer, lifecycle, 'backend');
    const query = jest.spyOn(Client.prototype, 'query').mockResolvedValueOnce(identity());
    try {
      const active = lifecycle.track('mail.process', async () => {
        await waiting.promise;
        const write = recordDeliveryDecision(db, () =>
          db.transaction(async (tx) => {
            began.resolve();
            await finish.promise;
            await tx.execute(sql`select 5`);
          }),
        );
        await began.promise;
        const denied = expect(db.$client.query('select 6')).rejects.toThrow('DATABASE_CANCELLED');
        queued.resolve();
        await Promise.all([write, denied]);
        query.mockResolvedValueOnce(identity());
        await recordDeliveryDecision(db, () => db.$client.query('select 7'));
        await expect(db.$client.query('select 8')).rejects.toThrow('DATABASE_CANCELLED');
      });
      const stopping = lifecycle.stop(db.onApplicationShutdown);
      await jest.advanceTimersByTimeAsync(14_950);
      waiting.resolve();
      await queued.promise;
      expect(db.$client.waitingCount).toBe(1);
      await jest.advanceTimersByTimeAsync(51);
      finish.resolve();
      await active;
      expect((await stopping).timedOut).toBe(true);
      expect(statements).toEqual(['begin', 'select 5', 'commit', 'select 7']);
    } finally {
      await Promise.all([db.onApplicationShutdown(), peer.close()]);
    }
  });

  it.each(['begin', 'select 5', 'commit', 'rollback'])(
    'discards the entire checkout after silence at %s and permits a fresh probe',
    async (mute) => {
      const reached = Promise.withResolvers<void>();
      const commands: string[] = [];
      const peer = await postgresPeer((statement, socket) => {
        commands.push(statement);
        if (statement === mute) reached.resolve();
        else complete(socket);
      });
      const db = runtime(peer);
      const query = jest.spyOn(Client.prototype, 'query').mockResolvedValueOnce(identity());
      const ends = jest.spyOn(db.$client, 'end');
      try {
        const active = db.transaction(async (tx) => {
          if (mute === 'rollback') throw new Error('test.rollback');
          await tx.execute(sql`select 5`);
        });
        const failure =
          mute === 'commit'
            ? expect(active).rejects.toThrow('DATABASE_COMMIT_UNCONFIRMED')
            : expect(active).rejects.toThrow();
        await reached.promise;
        expect(await db.probeDatabase()).toBe(false);
        expect(db.$client.waitingCount).toBe(0);
        await jest.advanceTimersByTimeAsync(6000);
        await failure;
        expect(commands.filter((s) => s === mute)).toHaveLength(1);
        expect(db.$client.totalCount).toBe(0);
        query.mockResolvedValueOnce(identity());
        await expect(db.probeDatabase()).resolves.toBe(true);
        expect(db.$client.idleCount).toBe(1);
        await Promise.all([db.onApplicationShutdown(), db.onApplicationShutdown()]);
        expect(ends).toHaveBeenCalledTimes(1);
      } finally {
        await Promise.all([db.onApplicationShutdown(), peer.close()]);
      }
    },
  );

  it('coalesces slow login, releases an expired checkout without SQL and rejects an old timer after reuse', async () => {
    const verifying = Promise.withResolvers<void>();
    const verified = Promise.withResolvers<ReturnType<typeof identity>>();
    const statements: string[] = [];
    const peer = await postgresPeer((statement, socket) => {
      statements.push(statement);
      complete(socket);
    });
    const db = runtime(peer);
    const query = jest.spyOn(Client.prototype, 'query').mockImplementationOnce(() => {
      verifying.resolve();
      return verified.promise;
    });
    const timers = jest.spyOn(global, 'setTimeout');
    try {
      const first = db.probeDatabase();
      expect(db.probeDatabase()).toBe(first);
      await verifying.promise;
      await jest.advanceTimersByTimeAsync(950);
      await expect(first).resolves.toBe(false);
      expect(db.probeDatabase()).toBe(first);
      const released = new Promise<void>((resolve) => db.$client.once('release', () => resolve()));
      verified.resolve(identity());
      await released;
      expect(statements).toEqual([]);
      query.mockResolvedValueOnce(identity());
      await expect(db.probeDatabase()).resolves.toBe(true);
      const old = timers.mock.calls.filter((call) => call[1] === 6000).at(-1)?.[0];
      if (typeof old !== 'function') throw new Error('test.missing_lease');
      await db.transaction(async (tx) => {
        old();
        await tx.execute(sql`select 5`);
      });
      expect(statements).toEqual(['select 1', 'begin', 'select 5', 'commit']);
    } finally {
      await Promise.all([db.onApplicationShutdown(), peer.close()]);
    }
  });

  it('cancels a probe in progress synchronously on drain and never reports stale readiness', async () => {
    const reached = Promise.withResolvers<void>();
    const peer = await postgresPeer(() => reached.resolve());
    const lifecycle = new RuntimeLifecycle();
    const db = runtime(peer, lifecycle);
    jest.spyOn(Client.prototype, 'query').mockResolvedValueOnce(identity());
    try {
      expect(await db.probeDatabase()).toBe(false);
      lifecycle.serve();
      const active = db.probeDatabase();
      await reached.promise;
      const stop = lifecycle.stop(db.onApplicationShutdown);
      expect(await active).toBe(false);
      expect(await db.probeDatabase()).toBe(false);
      expect((await stop).failed).toBe(false);
      expect(db.$client.totalCount).toBe(0);
    } finally {
      await Promise.all([db.onApplicationShutdown(), peer.close()]);
    }
  });
});

it('pg emits acquire/release once for a leased Drizzle transaction including its savepoint', async () => {
  const statements: string[] = [];
  const peer = await postgresPeer((statement, socket) => {
    statements.push(statement);
    complete(socket);
  });
  const events: string[] = [];
  const pool = new Pool({ host: peer.host, port: peer.port, user: 'probe', database: 'owned', max: 1 });
  pool.on('acquire', () => events.push('acquire'));
  pool.on('release', () => events.push('release'));
  try {
    const client = await pool.connect();
    try {
      await expect(drizzle(client).transaction((tx) => tx.transaction(async () => 7))).resolves.toBe(7);
    } finally {
      client.release();
    }
    expect(events).toEqual(['acquire', 'release']);
    expect(statements).toEqual(['begin', 'savepoint sp1', 'release savepoint sp1', 'commit']);
  } finally {
    await Promise.all([peer.close(), pool.end()]);
  }
});
