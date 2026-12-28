// @ts-check
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { join, basename } = require('node:path');
const { writeFileSync } = require('node:fs');
const { once } = require('node:events');
const { mount } = require('./secure-services.cjs');
const { docker } = require('./ownership.cjs');
const { createStreamCheck } = require('./stream-check.cjs');
const { waitFor, tcpReady, httpReady } = require('./readiness.cjs');
/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Context */

/** A private anonymous memory volume supplies the same Unix key modes on Docker Desktop
 * and on Linux. Only its labelled owner is removed with -v, after the reader.
 * @param {Context} ctx @param {string} image @param {'auth-service'|'backend'} service
 * @param {object} config @param {string[]} files @param {string[]} markers @param {boolean} [inspection] */
async function attachedService(ctx, image, service, config, files, markers, inspection = false) {
  const role = (inspection ? 'preopen-' : 'live-') + service;
  const path = join(ctx.tempDir, role + '.json');
  writeFileSync(path, JSON.stringify(config), { flag: 'wx', mode: 0o644 });
  const owner = await ctx.addContainer(
    'fixture-keys-' + role,
    image,
    [
      '--user',
      '0',
      '--entrypoint',
      'sh',
      '--log-driver',
      'none',
      '--mount',
      'type=volume,destination=/private,volume-driver=local,volume-opt=type=tmpfs,volume-opt=device=tmpfs',
      ...files.flatMap((f) => mount(f, '/material/' + basename(f))),
    ],
    [],
    [
      '-ec',
      'cp /material/* /private/; chmod 700 /private; chmod 600 /private/*; chown -R 1000:1000 /private; exec sleep 3600',
    ],
  );
  await waitFor(
    async (signal) => {
      await docker(['exec', owner.id, 'sh', '-ec', 'test "$(stat -c %u /private)" = 1000'], 5000, signal);
    },
    'private fixture key readiness',
    15000,
    ctx.signal,
  );
  const mounts = JSON.parse(await ctx.docker(['inspect', '--format', '{{json .Mounts}}', owner.id]));
  const volume = mounts.find((/** @type {{Destination:string}} */ m) => m.Destination === '/private');
  assert(volume?.Type === 'volume' && /^[a-f0-9]{64}$/.test(volume.Name));
  const port = service === 'backend' ? 3000 : 50051;
  const stream = createStreamCheck(service, markers);
  let attached = false;
  /** @type {Promise<boolean>|undefined} */
  let closed;
  const app = await ctx.addContainer(
    role,
    image,
    [
      '--env',
      'APP_PROFILE=production',
      '--env',
      'CONFIG_FILE=/fixture/config.json',
      ...mount(path, '/fixture/config.json'),
      '--mount',
      'type=volume,source=' + volume.Name + ',destination=/run/secrets/template,readonly',
      '--network-alias',
      service,
    ],
    [port],
    [],
    (id) => {
      const child = spawn('docker', ['start', '--attach', id], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      ctx.children.push(child);
      child.stdout.on('data', stream.stdout);
      child.stderr.on('data', stream.stderr);
      attached = true;
      child.on('error', () => {
        attached = false;
      });
      closed = new Promise((resolve) =>
        child.once('close', (code, signal) => {
          resolve(attached && code === 0 && !signal);
          attached = false;
        }),
      );
    },
  );
  const bound = app.ports[String(port)];
  const base = 'http://127.0.0.1:' + bound + '/api/v1';
  await waitFor(
    async (signal) => {
      if (!attached || !stream.count('lifecycle')) throw new Error('Production process has not emitted lifecycle');
      if (service === 'backend') await httpReady(base + '/health/ready', signal);
      else await tcpReady(bound, signal);
    },
    'attached ' + service,
    45000,
    ctx.signal,
  ).catch((error) => {
    stream.finish(['lifecycle']);
    throw error;
  });
  const processName = await ctx.docker(['exec', app.id, 'cat', '/proc/1/comm']);
  assert.equal(processName, 'node');
  /** @param {'SIGTERM'|'SIGINT'} [name] */
  const signal = async (name = 'SIGTERM') => {
    await ctx.docker(['kill', '--signal', name, app.id]);
  };
  async function finish() {
    const result = await ctx.docker(['wait', app.id], 30000);
    assert.equal(result, '0', role + ' exit');
    assert.equal(await ctx.docker(['inspect', '--format', '{{.State.OOMKilled}}', app.id]), 'false');
    assert(closed);
    let timer;
    try {
      assert(
        await Promise.race([
          closed,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), 5000);
          }),
        ]),
        'Attached process close',
      );
    } finally {
      clearTimeout(timer);
    }
    stream.finish(['lifecycle', service === 'backend' ? 'http_complete' : 'rpc_complete']);
    await ctx.docker(['stop', '--time', '1', owner.id]);
  }
  return { signal, finish, base, port: bound, stream };
}

/** Hold a real request between headers and the last bytes, then finish it across T0.
 * @param {number} port @param {AbortSignal} signal */
async function partialRequest(port, signal) {
  const req = require('node:http').request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/api/v1/auth/login',
    agent: false,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    headers: {
      'content-type': 'application/json',
      'content-length': 2,
      Expect: '100-continue',
      'x-auth-transport': 'bearer',
    },
  });
  const response = once(req, 'response').then(
    async ([res]) => {
      res.resume();
      await once(res, 'end');
      return res.statusCode;
    },
    () => 0,
  );
  const ready = once(req, 'continue');
  req.flushHeaders();
  await ready;
  req.write('{');
  return async () => {
    req.end('}');
    assert.equal(await response, 503, 'No late admission after the request body');
  };
}
module.exports = { attachedService, partialRequest };
