// @ts-check
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { issueAuthority } = require('./tls-fixture.cjs');

/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Context */
/** @typedef {{status:number, headers:import('node:http').IncomingHttpHeaders, body:Buffer}} Result */

/** Loopback ingress for two independently started production images. The IP is an ingress fixture input.
 * @param {Context} context
 * @param {[string,string]} urls
 * @param {()=>Promise<void>} stopQuota
 * @param {()=>Promise<void>} restartFirst
 */
async function runEdgeChecks(context, urls, stopQuota, restartFirst) {
  assert.notEqual(urls[0], urls[1]);
  for (const url of urls) assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const issuer = issueAuthority(context.tempDir, 'edge-ca');
  const leaf = issuer.issue('edge-server', ['localhost'], 'serverAuth');
  const ca = readFileSync(issuer.caFile);
  const origin = 'https://localhost';
  let clientIp = '192.0.2.17';
  let counter = 0;
  const proxy = https.createServer(
    { cert: readFileSync(leaf.certFile), key: readFileSync(leaf.keyFile) },
    (req, res) => {
      const path = req.url || '/';
      // Forward only the explicit client routes exercised here. Never relay arbitrary forwarding headers.
      if (!/^\/api\/v1\/auth\/(?:login|forgot-password|refresh|me|csrf|logout)$/.test(path)) {
        res.writeHead(404).end();
        return;
      }
      const headers = { ...req.headers };
      for (const name of Object.keys(headers)) {
        if (name.startsWith('x-forwarded-') || name === 'forwarded' || name === 'x-real-ip') delete headers[name];
      }
      headers['x-forwarded-for'] = clientIp;
      headers['x-forwarded-host'] = 'localhost';
      headers['x-forwarded-proto'] = 'https';
      headers.host = 'localhost';
      const upstream = http.request(
        urls[counter++ % urls.length] + path,
        {
          method: req.method,
          headers,
          agent: false,
          signal: AbortSignal.any([context.signal, AbortSignal.timeout(10000)]),
        },
        (response) => {
          res.writeHead(response.statusCode || 502, response.headers);
          response.pipe(res);
        },
      );
      res.once('close', () => upstream.destroy());
      upstream.on('error', () => res.destroy());
      req.pipe(upstream);
    },
  );
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  try {
    const address = proxy.address();
    assert(address && typeof address !== 'string');
    const { port } = address;
    /** @param {string} method @param {string} path @param {Record<string, string>} [headers]
     * @param {object} [data] @returns {Promise<Result>}
     */
    function request(method, path, headers = {}, data) {
      return new Promise((resolve, reject) => {
        const payload = data ? Buffer.from(JSON.stringify(data)) : undefined;
        const req = https.request(
          {
            method,
            host: '127.0.0.1',
            servername: 'localhost',
            ca,
            port,
            path,
            agent: false,
            signal: AbortSignal.any([context.signal, AbortSignal.timeout(12000)]),
            headers: {
              origin,
              'x-forwarded-for': '203.0.113.99',
              'x-real-ip': '203.0.113.99',
              ...(payload && { 'content-type': 'application/json', 'content-length': payload.length }),
              ...headers,
            },
          },
          (res) => {
            /** @type {Buffer[]} */
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.once('error', reject);
            res.once('end', () =>
              resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }),
            );
          },
        );
        req.once('error', reject);
        req.end(payload);
      });
    }
    for (const path of [
      '/api/docs',
      '/api/docs/',
      '/api/docs-json',
      '/api/docs-yaml',
      '/api/docs/swagger-ui.css',
      '/api/%64ocs',
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const res = await fetch(urls[0] + path, {
          method,
          redirect: 'manual',
          signal: AbortSignal.any([context.signal, AbortSignal.timeout(5000)]),
        });
        await res.body?.cancel();
        assert.equal(res.status, 404, 'No documentation or static wildcard in production');
      }
    }
    for (const path of [
      '/health',
      '/health/live',
      '/health/ready',
      '/admin/dashboard',
      '/admin/captcha/templates',
      '/user-roles',
      '/users',
    ]) {
      assert.equal((await request('GET', '/api/v1' + path)).status, 404);
      const direct = await fetch(urls[1] + '/api/v1' + path, {
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(5000)]),
      });
      await direct.body?.cancel();
      assert.equal(
        direct.status,
        path.startsWith('/health') ? 200 : 401,
        'Internal probes or protected management routes',
      );
    }
    const auth = '/api/v1/auth/';
    const preflight = await request('OPTIONS', auth + 'login', {
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'Content-Type,X-CSRF-Token,X-Auth-Transport,X-Request-Id',
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], origin);
    assert.equal(preflight.headers['access-control-allow-credentials'], 'true');
    for (const header of ['content-type', 'x-csrf-token', 'x-auth-transport', 'x-request-id']) {
      assert(preflight.headers['access-control-allow-headers']?.toLowerCase().split(/,\s*/).includes(header));
    }
    /** @type {Map<string,string>} */
    const cookies = new Map();
    const cookie = () => [...cookies].map(([k, v]) => k + '=' + v).join('; ');
    /** @param {Result} response */
    function collect(response) {
      const result = JSON.parse(response.body.toString('utf8'));
      const proof = result?.data?.csrfToken;
      assert(typeof proof === 'string' && proof.length > 0);
      let readable = 0;
      for (const item of response.headers['set-cookie'] || []) {
        const pair = item.split(';')[0];
        const name = pair.split('=')[0];
        if (/;\s*max-age=0(?:;|$)/i.test(item) || !pair.slice(name.length + 1)) {
          cookies.delete(name);
          continue;
        }
        // Never include a cookie or token in assertion output.
        assert(
          name.startsWith('__Host-') &&
            /;\s*Secure(?:;|$)/i.test(item) &&
            /;\s*Path=\/(?:;|$)/i.test(item) &&
            /;\s*SameSite=(Strict|Lax|None)(?:;|$)/i.test(item) &&
            !/;\s*Domain=/i.test(item),
        );
        const value = pair.slice(name.length + 1);
        if (!/;\s*HttpOnly(?:;|$)/i.test(item)) {
          assert(decodeURIComponent(value) === proof);
          readable++;
        }
        cookies.set(name, value);
      }
      assert.equal(readable, 1, 'Only the current CSRF proof may be readable');
      return proof;
    }
    const blocked = await request('GET', auth + 'csrf', { origin: 'https://untrusted.invalid' });
    assert.equal(blocked.status, 403);
    assert(!blocked.headers['access-control-allow-origin'] && !blocked.headers['set-cookie']);
    const bootstrap = await request('GET', auth + 'csrf', { 'x-request-id': 'edge-probe' });
    assert.equal(bootstrap.status, 200);
    assert.match(
      String(bootstrap.headers['x-request-id']),
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.match(String(bootstrap.headers['access-control-expose-headers']), /retry-after/i);
    assert.match(String(bootstrap.headers['access-control-expose-headers']), /x-request-id/i);
    const preauth = collect(bootstrap);
    const missing = await request('POST', auth + 'login', { cookie: cookie() }, context.config.admin);
    assert.equal(missing.status, 403);
    assert(!missing.headers['set-cookie']);
    const login = await request(
      'POST',
      auth + 'login',
      { cookie: cookie(), 'x-csrf-token': preauth },
      context.config.admin,
    );
    assert.equal(login.status, 201, 'Browser login over the production chain');
    const first = collect(login);
    assert(first !== preauth && cookies.size === 3);
    const refresh = await request('POST', auth + 'refresh', { cookie: cookie(), 'x-csrf-token': first }, {});
    assert.equal(refresh.status, 201);
    const next = collect(refresh);
    assert(next !== first);
    const stale = await request('POST', auth + 'logout', { cookie: cookie(), 'x-csrf-token': first }, {});
    assert.equal(stale.status, 403);
    assert(!stale.headers['set-cookie']);
    assert.equal((await request('GET', auth + 'me', { cookie: cookie() })).status, 200);

    // Bodies deliberately fail DTO validation after the guard. No password attempts or reset emails.
    /** @param {string} operation */
    const attempt = (operation) => request('POST', auth + operation, { 'x-auth-transport': 'bearer' }, {});
    for (const [name, n, window] of /** @type {const} */ ([
      ['login', 10, 60],
      ['forgot-password', 3, 900],
    ])) {
      clientIp = '192.0.2.21';
      const results = await Promise.all(Array.from({ length: n + 1 }, () => attempt(name)));
      assert.equal(results.filter((r) => r.status === 400).length, n, 'One shared guard across both replicas');
      const excess = results.filter((r) => r.status === 429);
      assert.equal(excess.length, 1);
      const retry = Number(excess[0].headers['retry-after']);
      assert(retry > 0 && retry <= window);
      clientIp = '::ffff:192.0.2.21';
      const repeated = await attempt(name);
      assert.equal(repeated.status, 429);
      assert(Number(repeated.headers['retry-after']) <= retry);
      clientIp = '192.0.2.22';
      const independent = await attempt(name);
      assert.equal(independent.status, 400);
      assert.equal(Number(independent.headers['x-ratelimit-limit']), n);
      assert.equal(Number(independent.headers['x-ratelimit-remaining']), n - 1);
      assert.equal(Number(independent.headers['x-ratelimit-reset']), window);
    }

    await restartFirst();
    counter = 0;
    clientIp = '192.0.2.21';
    const restarted = await attempt('forgot-password');
    assert.equal(restarted.status, 429, 'Restarting the first replica must not clear its block');
    assert(Number(restarted.headers['retry-after']) > 0);
    clientIp = '192.0.2.23';
    await stopQuota();
    for (const operation of ['login', 'forgot-password']) {
      const response = await attempt(operation);
      assert.equal(response.status, 503, 'Shared protection must fail closed');
      assert(!response.headers['retry-after']);
    }
    assert.equal((await request('GET', auth + 'me', { cookie: cookie() })).status, 200);
    assert.equal((await request('POST', auth + 'logout', { cookie: cookie(), 'x-csrf-token': next }, {})).status, 201);
  } finally {
    await new Promise((resolve, reject) => {
      proxy.close((error) => (error ? reject(error) : resolve(undefined)));
      proxy.closeAllConnections();
    });
  }
}
module.exports = { runEdgeChecks };
