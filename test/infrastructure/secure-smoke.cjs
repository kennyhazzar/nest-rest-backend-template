const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { join, basename } = require('node:path');
const { writeFileSync } = require('node:fs');
const { waitFor, tcpReady } = require('./environment.cjs');
const { withPostgres, httpReady } = require('./readiness.cjs');
const { assertOwnedDatabase } = require('./ownership.cjs');
const { rpcFixture, authCalls } = require('./rpc-fixture.cjs');
const { secureServices, mount } = require('./secure-services.cjs');
const { applyFixtureGrants, grantBootstrap } = require('./pg-grants.cjs');
const { issueAuthority } = require('./tls-fixture.cjs');
/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Context */

const secret = () => randomBytes(24).toString('hex');
const root = '/run/secrets/template/';
const dist = 'dist/apps/backend/apps/backend/';
const localHost = { environment: 'production' };

/** Only app-owned credentials are mounted in each process. Synthetic temp files are scoped by the
 * parent's private directory. Copy keys into a private tmpfs to preserve 0600 across Docker Desktop.
 * @param {Context} ctx @param {string} name @param {object} config @param {string[]} [files]
 */
function roleArgs(ctx, name, config, files = []) {
  const filename = join(ctx.tempDir, name + '.json');
  writeFileSync(filename, JSON.stringify(config), { flag: 'wx', mode: 0o644 });
  const args = [
    '--env',
    'APP_PROFILE=production',
    '--env',
    'CONFIG_FILE=/fixture/config.json',
    ...mount(filename, '/fixture/config.json'),
  ];
  for (const path of files) args.push(...mount(path, root + basename(path)));
  return args;
}

/** @param {Context} ctx @param {string} account @param {string[]} chain @param {string} key @param {object} config @param {string} image @param {string} main @param {number} port @param {boolean} [refused] */
async function runtime(ctx, account, chain, key, config, image, main, port, refused = false) {
  const args = roleArgs(ctx, account, config);
  for (const file of [...chain, key]) args.push(...mount(file, '/material/' + basename(file)));
  args.push(
    '--tmpfs',
    '/run/secrets/template:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700',
    '--entrypoint',
    'sh',
  );
  const app = await ctx.addContainer(account, image, args, refused ? [] : [port], [
    '-ec',
    'umask 077; cp /material/* /run/secrets/template/; chmod 600 /run/secrets/template/*.key; exec node ' + main,
  ]);
  if (refused) {
    assert.equal(await ctx.docker(['wait', app.id], 30000), '1', 'Invalid installed state must stop startup');
    return app;
  }
  await waitFor(
    async (signal) => {
      if (port === 3000) await httpReady('http://127.0.0.1:' + app.ports['3000'] + '/api/v1/health/ready', signal);
      else await tcpReady(app.ports['50051'], signal);
    },
    account + ' with verified production profile',
    45000,
    ctx.signal,
  );
  return app;
}

/** Damage one fact in a fresh proven fixture. The positive control starts with the same profile.
 * @param {Context} ctx @param {'seed'|'tracking'} reason @param {()=>Promise<unknown>} probe
 */
async function invalidInstallation(ctx, reason, probe) {
  await withPostgres(ctx.dsn, ctx.signal, async (client) => {
    await assertOwnedDatabase(client, ctx.dsn, ctx.proofPath);
    const seed = reason === 'seed';
    const query = seed
      ? 'SELECT "catalogVersion" AS value FROM template_seed_state WHERE id'
      : 'SELECT hash AS value FROM drizzle.__drizzle_migrations ORDER BY id LIMIT 1';
    const update = seed
      ? 'UPDATE template_seed_state SET "catalogVersion"=$1 WHERE id'
      : 'UPDATE drizzle.__drizzle_migrations SET hash=$1 WHERE id=(SELECT min(id) FROM drizzle.__drizzle_migrations)';
    const previous = (await client.query(query)).rows[0].value;
    const bad = seed ? 0 : 'fixture-corrupt';
    assert.notEqual(previous, bad);
    assert.equal((await client.query(update, [bad])).rowCount, 1);
    try {
      await probe();
      assert.equal((await client.query(query)).rows[0].value, bad);
    } finally {
      await client.query(update, [previous]);
    }
  });
}

/** @param {Context} ctx @param {string} backend @param {import('pg').Client} control @param {{archive:Buffer,operator:string,authorize:()=>Promise<void>}} [restore] */
async function provision(ctx, backend, control, restore) {
  const { docker } = ctx;
  assert(ctx.pgTLS);
  const caFile = ctx.pgTLS.caFile;
  const proof = await assertOwnedDatabase(control, ctx.dsn, ctx.proofPath);
  const id = ctx.runId.slice(3, 13);
  const logins = {
    backend: 'backend_' + id,
    auth: 'auth_' + id,
    installer: 'installer_' + id,
    migrator: 'migrator_' + id,
    operator: restore?.operator ?? 'operator_' + id,
  };
  const passwords = { backend: secret(), auth: secret(), installer: secret(), migrator: secret(), operator: secret() };
  const database = ctx.dsn.database;
  for (const [purpose, login] of Object.entries(logins)) {
    const pass = passwords[/** @type {keyof typeof passwords} */ (purpose)];
    assert(/^[a-z_0-9]+$/.test(login) && /^[a-f0-9]+$/.test(pass));
    await control.query('CREATE ROLE ' + login + " LOGIN PASSWORD '" + pass + "'");
  }
  // The runner remains owner of its proof table. Only the two jobs get temporary read-only proof rights.
  await control.query('ALTER DATABASE "' + database + '" OWNER TO ' + logins.migrator);
  await control.query('GRANT CREATE ON SCHEMA public TO ' + logins.migrator);
  const jobs = logins.installer + ',' + logins.migrator;
  for (const grant of [
    'USAGE ON SCHEMA codex_test_provenance',
    'SELECT ON codex_test_provenance.owner',
    'EXECUTE ON FUNCTION pg_catalog.pg_control_system()',
  ])
    await control.query('GRANT ' + grant + ' TO ' + jobs);

  const endpoint = { host: 'postgres', port: 5432, db: database, ssl: true, caFile: root + basename(caFile) };
  /** @param {keyof typeof logins} purpose */
  const db = (purpose) => ({ ...endpoint, username: logins[purpose], password: passwords[purpose] });
  /** @param {string} name @param {'installer'|'migrator'} purpose @param {'ok'|'wrong-owner'|'wrong-ca'} expected @param {boolean} [fresh] */
  async function job(name, purpose, expected, fresh = false) {
    await assertOwnedDatabase(control, ctx.dsn, ctx.proofPath);
    const isMigration = purpose === 'migrator';
    const role = isMigration ? 'migrate' : 'bootstrap';
    const target = db(purpose);
    const trust = expected === 'wrong-ca' ? issueAuthority(ctx.tempDir, name + '-ca').caFile : caFile;
    target.caFile = root + basename(trust);

    const cfg = { role, host: localHost, database: target, ...(fresh ? { admin: ctx.config.admin } : {}) };
    const payload = join(ctx.tempDir, name + '-proof.json');
    writeFileSync(
      payload,
      JSON.stringify({ ...proof, actor: logins[purpose], nonce: expected === 'wrong-owner' ? secret() : proof.nonce }),
      { mode: 0o644, flag: 'wx' },
    );
    const args = [
      ...roleArgs(ctx, name, cfg, [trust]),
      ...mount(payload, '/fixture/proof.json'),
      ...mount(join(__dirname, 'secure-job-guard.cjs'), '/fixture/job.cjs'),
    ];
    const c = await ctx.addContainer(
      name,
      backend,
      args,
      [],
      [
        'node',
        '--require',
        '/fixture/job.cjs',
        dist + (isMigration ? 'scripts/migrate.cjs' : 'src/modules/migration/bootstrap-cli.js'),
      ],
    );
    const code = await docker(['wait', c.id], 60000);
    const marker = await docker(['logs', c.id]);
    assert(
      marker.includes(
        expected === 'wrong-owner'
          ? 'FIXTURE_OWNER_MISMATCH'
          : expected === 'wrong-ca'
            ? 'FIXTURE_TLS_REJECTED'
            : 'FIXTURE_OWNER_CONFIRMED',
      ),
      name + ' probe',
    );
    assert.equal(code, expected === 'ok' ? '0' : '1', name);
    if (expected !== 'ok') {
      const check = await control.query("SELECT to_regclass('drizzle.__drizzle_migrations') IS NULL AS empty");
      assert(check.rows[0].empty);
    }
  }
  if (restore) {
    await require('./restore.cjs').transfer(ctx, 'restore', restore.archive, logins.migrator);
    await assertOwnedDatabase(control, ctx.dsn, ctx.proofPath);
    await restore.authorize();
  } else {
    await job('wrong-proof', 'migrator', 'wrong-owner');
    await job('wrong-ca', 'migrator', 'wrong-ca');
  }
  await job('migration', 'migrator', 'ok');
  await job('same-migration', 'migrator', 'ok');
  await grantBootstrap(control, logins.installer);
  if (!restore) await job('install', 'installer', 'ok', true);
  await job('reconcile', 'installer', 'ok');
  await applyFixtureGrants(control, logins);
  for (const grant of [
    'USAGE ON SCHEMA codex_test_provenance',
    'SELECT ON codex_test_provenance.owner',
    'EXECUTE ON FUNCTION pg_catalog.pg_control_system()',
  ])
    await control.query('REVOKE ' + grant + ' FROM ' + jobs);
  const op = {
    role: 'operator',
    host: localHost,
    database: { ...endpoint, username: logins.backend },
    operator: { serviceLogins: [logins.backend, logins.auth, logins.installer, logins.migrator] },
  };
  const dsn = join(ctx.tempDir, 'operator.env');
  writeFileSync(
    dsn,
    'M3_OPERATOR_DSN=postgresql://' + logins.operator + ':' + passwords.operator + '@postgres:5432/' + database + '\n',
    { mode: 0o600, flag: 'wx' },
  );
  const check = await ctx.addContainer(
    'templates',
    backend,
    [...roleArgs(ctx, 'templates', op, [caFile]), '--env-file', dsn],
    [],
    ['node', dist + 'src/modules/mail/infrastructure/operator-cli.js', '--check-templates'],
  );
  assert.equal(await docker(['wait', check.id], 45000), '0', 'personal operator template preflight');
  return { backend: db('backend'), auth: db('auth'), operator: db('operator') };
}

/** Validate all commands under the actual production auth grants, before enabling any worker.
 * Only the verified control session can observe the encrypted fixture envelope.
 * @param {Context} ctx @param {number} port
 */
async function restrictedAuth(ctx, port) {
  const rpc = authCalls(ctx.tempDir, port, ctx.config.grpc.authService.sharedSecret);
  const { email, password } = ctx.config.admin;
  try {
    await rpc.ready();
    const initial = await rpc.call('Login', { email, password });
    const userId = initial.userId;
    assert(userId && initial.accessToken);
    const rotated = await rpc.call('RefreshTokens', { refreshToken: initial.refreshToken });
    await rpc.call('Logout', { refreshToken: rotated.refreshToken });
    const second = await rpc.call('Login', { email, password });
    await rpc.call('LogoutAll', { accessToken: second.accessToken, userId });
    const third = await rpc.call('Login', { email, password });
    const next = secret() + 'aA1!';
    await rpc.call('ChangePassword', {
      accessToken: third.accessToken,
      userId,
      currentPassword: password,
      newPassword: next,
    });
    const recovery = await rpc.call('ForgotPassword', { email });
    assert(recovery.userId === userId, 'Durable intent under auth grants');
    const { PayloadVault } = require(join(__dirname, '../../dist/apps/backend/libs/delivery/payload-vault.js'));
    const { ConfigService } = require('@nestjs/config');
    const vault = new PayloadVault(new ConfigService(ctx.config));
    const query =
      'SELECT p.*,m.purpose,m."recipientUserId",m."recoveryId",m."expectedEpoch",m."to" FROM mail_payload p JOIN mail m ON m.id=p."mailId" JOIN delivery_outbox o ON o."mailId"=m.id JOIN password_reset_token t ON t.id=m."recoveryId" WHERE m."recipientUserId"=$1';
    const rows = await withPostgres(ctx.dsn, ctx.signal, async (client) => {
      await assertOwnedDatabase(client, ctx.dsn, ctx.proofPath);
      return (await client.query(query, [userId])).rows;
    });
    assert.equal(rows.length, 1);
    const bytes = vault.open(rows[0], rows[0]);
    try {
      await rpc.call('ResetPassword', { token: bytes.toString(), newPassword: password });
    } finally {
      bytes.fill(0);
    }
    await withPostgres(ctx.dsn, ctx.signal, async (client) => {
      await assertOwnedDatabase(client, ctx.dsn, ctx.proofPath);
      assert.equal((await client.query(query, [userId])).rows.length, 0);
    });
  } finally {
    rpc.close();
  }
  console.log('Restricted auth PASS: seven commands, recovery intent and terminal payload cleanup');
}

/** @param {Context} ctx @param {string} backend @param {string} auth */
async function secureSmoke(ctx, backend, auth) {
  const minio = await ctx.docker(['inspect', '--format', '{{.Image}}', ctx.containers.minio.id]);
  const redis = await ctx.docker(['inspect', '--format', '{{.Image}}', ctx.containers.redis.id]);
  const mailpit = await ctx.docker(['inspect', '--format', '{{.Image}}', ctx.containers.mailpit.id]);
  assert(ctx.pgTLS);
  const pgCA = ctx.pgTLS.caFile;
  const db = await withPostgres(ctx.dsn, ctx.signal, (client) => provision(ctx, backend, client));
  const rpc = rpcFixture(ctx.tempDir);
  const host = { ...localHost, origin: 'https://localhost' };
  const shared = {
    jwt: ctx.config.jwt,
    auth: { mode: 'HYBRID', trustedOrigins: [host.origin], csrf: ctx.config.auth.csrf },
    captcha: { ...ctx.config.captcha, generationEnabled: false, issuanceEnabled: false },
  };
  const payload = ctx.config.delivery.payload;
  const sharedSecret = ctx.config.grpc.authService.sharedSecret;
  const server = {
    role: 'auth-service',
    ...shared,
    host,
    database: db.auth,
    delivery: { payload },
    grpc: {
      authService: {
        bindHost: '0.0.0.0',
        port: 50051,
        sharedSecret,
        tls: { ...rpc.server.tls, clientDnsName: 'backend.local.test' },
      },
    },
  };
  const file = (/** @type {string} */ name) => join(ctx.tempDir, name);
  const startAuth = (/** @type {boolean} */ bad) =>
    runtime(
      ctx,
      bad ? 'bad-seed' : 'auth-service',
      [pgCA, file('client-ca.crt'), file('auth.crt')],
      file('auth.key'),
      server,
      auth,
      'dist/apps/auth-service/apps/auth-service/src/main.js',
      50051,
      bad,
    );
  await invalidInstallation(ctx, 'seed', () => startAuth(true));
  const authContainer = await startAuth(false);
  await restrictedAuth(ctx, authContainer.ports['50051']);
  const svc = await secureServices(ctx, redis, minio, mailpit);
  const { runClientChecks, runEdgeChecks } = require('./secure-io.cjs');
  await runClientChecks(ctx, svc.config(true));
  // A known TCP peer keeps Docker Desktop NAT details out of the trusted IP list.
  const forward = await ctx.addContainer(
    'peer',
    backend,
    [],
    [3001, 3002],
    [
      'node',
      '-e',
      "const net=require('node:net'); for(const i of [1,2])net.createServer(client=>{ const upstream=net.connect(3000,'api-'+i); client.on('error',()=>upstream.destroy()).on('close',()=>upstream.destroy()); upstream.on('error',()=>client.destroy()).on('close',()=>client.destroy()); client.pipe(upstream).pipe(client) }).listen(3000+i,'0.0.0.0')",
    ],
  );
  const ip = await ctx.docker([
    'inspect',
    '--format',
    '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
    forward.id,
  ]);
  assert.match(ip, /^\d+\.\d+\.\d+\.\d+$/);
  const api = {
    role: 'backend',
    ...shared,
    log: { level: 'warn', colorize: false },
    host: { ...host, hostname: '0.0.0.0', port: 3000, trustedProxies: [ip] },
    database: db.backend,
    delivery: { payload, workersEnabled: false },
    security: ctx.config.security,
    grpc: { authService: { url: 'auth-service:50051', deadlineMs: 5000, sharedSecret, tls: rpc.client.tls } },
    ...svc.config(false),
  };
  const startApi = (/** @type {number} */ i) =>
    runtime(
      ctx,
      i ? 'api-' + i : 'bad-history',
      [pgCA, svc.caFile, file('server-ca.crt'), file('caller.crt')],
      file('caller.key'),
      api,
      backend,
      dist + 'src/main.js',
      3000,
      i === 0,
    );
  await invalidInstallation(ctx, 'tracking', () => startApi(0));
  for (const i of [1, 2]) {
    const app = await startApi(i);
    const direct = 'http://127.0.0.1:' + app.ports['3000'];
    for (const path of ['/api/docs', '/api/docs-json', '/api/docs-yaml', '/api/docs/swagger-ui.css']) {
      const response = await fetch(direct + path, { signal: AbortSignal.timeout(3000) });
      await response.body?.cancel();
      assert.equal(response.status, 404);
    }
  }
  const urls = /** @type {[string,string]} */ ([3001, 3002].map((port) => 'http://127.0.0.1:' + forward.ports[port]));
  await runEdgeChecks(
    ctx,
    urls,
    async () => {
      await ctx.docker(['stop', '--time', '2', svc.quota.id]);
    },
    async () => {
      const first = ctx.containers['api-1'];
      await ctx.docker(['restart', '--time', '5', first.id]);
      const ports = JSON.parse(await ctx.docker(['inspect', '--format', '{{json .NetworkSettings.Ports}}', first.id]));
      assert.equal(ports['3000/tcp'].length, 1);
      assert.equal(ports['3000/tcp'][0].HostIp, '127.0.0.1');
      first.ports['3000'] = Number(ports['3000/tcp'][0].HostPort);
      await waitFor(
        (signal) => httpReady('http://127.0.0.1:' + first.ports['3000'] + '/api/v1/health/ready', signal),
        'restarted production replica',
        45000,
        ctx.signal,
      );
    },
  );
  console.log(
    'Production smoke PASS: owned TLS migration and seed, restricted runtime roles, mTLS, isolated quota on two replicas, SMTP and versioned S3',
  );
  for (const name of ['api-1', 'api-2', 'peer', 'auth-service']) {
    const id = ctx.containers[name].id;
    await ctx.docker(['stop', '--time', '30', id], 35000);
    if (name !== 'peer') assert.equal(await ctx.docker(['wait', id]), '0', 'Orderly stop ' + name);
  }
  await ctx.docker(['start', svc.quota.id]);
  await require('./production-drill.cjs').productionDrill(ctx, { api, server, backend, auth, svc, provision, db });
}
module.exports = { secureSmoke, provision };
