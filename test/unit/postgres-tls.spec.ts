import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext, type SecureContext, TLSSocket } from 'node:tls';
import { ConfigService } from '@nestjs/config';
import { Client, Pool } from 'pg';
import { createDrizzleConnection } from '@libs/database/connection';
import { pgOptions } from '@libs/database/pg-policy.cjs';
import { issueAuthority } from '../infrastructure/tls-fixture.cjs';

type Purpose = Parameters<typeof pgOptions>[2];

function serverContext({ keyFile, certFile }: { keyFile: string; certFile: string }) {
  return createSecureContext({ key: readFileSync(keyFile), cert: readFileSync(certFile) });
}

// AuthenticationOk, ReadyForQuery
const ready = Buffer.from('5200000008000000005a0000000549', 'hex');

// Only implement PG's SSLRequest and the two responses needed for connect().
// There is no password exchange, SQL handler or external database in this fixture.
async function connect(purpose: Purpose, caFile: string, secureContext?: SecureContext) {
  const sockets = new Set<Socket>();
  const sslRequests: boolean[] = [];
  let startup = 0;
  let connected = false;
  let attempts = 0;
  const server = createServer((socket) => {
    attempts++;
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('data', (packet: Buffer) => {
      const valid = packet.equals(Buffer.from('0000000804d2162f', 'hex'));
      sslRequests.push(valid);
      if (!valid) return socket.destroy();
      if (!secureContext) {
        socket.on('data', (data: Buffer) => {
          if (data.length >= 8) startup++;
        });
        socket.write('N');
        return;
      }
      socket.write('S');
      const tls = new TLSSocket(socket, { secureContext, isServer: true });
      sockets.add(tls);
      tls.on('error', () => tls.destroy());
      tls.once('data', () => {
        startup++;
        tls.write(ready);
      });
    });
  });
  let client: Client | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local listener');
    const config = {
      host: 'localhost',
      port: address.port,
      username: 'probe',
      password: 'synthetic',
      db: 'probe',
      ssl: true,
      caFile,
    };
    client = new Client(pgOptions(config, 'production', purpose));
    await client.connect();
    connected = true;
  } finally {
    const closing = client?.end();
    for (const socket of sockets) socket.destroy();
    await Promise.all([closing, new Promise<void>((resolve) => server.close(() => resolve()))]);
    expect(attempts).toBe(1);
    expect(sslRequests).toEqual([true]);
    expect(startup).toBe(connected ? 1 : 0);
  }
}

// A peer that accepts TLS and login, but neither answers the first query nor
// acknowledges termination. A bad connection must not keep pg-pool draining forever.
async function exercisePool(
  role: 'auth-service' | 'backend',
  caFile: string,
  secureContext: SecureContext,
  run: (pool: Pool, verification: Promise<string>) => Promise<void>,
  beforeReady?: () => void,
) {
  const sockets = new Set<Socket>();
  const verification = Promise.withResolvers<string>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('data', () => {
      socket.write('S');
      const tls = new TLSSocket(socket, { secureContext, isServer: true });
      tls.allowHalfOpen = true;
      sockets.add(tls);
      tls.on('error', () => tls.destroy());
      tls.once('data', () => {
        beforeReady?.();
        tls.once('data', (query: Buffer) => verification.resolve(query.toString()));
        tls.write(ready);
      });
    });
  });
  let pool: Pool | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local listener');
    const config = new ConfigService({
      host: { environment: 'production' },
      database: {
        host: 'localhost',
        port: address.port,
        username: 'probe',
        password: 'synthetic',
        db: 'owned',
        ssl: true,
        caFile,
      },
    });
    const db = createDrizzleConnection(config, role, {});
    if (!('$client' in db) || !(db.$client instanceof Pool)) throw new Error('Missing pool');
    pool = db.$client;
    await run(pool, verification.promise);
  } finally {
    const ending = pool && !pool.ending ? pool.end() : undefined;
    for (const socket of sockets) socket.destroy();
    await Promise.all([ending, new Promise<void>((resolve) => server.close(() => resolve()))]);
  }
}

describe('PostgreSQL SSL negotiation', () => {
  let directory: string;
  let caFile: string;
  let otherCaFile: string;
  let valid: SecureContext;
  let wrongName: SecureContext;
  let cnOnly: SecureContext;
  let expired: SecureContext;

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'pg-negotiation-'));
    const ca = issueAuthority(directory, 'good');
    caFile = ca.caFile;
    otherCaFile = issueAuthority(directory, 'other').caFile;
    valid = serverContext(ca.issue('server', ['localhost'], 'serverAuth'));
    wrongName = serverContext(ca.issue('wrong', ['different.example.test'], 'serverAuth'));
    cnOnly = serverContext(ca.issue('localhost', [], 'serverAuth'));
    expired = serverContext(ca.issue('old', ['localhost'], 'serverAuth', -1));
  });

  afterAll(() => {
    if (directory) rmSync(directory, { recursive: true });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    ['auth-service', 1000],
    ['backend', 5000],
  ] as const)('%s includes verification in its %i ms login budget and drains a stalled pool', async (role, budget) => {
    jest.useFakeTimers({
      doNotFake: ['Date', 'nextTick', 'hrtime', 'setImmediate', 'clearImmediate', 'queueMicrotask'],
    });
    const handshake = 600;
    await exercisePool(
      role,
      caFile,
      valid,
      async (pool, verification) => {
        expect(pool.options).not.toHaveProperty('query_timeout');
        const rejected = expect(pool.connect()).rejects.toThrow('Query read timeout');
        expect(await verification).toContain('pg_stat_ssl');
        const shutdown = pool.end();
        await jest.advanceTimersByTimeAsync(budget - handshake - 1);
        expect(pool.totalCount).toBe(1);
        await jest.advanceTimersByTimeAsync(1);
        expect(pool.totalCount).toBe(0);
        await Promise.all([rejected, shutdown]);
        expect(pool.ended).toBe(true);
      },
      () => jest.advanceTimersByTime(handshake),
    );
  });

  it.each([{ privileged: true }, { database: 'wrong' }])(
    'discards only the rejected session %j and preserves its healthy sibling',
    async (bad) => {
      const identity = { actor: 'probe', database: 'owned', writable: true, encrypted: true, privileged: false };
      jest
        .spyOn(Client.prototype, 'query')
        .mockResolvedValueOnce({ rows: [identity] })
        .mockResolvedValueOnce({ rows: [{ ...identity, ...bad }] });
      await exercisePool('auth-service', caFile, valid, async (pool) => {
        const healthy = await pool.connect();
        try {
          await expect(pool.connect()).rejects.toThrow('DATABASE_SESSION_INVALID');
          expect(pool.totalCount).toBe(1);
        } finally {
          healthy.release();
        }
        const reused = await pool.connect();
        reused.release();
        expect(reused).toBe(healthy);
      });
    },
  );

  it.each(['backend', 'auth-service', 'bootstrap', 'preflight', 'operator', 'migrate'] as const)(
    'accepts only authenticated TLS for %s without plaintext fallback',
    async (purpose) => {
      await connect(purpose, caFile, valid);
      await expect(connect(purpose, otherCaFile, valid)).rejects.toMatchObject({
        code: expect.stringMatching(/^UNABLE_TO_(?:VERIFY_LEAF_SIGNATURE|GET_ISSUER_CERT_LOCALLY)$/),
      });
      await expect(connect(purpose, caFile, wrongName)).rejects.toThrow('TLS_IDENTITY_INVALID');
      await expect(connect(purpose, caFile, cnOnly)).rejects.toThrow('TLS_IDENTITY_INVALID');
      await expect(connect(purpose, caFile, expired)).rejects.toMatchObject({ code: 'CERT_HAS_EXPIRED' });
      await expect(connect(purpose, caFile)).rejects.toThrow('does not support SSL connections');
    },
  );
});
