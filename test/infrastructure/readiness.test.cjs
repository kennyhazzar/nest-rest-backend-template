// @ts-check
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once, getEventListeners } = require('node:events');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { withDeadline, waitFor, tcpReady, redisReady, postgresReady, httpReady, httpJson } = require('./readiness.cjs');
const { runNode } = require('./processes.cjs');

/** @param {import('node:test').TestContext} t @param {net.Server} [server] */
async function fixture(t, server = net.createServer()) {
  /** @type {Set<net.Socket>} */
  const sockets = new Set();
  /** @type {NodeJS.ErrnoException[]} */
  const socketErrors = [];
  server.on('connection', (socket) => {
    sockets.add(socket);
    // Consume requests without replying, so an incoming FIN can be observed.
    socket.resume();
    socket.on('error', (error) => socketErrors.push(error));
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    for (const error of socketErrors)
      assert(['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(error.code ?? ''), error.message);
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  return { server, sockets, port: address.port };
}

/** Event assertions, not narrow elapsed-time windows. @param {net.Socket} socket */
async function socketClosed(socket) {
  if (socket.closed) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Probe left an owned socket open')), 5000);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
}

test('a never-settling probe has an overall deadline and leaves no parent listener', { timeout: 10000 }, async () => {
  const parent = new AbortController();
  await assert.rejects(
    waitFor(() => new Promise(() => {}), 'never', 60, parent.signal),
    /Timed out waiting for never/,
  );
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
});

test('successful readiness disposes its deadline and abort relay', async () => {
  const parent = new AbortController();
  let disposed = false;
  await waitFor(
    async (signal) => {
      signal.addEventListener(
        'abort',
        () => {
          disposed = true;
        },
        { once: true },
      );
    },
    'ready',
    5000,
    parent.signal,
  );
  assert.equal(disposed, true);
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
});

test('probe failure preserves the original cause and disposes its attempt', async () => {
  const failure = new Error('original fixture failure');
  let disposed = false;
  await assert.rejects(
    waitFor(
      async (signal) => {
        signal.addEventListener(
          'abort',
          () => {
            disposed = true;
          },
          { once: true },
        );
        throw failure;
      },
      'failed fixture',
      60,
    ),
    (error) => {
      assert(error instanceof Error);
      assert.equal(error.cause, failure);
      assert.match(error.message, /original fixture failure/);
      return true;
    },
  );
  assert.equal(disposed, true);
});

test('Redis handshake blackhole is timed out and disconnected', { timeout: 10000 }, async (t) => {
  const { server, port } = await fixture(t);
  const accepted = once(server, 'connection');
  const attempt = waitFor(
    (signal) => redisReady('redis://:fixture-password@127.0.0.1:' + port + '/2', 'owner', 'nonce', signal),
    'Redis blackhole',
    1000,
  );
  const rejected = assert.rejects(attempt, /Timed out waiting for Redis blackhole/);
  const [socket] = await accepted;
  await rejected;
  await socketClosed(socket);
});

test('abort during active Redis I/O preserves the reason and closes the socket', { timeout: 10000 }, async (t) => {
  const { server, port } = await fixture(t);
  const accepted = once(server, 'connection');
  const controller = new AbortController();
  const reason = new Error('cancelled active Redis probe');
  const rejected = assert.rejects(
    waitFor(
      (signal) => redisReady('redis://:fixture-password@127.0.0.1:' + port, 'owner', 'nonce', signal),
      'Redis cancellation',
      10000,
      controller.signal,
    ),
    (error) => error === reason,
  );
  const [socket] = await accepted;
  controller.abort(reason);
  await rejected;
  await socketClosed(socket);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('PostgreSQL handshake blackhole is destroyed on cancellation', { timeout: 10000 }, async (t) => {
  const { server, port } = await fixture(t);
  const accepted = once(server, 'connection');
  const controller = new AbortController();
  const reason = new Error('cancelled active PostgreSQL probe');
  const rejected = assert.rejects(
    waitFor(
      (signal) =>
        postgresReady({ host: '127.0.0.1', port, user: 'fixture', password: 'fixture', database: 'fixture' }, signal),
      'PG blackhole',
      10000,
      controller.signal,
    ),
    (error) => error === reason,
  );
  const [socket] = await accepted;
  controller.abort(reason);
  await rejected;
  await socketClosed(socket);
});

test('HTTP headers and incomplete JSON bodies cannot outlive the deadline', { timeout: 10000 }, async (t) => {
  for (const body of [false, true]) {
    const server = http.createServer((_request, response) => {
      if (body) {
        response.writeHead(200);
        response.write('{');
      }
    });
    const { port } = await fixture(t, server);
    const accepted = once(server, 'connection');
    const rejected = assert.rejects(
      waitFor((signal) => (body ? httpJson : httpReady)('http://127.0.0.1:' + port, signal), 'HTTP blackhole', 1000),
      /Timed out waiting for HTTP blackhole/,
    );
    const [socket] = await accepted;
    await rejected;
    await socketClosed(socket);
  }
});

test('HTTP errors retain their status and TCP success releases its socket', { timeout: 10000 }, async (t) => {
  const { server, port } = await fixture(
    t,
    http.createServer((_request, response) => {
      response.writeHead(503);
      response.end();
    }),
  );
  await assert.rejects(
    withDeadline((signal) => httpReady('http://127.0.0.1:' + port, signal), 'HTTP unavailable', 5000),
    /503/,
  );
  const accepted = once(server, 'connection');
  await waitFor((signal) => tcpReady(port, signal), 'TCP ready', 5000);
  const [socket] = await accepted;
  await socketClosed(socket);
});

test('invalid deadlines and pre-aborted probes fail without opening I/O', async () => {
  for (const timeout of [0, -1, Infinity, NaN])
    await assert.rejects(
      waitFor(async () => {}, 'invalid', timeout),
      /finite/,
    );
  const controller = new AbortController();
  const reason = new Error('already cancelled');
  controller.abort(reason);
  await assert.rejects(tcpReady(1, controller.signal), (error) => error === reason);
});

test('standalone processes exit naturally after timeout, success and active abort', { timeout: 15000 }, async () => {
  const file = JSON.stringify(path.join(__dirname, 'readiness.cjs'));
  const programs = [
    'require(' + file + ').waitFor(()=>new Promise(()=>{}),"natural exit",60).catch(()=>{});',
    'require(' + file + ').withDeadline(async()=>{},"success",60000);',
    'const c=new AbortController();require(' +
      file +
      ').withDeadline(()=>new Promise(()=>{}),"abort",60000,c.signal).catch(()=>{});queueMicrotask(()=>c.abort());',
  ];
  for (const program of programs) await runNode(['-e', program], process.env, 10000);
});
