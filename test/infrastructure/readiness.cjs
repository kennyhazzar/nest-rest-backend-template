// @ts-check
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const { Client } = require('pg');
const Redis = require('ioredis').default;

/** @param {unknown} cause */
const message = (cause) => (cause instanceof Error ? cause.message : String(cause));

/**
 * Bound a read-only probe. Real I/O must observe the supplied signal and release
 * its resources; a bare unresolved Promise has no handles to release.
 * This primitive must not race resource-creating Docker mutations against cleanup.
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} work
 * @param {string} label @param {number} timeout @param {AbortSignal} [parent]
 * @returns {Promise<T>}
 */
async function withDeadline(work, label, timeout, parent) {
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Positive finite probe timeout required');
  parent?.throwIfAborted();
  const controller = new AbortController();
  const relay = () => controller.abort(parent?.reason);
  const expired = new Error(`${label} timed out after ${timeout}ms`);
  expired.name = 'ReadinessTimeoutError';
  const timer = setTimeout(() => controller.abort(expired), timeout);
  parent?.addEventListener('abort', relay, { once: true });
  /** @type {() => void} */
  let removeAbort = () => {};
  /** @type {Promise<never>} */
  const aborted = new Promise((_, reject) => {
    const stop = () => reject(controller.signal.reason);
    controller.signal.addEventListener('abort', stop, { once: true });
    removeAbort = () => controller.signal.removeEventListener('abort', stop);
  });
  try {
    const operation = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return work(controller.signal);
    });
    const result = await Promise.race([operation, aborted]);
    controller.signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', relay);
    removeAbort();
    controller.abort(new Error('Probe scope finished'));
  }
}

/** @param {(signal: AbortSignal) => Promise<unknown>} probe
 * @param {string} label @param {number} [timeout] @param {AbortSignal} [signal]
 */
async function waitFor(probe, label, timeout = 60_000, signal) {
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Positive finite readiness timeout required');
  const end = performance.now() + timeout;
  /** @type {unknown} */
  let cause;
  while (performance.now() < end) {
    signal?.throwIfAborted();
    try {
      await withDeadline(probe, label, Math.min(5000, end - performance.now()), signal);
      signal?.throwIfAborted();
      if (performance.now() < end) return;
    } catch (error) {
      signal?.throwIfAborted();
      cause = error;
    }
    const remaining = end - performance.now();
    if (remaining > 0) await delay(Math.min(400, remaining), undefined, { signal });
  }
  throw new Error(`Timed out waiting for ${label} after ${timeout}ms${cause ? ': ' + message(cause) : ''}`, { cause });
}

/** @param {number} port @param {AbortSignal} [signal] */
async function tcpReady(port, signal) {
  signal?.throwIfAborted();
  await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    /** @param {Error} [error] */
    const finish = (error) => {
      signal?.removeEventListener('abort', abort);
      socket.removeAllListeners('connect');
      socket.removeAllListeners('timeout');
      socket.destroy();
      if (error) reject(error);
      else resolve(undefined);
    };
    const abort = () => finish(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    socket.once('error', finish);
    socket.once('connect', () => finish());
    socket.setTimeout(1500, () => finish(new Error('TCP probe timeout')));
  });
}

/** @template T @param {import('pg').ClientConfig} config @param {AbortSignal} signal
 * @param {(client:import('pg').Client) => Promise<T>} work */
async function withPostgres(config, signal, work) {
  signal.throwIfAborted();
  // Owning the stream lets cancellation destroy even a stalled PG handshake.
  const socket = new net.Socket();
  const options = { connectionTimeoutMillis: 1000, query_timeout: 5000, ...config, stream: socket };
  const client = new Client(options);
  /** @type {Error | undefined} */
  let failure;
  const onError = (/** @type {Error} */ error) => {
    failure = error;
  };
  client.on('error', onError);
  const abort = () => socket.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await client.connect();
    const result = await work(client);
    signal.throwIfAborted();
    if (failure) throw failure;
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
    socket.destroy();
    await client.end();
    client.removeListener('error', onError);
  }
}

/** @param {import('./ownership.cjs').TestDsn} config @param {AbortSignal} signal */
const postgresReady = (config, signal) =>
  withPostgres(config, signal, async (client) => {
    await client.query('SELECT 1');
  });

/** @param {string} url @param {string} key @param {string} value @param {AbortSignal} signal */
async function redisReady(url, key, value, signal) {
  signal.throwIfAborted();
  const redis = new Redis(url, {
    lazyConnect: true,
    retryStrategy: () => null,
    connectTimeout: 1000,
    commandTimeout: 1000,
    disconnectTimeout: 0,
    maxRetriesPerRequest: 1,
  });
  /** @type {Error | undefined} */
  let failure;
  /** @param {Error} error */
  const onError = (error) => {
    failure = error;
  };
  redis.on('error', onError);
  const abort = () => redis.disconnect();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await redis.connect();
    await redis.set(key, value, 'EX', 900);
    if ((await redis.get(key)) !== value) throw new Error('Redis identity marker mismatch');
    signal.throwIfAborted();
  } catch (error) {
    signal.throwIfAborted();
    throw failure ?? error;
  } finally {
    signal.removeEventListener('abort', abort);
    if (redis.status !== 'end') {
      await new Promise((resolve) => {
        redis.once('end', resolve);
        redis.disconnect();
      });
    }
    redis.removeListener('error', onError);
  }
}

/** @param {string} url @param {AbortSignal} signal @param {boolean} json */
async function httpProbe(url, signal, json) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request = (url.startsWith('https:') ? https : http).get(url, { agent: false, signal }, (response) => {
      response.on('error', reject);
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy();
        reject(new Error(`HTTP probe returned ${response.statusCode}`));
      } else if (!json) {
        response.destroy();
        resolve(undefined);
      } else {
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > 1024 * 1024) response.destroy(new Error('HTTP probe body exceeds 1MiB'));
          else chunks.push(chunk);
        });
        response.once('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (error) {
            reject(error);
          }
        });
      }
    });
    request.once('error', reject);
  });
}

/** @param {string} url @param {AbortSignal} signal */
const httpReady = (url, signal) => httpProbe(url, signal, false);
/** @param {string} url @param {AbortSignal} signal */
const httpJson = (url, signal) => httpProbe(url, signal, true);

module.exports = { withDeadline, waitFor, tcpReady, withPostgres, postgresReady, redisReady, httpReady, httpJson };
