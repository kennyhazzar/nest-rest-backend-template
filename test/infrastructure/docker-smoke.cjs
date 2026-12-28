// @ts-check
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { rpcFixture, authCalls } = require('./rpc-fixture.cjs');
const { withEnvironment, waitFor, tcpReady } = require('./environment.cjs');
const { OWNER, OWNER_LABEL, RUN_LABEL, NONCE_LABEL, nonceHash, docker: dockerCommand } = require('./ownership.cjs');
const { verifyServices } = require('./service-smoke.cjs');
const { verifyBuildContext } = require('./context-smoke.cjs');
const { httpReady } = require('./readiness.cjs');
const { writeFailure } = require('./diagnostics.cjs');
const { captureContainerDiagnostics } = require('./capture-diagnostics.cjs');
const { buildDigests, inspectImage, inspectRuntime, scanArchive } = require('./runtime-image.cjs');

/** @param {string} url @param {RequestInit} [options] */
async function request(url, options = {}) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(5000) });
}

/** @param {string} dir @param {number} port @param {string} email @param {string} password @param {string} sharedSecret */
async function grpcLogin(dir, port, email, password, sharedSecret) {
  const rpc = authCalls(dir, port, sharedSecret);
  try {
    await rpc.ready();
    const response = await rpc.call('Login', { email, password });
    assert.equal(response.success, true, 'Direct gRPC login must verify the seeded credentials');
    assert(response.accessToken);
  } finally {
    rpc.close();
  }
}

/** The optional hook exercises a real runtime failure through the same capture/cleanup path.
 * @param {{security?:boolean, beforeRestart?:(context:Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>) => Promise<void>, authArguments?:(context:Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>) => Promise<string[]>}} [options]
 */
async function runDockerSmoke(options = {}) {
  /** @type {import('./diagnostics.cjs').DiagnosticContext | undefined} */
  let diagnosticContext;
  /** @type {import('./diagnostics.cjs').Operation} */
  let operation = 'startup';
  let failed = false;
  /** @type {unknown} */
  let failure;
  /** @type {Map<'backend'|'auth',import('./runtime-image.cjs').BuiltImage>} */
  const builtImages = new Map();
  const stop = new AbortController();
  /** @type {Awaited<ReturnType<typeof import('./image-security.cjs').prepareImageSecurity>> | undefined} */
  let security;
  // Keep signals handled through the outer image cleanup as well as fixture work.
  const interrupt = () => {
    process.exitCode = 130;
    stop.abort();
  };
  const terminate = () => {
    process.exitCode = 143;
    stop.abort();
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    if (options.security) security = await require('./image-security.cjs').prepareImageSecurity(stop.signal);
    stop.signal.throwIfAborted();
    await withEnvironment('docker-smoke', async (context) => {
      diagnosticContext = context;
      const docker = context.docker;
      try {
        operation = 'build-context';
        await verifyBuildContext(context);
        operation = 'service-io';
        await verifyServices(context);
        operation = 'build-images';
        const imageLabels = [
          '--label',
          OWNER_LABEL + '=' + OWNER,
          '--label',
          RUN_LABEL + '=' + context.runId,
          '--label',
          NONCE_LABEL + '=' + nonceHash(context.nonce),
        ];
        const tags = { backend: 'nest-m0-backend:' + context.runId, auth: 'nest-m0-auth:' + context.runId };
        for (const role of /** @type {const} */ (['backend', 'auth'])) {
          const tag = tags[role];
          const metadata = path.join(context.tempDir, role + '-build.json');
          /** @type {import('./runtime-image.cjs').BuiltImage} */
          const image = { tag, runId: context.runId, hash: nonceHash(context.nonce) };
          builtImages.set(role, image);
          console.log('Building isolated image ' + role);
          await docker(
            [
              'build',
              '--metadata-file',
              metadata,
              ...imageLabels,
              '-f',
              'docker/' + (role === 'auth' ? 'auth-service' : 'backend') + '.Dockerfile',
              '-t',
              tag,
              '.',
            ],
            600000,
          );
          image.digests = buildDigests(readFileSync(metadata, 'utf8'));
          image.id = (await inspectImage(image)).Id;
        }
        const authImage = builtImages.get('auth');
        const backendImage = builtImages.get('backend');
        assert(authImage?.id && backendImage?.id && authImage.id !== backendImage.id);
        const config = structuredClone(context.config);
        config.database.host = 'postgres';
        config.database.port = 5432;
        config.redis.host = 'redis';
        config.redis.port = 6379;
        config.s3.endpoint = 'http://minio:9000';
        config.mailer.host = 'mailpit';
        config.mailer.port = 1025;
        config.grpc.authService.bindHost = '0.0.0.0';
        config.grpc.authService.port = 50051;
        config.grpc.authService.url = 'auth-service:50051';
        config.host.hostname = '0.0.0.0';
        config.host.port = 3000;
        const rpc = rpcFixture(context.tempDir);
        const authPath = path.join(context.tempDir, 'auth-config.json');
        writeFileSync(
          authPath,
          JSON.stringify({
            ...config,
            grpc: {
              authService: {
                ...config.grpc.authService,
                tls: { ...rpc.server.tls, clientDnsName: 'backend.local.test' },
              },
            },
          }),
          { mode: 0o644 },
        );
        const configPath = path.join(context.tempDir, 'container-config.json');
        // The Linux image runs as UID node; this run-only fixture contains no real secrets.
        writeFileSync(
          configPath,
          JSON.stringify({ ...config, grpc: { authService: { ...config.grpc.authService, tls: rpc.client.tls } } }),
          { mode: 0o644 },
        );
        const args = [
          '--mount',
          'type=bind,source=' + configPath + ',target=/app/config.m0.json,readonly',
          '--env',
          'CONFIG_FILE=/app/config.m0.json',
          '--env',
          'NODE_ENV=test',
          '--env',
          'APP_PROFILE=test',
        ];
        operation = 'auth-startup';
        // Optional fixture instrumentation stays outside release images and production configuration.
        const authArgs = [
          ...args.map((value) => value.replace(configPath, authPath)),
          ...rpc.server.args,
          ...((await options.authArguments?.(context)) ?? []),
        ];
        const auth = await context.addContainer('auth-service', authImage.id, authArgs, [50051]);
        await inspectImage(authImage, auth.id);
        operation = 'auth-readiness';
        await waitFor((signal) => tcpReady(auth.ports['50051'], signal), 'Docker auth-service', 90000, context.signal);
        operation = 'container-startup';
        const backend = await context.addContainer('backend', backendImage.id, [...args, ...rpc.client.args], [3000]);
        await inspectImage(backendImage, backend.id);
        let base = 'http://127.0.0.1:' + backend.ports['3000'];
        const ready = () =>
          waitFor(
            (signal) => httpReady(base + '/api/v1/health/ready', signal),
            'Docker backend and fresh database migrations',
            90000,
            context.signal,
          );
        operation = 'backend-readiness';
        await ready();
        operation = 'health';
        for (const route of ['/api/v1/health/live', '/api/v1/health/ready', '/api/v1/health']) {
          const response = await request(base + route, { headers: { 'x-request-id': 'm0-smoke-id' } });
          assert.equal(response.status, 200, route);
          assert.match(
            response.headers.get('x-request-id') ?? '',
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
          );
          assert(response.headers.has('x-content-type-options'));
        }
        operation = 'swagger';
        const docs = await request(base + '/api/docs-json');
        assert.equal(docs.status, 200);
        const document = /** @type {{paths?:Record<string,unknown>}} */ (await docs.json());
        assert(document.paths?.['/api/v1/auth/login'], 'Swagger document must contain real auth routes');
        operation = 'grpc-login';
        await grpcLogin(
          context.tempDir,
          auth.ports['50051'],
          config.admin.email,
          config.admin.password,
          config.grpc.authService.sharedSecret,
        );
        operation = 'rest-login';
        const response = await request(base + '/api/v1/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-auth-transport': 'bearer' },
          body: JSON.stringify({ email: config.admin.email, password: config.admin.password }),
        });
        assert.equal(response.status, 201, 'REST login must call the real gRPC auth-service');
        const payload = /** @type {{data?:{accessToken?:string}}} */ (await response.json());
        assert.equal(typeof payload.data?.accessToken, 'string');
        operation = 'jwt-profile';
        const me = await request(base + '/api/v1/auth/me', {
          headers: { authorization: 'Bearer ' + payload.data?.accessToken },
        });
        assert.equal(me.status, 200);
        const beforeRestart = /** @type {{data:{id:string}}} */ (await me.json());
        assert.equal(typeof beforeRestart.data.id, 'string');
        // A second ordinary NODE_ENV=test bootstrap must preserve the existing user.
        operation = 'restart';
        await options.beforeRestart?.(context);
        await docker(['restart', '--time', '3', backend.id], 30000);
        // Docker may allocate a different ephemeral host port on restart.
        /** @type {Record<string,Array<{HostIp:string,HostPort:string}>>} */
        const bindings = JSON.parse(
          await docker(['inspect', '--format', '{{json .NetworkSettings.Ports}}', backend.id]),
        );
        assert.equal(bindings['3000/tcp'].length, 1);
        assert.equal(bindings['3000/tcp'][0].HostIp, '127.0.0.1');
        backend.ports['3000'] = Number(bindings['3000/tcp'][0].HostPort);
        base = 'http://127.0.0.1:' + backend.ports['3000'];
        await ready();
        const restored = await request(base + '/api/v1/auth/me', {
          headers: { authorization: 'Bearer ' + payload.data?.accessToken },
        });
        assert.equal(restored.status, 200, 'Ordinary bootstrap must preserve the authenticated user');
        const afterRestart = /** @type {{data:{id:string}}} */ (await restored.json());
        assert.equal(afterRestart.data.id, beforeRestart.data.id);
        // Verify assets inside the actual runtime images, with no source libs mounted.
        operation = 'runtime-assets';
        const signal = AbortSignal.any([stop.signal, context.signal]);
        const images = [
          await inspectRuntime('backend', backendImage, backend.id, signal),
          await inspectRuntime('auth', authImage, auth.id, signal),
        ];
        const scanner = security;
        if (scanner) {
          for (const image of images) {
            const [expected, container] = image.role === 'backend' ? [backendImage, backend] : [authImage, auth];
            await inspectImage(expected, container.id);
            await scanArchive(image.imageId, signal, async (archivePath) => {
              await scanner.scanImage({ ...image, archivePath });
            });
          }
          await scanner.verifyPair();
        }
      } catch (error) {
        try {
          await captureContainerDiagnostics(context, operation);
          console.error('Safe container state diagnostics captured.');
        } catch {
          console.error('Container diagnostics unavailable; original failure retained.');
        }
        throw error;
      }
    });
    // The local range may contain just one /28. Release it before the production rehearsal.
    stop.signal.throwIfAborted();
    await withEnvironment(
      'docker-smoke',
      async (context) => {
        const backend = builtImages.get('backend'),
          auth = builtImages.get('auth');
        assert(backend?.id && auth?.id);
        diagnosticContext = context;
        operation = 'service-io';
        await inspectImage(backend);
        await inspectImage(auth);
        await require('./secure-smoke.cjs').secureSmoke(context, backend.id, auth.id);
        await require('./operational-signals.cjs').verifyDelivery();
      },
      true,
    );
    console.log(
      'Docker smoke PASS: both images, fresh migrations, health, Swagger, REST-to-gRPC login, JWT, restart preserves data and runtime assets.',
    );
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    try {
      /** @type {string[]} */
      const cleanupFailures = [];
      try {
        await security?.close();
      } catch {
        cleanupFailures.push('Image security cleanup failed');
      }
      for (const image of builtImages.values()) {
        try {
          await inspectImage(image, undefined, 'cleanup');
          await dockerCommand(['image', 'rm', image.tag], 30000);
        } catch (error) {
          if (!(error instanceof Error && /No such image/i.test(error.message)))
            cleanupFailures.push('Image removal failed');
        }
      }
      if (cleanupFailures.length) throw new Error('Owned image cleanup failed: ' + cleanupFailures.join('\n'));
    } catch (error) {
      if (failed) {
        // An expected beforeRestart failure must not make a broken teardown look successful.
        console.error('Owned image cleanup also failed.');
        throw new AggregateError([failure, error], 'Docker smoke and cleanup failed', { cause: failure });
      }
      failed = true;
      failure = error;
      operation = 'cleanup';
      throw error;
    } finally {
      if (failed) {
        try {
          console.error(
            'Safe infrastructure diagnostics: ' +
              writeFailure('docker', failure, diagnosticContext, undefined, operation),
          );
        } catch {
          console.error('Could not write safe infrastructure diagnostics; original failure retained.');
        }
      }
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', terminate);
    }
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const security = args.length === 1 && args[0] === '--security';
  if (!security && (args.length || process.env.CI !== undefined || process.env.GITHUB_ACTIONS !== undefined))
    throw new Error('Expected --security for protected Docker smoke');
  runDockerSmoke({ security }).catch(() => {
    console.error('Docker smoke failed');
    process.exitCode ||= 1;
  });
}

module.exports = { runDockerSmoke };
