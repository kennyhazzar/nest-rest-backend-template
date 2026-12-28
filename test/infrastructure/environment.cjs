// @ts-check
const { randomBytes } = require('node:crypto');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { S3Client, CreateBucketCommand, PutBucketVersioningCommand } = require('@aws-sdk/client-s3');
const {
  OWNER,
  OWNER_LABEL,
  RUN_LABEL,
  NONCE_LABEL,
  ROLE_LABEL,
  nonceHash,
  docker,
  assertOwnedDatabase,
} = require('./ownership.cjs');
const {
  waitFor,
  tcpReady,
  withDeadline,
  withPostgres,
  postgresReady,
  redisReady,
  httpReady,
} = require('./readiness.cjs');
const { runNode, stopChild } = require('./processes.cjs');
const { networkPolicy, allocateNetwork } = require('./network.cjs');

const ROOT = path.resolve(__dirname, '../..');

// Nested suites also run the disposable Docker harness. Inherit just the executable,
// home, temp and Docker discovery settings they need. The harness supplies all app inputs.
const runnerKeys = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMDATA',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'TZ',
  'LANG',
  'LC_ALL',
  'XDG_RUNTIME_DIR',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
  'CI',
  'GITHUB_ACTIONS',
  'M0_TEST_NETWORK_CIDR',
  'M0_TEST_NETWORK_FALLBACK_CIDR',
]);
/** @param {NodeJS.ProcessEnv} source @returns {NodeJS.ProcessEnv} */
function runnerEnvironment(source) {
  return Object.fromEntries(
    Object.entries(source).filter(([key]) => runnerKeys.has(process.platform === 'win32' ? key.toUpperCase() : key)),
  );
}
/** @typedef {{id: string, name: string, ports: Record<string, number>}} OwnedContainer */
/** @typedef {'integration' | 'e2e' | 'docker-smoke'} Tier */
const images = {
  // Same locally verified images as the project stack, pinned for repeatable fixtures.
  postgres: 'postgres:17-alpine@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73',
  redis: 'redis:8-alpine@sha256:becdda6c7f4b3fb42e42fd7f120bbf5c54c4caaaf16f26da24e4563d2c1f0576',
  mailpit: 'axllent/mailpit@sha256:c96991d9bef73594c246d89ca81411d4e916f03e76a7d2d72fa2ab5dd3c9ce24',
};

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('No ephemeral port'));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

/** @param {Tier} tier @param {string} runId @param {import('./ownership.cjs').TestDsn} dsn @param {Record<string, OwnedContainer>} containers @param {number} authPort */
function configuration(tier, runId, dsn, containers, authPort) {
  const full = tier !== 'integration';
  const secret = () => randomBytes(32).toString('hex');
  return {
    log: { level: 'warn', colorize: false, file: { enabled: false } },
    settings: { language: 'en', locale: 'en-US', country: 'US' },
    admin: { email: `${runId}@example.test`, password: `M0!${secret()}aA1` },
    host: { hostname: '127.0.0.1', port: 0, origin: 'http://127.0.0.1', environment: 'test', trustedProxies: false },
    swagger: { enabled: true, path: 'api/docs' },
    database: {
      username: dsn.user,
      password: dsn.password,
      host: dsn.host,
      port: dsn.port,
      db: dsn.database,
      ssl: false,
      poolMax: 4,
    },
    redis: { host: '127.0.0.1', port: containers.redis.ports['6379'], password: secret() },
    jwt: {
      algorithm: 'sha512',
      access: { token: secret(), expires: '15min', jwtAlgorithm: 'HS256' },
      refresh: { token: secret(), expires: '7days', jwtAlgorithm: 'HS512' },
    },
    security: { encryptionKey: secret() },
    grpc: {
      authService: { bindHost: '127.0.0.1', port: authPort, url: `127.0.0.1:${authPort}`, sharedSecret: secret() },
    },
    auth: {
      mode: 'HYBRID',
      trustedOrigins: ['http://127.0.0.1'],
      csrf: { enabled: true, preauthMaxAgeSeconds: 900 },
      cookies: {
        accessToken: {
          name: 'accessToken',
          httpOnly: true,
          secure: false,
          sameSite: 'lax',
          path: '/',
          maxAgeSeconds: 900,
        },
        refreshToken: {
          name: 'refreshToken',
          httpOnly: true,
          secure: false,
          sameSite: 'lax',
          path: '/',
          maxAgeSeconds: 604800,
        },
        csrf: { name: 'csrf-token', httpOnly: false, secure: false, sameSite: 'lax', path: '/', maxAgeSeconds: 604800 },
        csrfSeed: { name: 'csrf-seed', httpOnly: true, secure: false, sameSite: 'lax', path: '/', maxAgeSeconds: 900 },
      },
    },
    delivery: {
      workersEnabled: true,
      payload: { activeKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } },
    },
    captcha: {
      hashPepper: secret(),
      pepperId: 'fixture',
      storageNamespace: runId,
      issuanceEnabled: true,
      generationEnabled: true,
      challengeTtlSeconds: 180,
      maxAttemptsPerChallenge: 2,
    },
    mailer: {
      host: '127.0.0.1',
      port: full ? containers.mailpit.ports['1025'] : 0,
      secure: false,
      user: 'm0',
      pass: secret(),
      from: 'm0@example.test',
    },
    s3: {
      endpoint: `http://127.0.0.1:${full ? containers.minio.ports['9000'] : 0}`,
      accessKey: `m0${randomBytes(8).toString('hex')}`,
      secretKey: secret(),
      bucket: `m0-${runId}`,
      region: 'us-east-1',
      forcePathStyle: true,
      signedUrlExpires: 300,
    },
    graylog: { enabled: false },
  };
}

/**
 * Wait for in-flight work to unwind before removing resources. In particular a
 * Docker mutation may complete after interruption; cleanup must observe its result.
 * @template {{signal: AbortSignal, abort: () => void, cleanup: () => Promise<void>, children: import('node:child_process').ChildProcess[]}} Context
 * @template Result
 * @param {Context} context @param {(context: Context) => Promise<Result>} work
 * @param {import('node:events').EventEmitter} [signals] @param {(code: number) => void} [setExitCode]
 * @returns {Promise<Result>}
 */
async function runWithContext(
  context,
  work,
  signals = process,
  setExitCode = (code) => {
    process.exitCode = code;
  },
) {
  let interrupted = false;
  /** @type {unknown} */
  let primary;
  /** @type {NodeJS.Timeout | undefined} */
  let forceStop;
  /** @param {number} code */
  const stop = (code) => {
    if (interrupted) return;
    interrupted = true;
    setExitCode(code);
    context.abort();
    for (const child of context.children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }
    forceStop = setTimeout(() => {
      for (const child of context.children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    }, 3000);
    forceStop.unref();
  };
  const interrupt = () => stop(130);
  const terminate = () => stop(143);
  signals.on('SIGINT', interrupt);
  signals.on('SIGTERM', terminate);
  try {
    context.signal.throwIfAborted();
    const result = await work(context);
    context.signal.throwIfAborted();
    return result;
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    try {
      await context.cleanup();
    } catch (error) {
      if (primary)
        throw new AggregateError([primary, error], 'Fixture work failed and cleanup failed', { cause: primary });
      throw error;
    } finally {
      if (forceStop) clearTimeout(forceStop);
      signals.removeListener('SIGINT', interrupt);
      signals.removeListener('SIGTERM', terminate);
    }
  }
}

/** @template T @param {Tier} tier @param {(context: Awaited<ReturnType<typeof createEnvironment>>) => Promise<T>} work @param {boolean} [secure] @returns {Promise<T>} */
async function withEnvironment(tier, work, secure = false) {
  return runWithContext(await createEnvironment(tier, secure), work);
}

/** Only this runner can issue a network lease, after retiring its original database.
 * The replacement has independent proof, labels, credentials and a fresh cluster. */
const leases = new WeakSet();
/** @typedef {{name:string,id:string,run:string,ownerHash:string,signal:AbortSignal}} Lease */
/** @param {Tier} tier @param {boolean} [secure] @param {Lease} [lease] */
async function createEnvironment(tier, secure = false, lease) {
  if (lease && (!leases.has(lease) || tier !== 'integration' || !secure)) throw new Error('Unproven recovery network');
  const subnetPolicy = networkPolicy();
  const suffix = randomBytes(10).toString('hex');
  const runId = `m0-${suffix}`;
  const nonce = randomBytes(32).toString('hex');
  const networkName = lease?.name ?? `${runId}-network`;
  const tempDir = mkdtempSync(path.join(os.tmpdir(), `${runId}-`));
  const proofPath = path.join(tempDir, 'ownership.json');
  const configPath = path.join(tempDir, 'config.test.json');
  /** @type {Record<string, OwnedContainer>} */
  const containers = {};
  const minioImage = `nest-m0-minio:${runId}`;
  let minioBuildRequested = false;
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  let networkId = '';
  let networkRequested = false;
  const startupController = new AbortController();
  /** @param {number} code */
  const stopStartup = (code) => {
    process.exitCode = code;
    startupController.abort(new Error('Interrupted disposable infrastructure startup'));
  };
  const interruptStartup = () => stopStartup(130);
  const terminateStartup = () => stopStartup(143);
  process.once('SIGINT', interruptStartup);
  process.once('SIGTERM', terminateStartup);
  function finishStartup() {
    process.removeListener('SIGINT', interruptStartup);
    process.removeListener('SIGTERM', terminateStartup);
  }
  /** Mutations finish before cleanup so an interrupted CLI cannot create late orphan resources.
   * @param {string[]} args @param {number} [timeout]
   */
  async function startupDocker(args, timeout = 30_000) {
    startupController.signal.throwIfAborted();
    const result = await docker(args, timeout, args[0] === 'pull' ? startupController.signal : undefined);
    startupController.signal.throwIfAborted();
    return result;
  }
  const labels = [
    '--label',
    `${OWNER_LABEL}=${OWNER}`,
    '--label',
    `${RUN_LABEL}=${runId}`,
    '--label',
    `${NONCE_LABEL}=${nonceHash(nonce)}`,
  ];
  /** @type {NodeJS.ProcessEnv} */
  const previous = {};
  const environmentKeys = [
    'NODE_ENV',
    'APP_PROFILE',
    'CONFIG_FILE',
    'TEST_DATABASE_URL',
    'TEST_PROOF_FILE',
    'TEST_RUN_ID',
    'TEST_MAILPIT_HTTP_URL',
    'TEST_REDIS_URL',
  ];
  for (const key of environmentKeys) previous[key] = process.env[key];
  let environmentChanged = false;
  /** @type {Promise<void> | undefined} */
  let cleanupPromise;
  /** @type {string[]} */
  const secrets = [];

  function cleanup() {
    cleanupPromise ??= performCleanup().catch((error) => {
      cleanupPromise = undefined;
      throw error;
    });
    return cleanupPromise;
  }

  /** @param {string} role @param {string} image @param {string[]} args @param {number[]} ports @param {string[]} [command]
   * @param {((id:string)=>void)} [attach] */
  async function addContainer(role, image, args, ports, command = [], attach) {
    startupController.signal.throwIfAborted();
    if (!/^[a-z][a-z0-9-]*$/.test(role) || containers[role]) throw new Error('Invalid or duplicate fixture role');
    const resource = { id: '', name: `${runId}-${role}`, ports: /** @type {Record<string, number>} */ ({}) };
    containers[role] = resource;
    try {
      await startupDocker(['image', 'inspect', image], 15_000);
    } catch {
      console.log(`[${runId}] pulling ${image}`);
      await startupDocker(['pull', image], 180_000);
    }
    resource.id = await startupDocker(
      [
        ...(attach ? ['create', '--log-driver', 'none'] : ['run', '--detach']),
        '--name',
        resource.name,
        '--network',
        networkId,
        '--network-alias',
        lease && role === 'redis' ? runId + '-redis' : role,
        ...labels,
        '--label',
        `${ROLE_LABEL}=${role}`,
        ...ports.flatMap((port) => ['--publish', `127.0.0.1::${port}`]),
        ...args,
        image,
        ...command,
      ],
      30_000,
    );
    if (attach) {
      attach(resource.id);
      await waitFor(
        async (signal) => {
          const status = await docker(['inspect', '--format', '{{.State.Status}}', resource.id], 5000, signal);
          if (status !== 'running') throw new Error('Attached process did not start');
        },
        'attached runtime',
        15000,
        startupController.signal,
      );
    }
    const inspected = /** @type {Array<{NetworkSettings: {Ports: Record<string, Array<{HostPort: string}>>}}> } */ (
      JSON.parse(await startupDocker(['inspect', '--type', 'container', resource.id]))
    );
    for (const port of ports)
      resource.ports[String(port)] = Number(inspected[0].NetworkSettings.Ports[`${port}/tcp`][0].HostPort);
    console.log(`[${runId}] started ${role} (${resource.name})`);
    return resource;
  }

  async function performCleanup() {
    finishStartup();
    /** @type {string[]} */
    const failures = [];
    for (const child of children.reverse()) {
      try {
        await stopChild(child);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    for (const resource of Object.values(containers).reverse()) {
      try {
        const inspected = /** @type {Array<{Id: string, Config: {Labels: Record<string,string>}}> } */ (
          JSON.parse(await docker(['inspect', '--type', 'container', resource.id || resource.name]))
        );
        const owned = inspected[0];
        if (
          !owned ||
          owned.Config.Labels[OWNER_LABEL] !== OWNER ||
          owned.Config.Labels[RUN_LABEL] !== runId ||
          owned.Config.Labels[NONCE_LABEL] !== nonceHash(nonce)
        ) {
          throw new Error(`Refusing to remove unowned resource ${resource.name}`);
        }
        const material = owned.Config.Labels[ROLE_LABEL]?.startsWith('fixture-keys-');
        await docker(['rm', '--force', ...(material ? ['--volumes'] : []), owned.Id], 20_000);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/No such (?:container|object)/i.test(message)) failures.push(message);
      }
    }
    if (minioBuildRequested) {
      try {
        const inspected = /** @type {Array<{Config: {Labels: Record<string,string>}}> } */ (
          JSON.parse(await docker(['image', 'inspect', minioImage]))
        );
        const owned = inspected[0];
        if (
          !owned ||
          owned.Config.Labels[OWNER_LABEL] !== OWNER ||
          owned.Config.Labels[RUN_LABEL] !== runId ||
          owned.Config.Labels[NONCE_LABEL] !== nonceHash(nonce)
        ) {
          throw new Error('Refusing to remove a MinIO image without matching ownership');
        }
        await docker(['image', 'rm', minioImage], 20_000);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/No such image/i.test(message)) failures.push(message);
      }
    }
    if (networkRequested) {
      try {
        const inspected =
          /** @type {Array<{Id: string, Labels: Record<string,string>, Containers: Record<string,unknown>}>} */ (
            JSON.parse(await docker(['network', 'inspect', networkId || networkName]))
          );
        const owned = inspected[0];
        if (
          (networkId && owned.Id !== networkId) ||
          owned.Labels[OWNER_LABEL] !== OWNER ||
          owned.Labels[RUN_LABEL] !== runId ||
          owned.Labels[NONCE_LABEL] !== nonceHash(nonce) ||
          Object.keys(owned.Containers).length
        ) {
          throw new Error('Refusing to remove a network without matching ownership or with attached resources');
        }
        await docker(['network', 'rm', owned.Id], 20_000);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/(?:No such network|network .* not found)/i.test(message)) failures.push(message);
      }
    }
    if (environmentChanged)
      for (const key of environmentKeys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    const resolvedTemp = path.resolve(tempDir);
    if (
      path.dirname(resolvedTemp) === path.resolve(os.tmpdir()) &&
      path.basename(resolvedTemp).startsWith(`${runId}-`)
    ) {
      rmSync(resolvedTemp, { recursive: true, force: true });
    } else failures.push('Refusing to remove an unexpected temporary directory');
    if (failures.length) throw new Error(`Owned cleanup failed: ${failures.join('; ')}`);
    console.log(`[${runId}] cleaned only this run's containers, images and network`);
  }

  try {
    await startupDocker(['version', '--format', '{{.Server.Version}}'], 15_000);
    if (lease) {
      lease.signal.throwIfAborted();
      const [network] = JSON.parse(await startupDocker(['network', 'inspect', lease.id]));
      if (
        network.Id !== lease.id ||
        network.Name !== lease.name ||
        network.Labels[OWNER_LABEL] !== OWNER ||
        network.Labels[RUN_LABEL] !== lease.run ||
        network.Labels[NONCE_LABEL] !== lease.ownerHash
      )
        throw new Error('Replacement network changed');
      networkId = lease.id;
    } else
      networkId = await allocateNetwork(
        async (subnet) => {
          networkRequested = true;
          return startupDocker(['network', 'create', ...labels, ...(subnet ? ['--subnet', subnet] : []), networkName]);
        },
        subnetPolicy,
        (message) => console.warn(`[${runId}] ${message}`),
      );
    const database = `m0_${suffix}`;
    const user = `m0_${suffix.slice(0, 12)}`;
    const password = randomBytes(24).toString('hex');
    secrets.push(password);
    const pgTLS = secure ? require('./secure-services.cjs').pgServer(tempDir) : undefined;
    const postgres = await addContainer(
      'postgres',
      images.postgres,
      [
        '--tmpfs',
        '/var/lib/postgresql/data:rw',
        '--env',
        `POSTGRES_DB=${database}`,
        '--env',
        `POSTGRES_USER=${user}`,
        '--env',
        `POSTGRES_PASSWORD=${password}`,
        ...(pgTLS?.args ?? []),
      ],
      [5432],
      pgTLS?.command,
    );
    const redisPassword = randomBytes(24).toString('hex');
    secrets.push(redisPassword);
    const redisContainer = await addContainer(
      'redis',
      images.redis,
      ['--tmpfs', '/data:rw'],
      [6379],
      ['redis-server', '--save', '', '--appendonly', 'no', '--requirepass', redisPassword],
    );
    const dsn = { host: '127.0.0.1', port: postgres.ports['5432'], user, password, database };
    await waitFor((signal) => postgresReady(dsn, signal), 'disposable PostgreSQL', 60_000, startupController.signal);
    /** @type {import('./ownership.cjs').OwnershipProof} */
    let proof;
    proof = await withDeadline(
      (signal) =>
        withPostgres(dsn, signal, async (markerClient) => {
          const identity = await markerClient.query('SELECT system_identifier::text FROM pg_control_system()');
          /** @type {import('./ownership.cjs').OwnershipProof} */
          const createdProof = {
            version: 1,
            runId,
            nonce,
            containerId: postgres.id,
            systemIdentifier: String(identity.rows[0].system_identifier),
            host: dsn.host,
            port: dsn.port,
            user,
            database,
          };
          await markerClient.query('CREATE SCHEMA codex_test_provenance');
          await markerClient.query(
            'CREATE TABLE codex_test_provenance.owner (run_id text PRIMARY KEY, nonce text NOT NULL, container_id text NOT NULL, system_identifier text NOT NULL)',
          );
          await markerClient.query('INSERT INTO codex_test_provenance.owner VALUES ($1,$2,$3,$4)', [
            runId,
            nonce,
            postgres.id,
            createdProof.systemIdentifier,
          ]);
          return createdProof;
        }),
      'PostgreSQL ownership marker',
      15000,
      startupController.signal,
    );
    writeFileSync(proofPath, JSON.stringify(proof), { mode: 0o600 });
    if (tier !== 'integration') {
      // Build the same verified release used by Compose, with this run's ownership.
      minioBuildRequested = true;
      console.log(`[${runId}] building MinIO from checksum-pinned official release assets`);
      await startupDocker(['build', ...labels, '--tag', minioImage, path.join(ROOT, 'docker/minio')], 300_000);
      await addContainer(
        'minio',
        minioImage,
        ['--tmpfs', '/data:rw', '--env', `MINIO_ROOT_USER=m0${suffix}`, '--env', `MINIO_ROOT_PASSWORD=${password}`],
        [9000],
        ['server', '/data'],
      );
      await addContainer(
        'mailpit',
        images.mailpit,
        ['--env', 'MP_SMTP_AUTH_ACCEPT_ANY=1', '--env', 'MP_SMTP_AUTH_ALLOW_INSECURE=1'],
        [1025, 8025],
      );
    }
    const authPort = tier === 'integration' ? 0 : Number(await freePort());
    const config = configuration(tier, runId, dsn, containers, authPort);
    config.redis.password = redisPassword;
    config.s3.accessKey = `m0${suffix}`;
    config.s3.secretKey = password;
    writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
    const env = {
      ...runnerEnvironment(process.env),
      NODE_ENV: 'test',
      APP_PROFILE: 'test',
      CONFIG_FILE: configPath,
      TEST_PROOF_FILE: proofPath,
      TEST_RUN_ID: runId,
      TEST_DATABASE_URL: `postgresql://${user}:${password}@127.0.0.1:${dsn.port}/${database}`,
      TEST_REDIS_URL: `redis://:${redisPassword}@127.0.0.1:${redisContainer.ports['6379']}/2`,
      TEST_MAILPIT_HTTP_URL: tier === 'integration' ? '' : `http://127.0.0.1:${containers.mailpit.ports['8025']}`,
    };
    for (const key of environmentKeys) process.env[key] = env[key];
    environmentChanged = true;
    await withDeadline(
      (signal) => withPostgres(dsn, signal, (client) => assertOwnedDatabase(client, dsn, proofPath)),
      'PostgreSQL ownership verification',
      45000,
      startupController.signal,
    );
    await waitFor(
      (signal) => redisReady(env.TEST_REDIS_URL, `${runId}:owner`, nonce, signal),
      'disposable Redis',
      60_000,
      startupController.signal,
    );
    if (tier !== 'integration') {
      await waitFor(
        (signal) => httpReady(`${config.s3.endpoint}/minio/health/ready`, signal),
        'disposable MinIO',
        60_000,
        startupController.signal,
      );
      const s3 = new S3Client({
        endpoint: config.s3.endpoint,
        region: config.s3.region,
        forcePathStyle: true,
        credentials: { accessKeyId: config.s3.accessKey, secretAccessKey: config.s3.secretKey },
        requestHandler: { connectionTimeout: 3000, requestTimeout: 5000 },
        maxAttempts: 1,
      });
      try {
        await withDeadline(
          async (signal) => {
            await s3.send(new CreateBucketCommand({ Bucket: config.s3.bucket }), { abortSignal: signal });
            await s3.send(
              new PutBucketVersioningCommand({
                Bucket: config.s3.bucket,
                VersioningConfiguration: { Status: 'Enabled' },
              }),
              { abortSignal: signal },
            );
          },
          'MinIO bucket initialization',
          15000,
          startupController.signal,
        );
      } finally {
        s3.destroy();
      }
      await waitFor(
        async (signal) => {
          await httpReady(`http://127.0.0.1:${containers.mailpit.ports['8025']}/readyz`, signal);
          await tcpReady(config.mailer.port, signal);
        },
        'disposable Mailpit',
        60_000,
        startupController.signal,
      );
    }
    startupController.signal.throwIfAborted();
    finishStartup();
    return {
      retireSource: async () => {
        if (lease || !secure || tier !== 'docker-smoke') throw new Error('Invalid recovery source');
        const verified = await withPostgres(dsn, startupController.signal, (client) =>
          assertOwnedDatabase(client, dsn, proofPath),
        );
        if (verified.containerId !== postgres.id) throw new Error('Recovery source changed');
        await startupDocker(['stop', '--time', '15', verified.containerId]);
        const token = Object.freeze({
          name: networkName,
          id: networkId,
          run: runId,
          ownerHash: nonceHash(nonce),
          signal: startupController.signal,
        });
        leases.add(token);
        return token;
      },
      runId,
      nonce,
      networkName,
      networkId,
      pgTLS,
      tempDir,
      proofPath,
      configPath,
      dsn,
      env,
      config,
      containers,
      addContainer,
      cleanup,
      children,
      docker: startupDocker,
      signal: startupController.signal,
      abort: () => startupController.abort(new Error('Interrupted disposable infrastructure work')),
    };
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      console.error(cleanupError instanceof Error ? cleanupError.message : cleanupError);
    }
    /** Retain sanitized causes without leaking Docker run credentials.
     * @param {unknown} failure @param {number} [depth] @returns {Error} */
    function sanitized(failure, depth = 0) {
      let message = failure instanceof Error ? failure.message : String(failure);
      for (const secret of secrets) message = message.split(secret).join('[redacted]');
      return new Error(message, {
        cause: depth < 4 && failure instanceof Error && failure.cause ? sanitized(failure.cause, depth + 1) : undefined,
      });
    }
    throw sanitized(error);
  }
}

/** @param {Lease} lease @param {(ctx:Awaited<ReturnType<typeof createEnvironment>>)=>Promise<void>} work */
async function withReplacement(lease, work) {
  return runWithContext(await createEnvironment('integration', true, lease), work);
}
module.exports = {
  withReplacement,
  withEnvironment,
  createEnvironment,
  runWithContext,
  runNode,
  waitFor,
  tcpReady,
  runnerEnvironment,
  ROOT,
};
