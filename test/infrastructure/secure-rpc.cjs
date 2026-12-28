// @ts-check
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { on } = require('node:events');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const argon2 = require('argon2');
const { assertOwnedDatabase, validateAppConfiguration } = require('./ownership.cjs');
const { withRequiredChild } = require('./processes.cjs');
const { waitFor, tcpReady, withPostgres } = require('./readiness.cjs');
const { issueAuthority } = require('./tls-fixture.cjs');

const root = join(__dirname, '../..');
const { hashCaptchaSubject } = require(join(root, 'dist/apps/auth-service/libs/auth/captcha-proof.js'));
/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Context */
/** @typedef {import('pg').Client} Database */
/** @typedef {import('node:child_process').ChildProcess} Child */

/** @param {string} value */
function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** @param {Context} context @param {'auth-service'|'backend'} role @param {object} transport */
function child(context, role, transport) {
  const configuration = {
    ...context.config,
    grpc: { authService: { sharedSecret: context.config.grpc.authService.sharedSecret, ...transport } },
    delivery: { ...context.config.delivery, workersEnabled: false },
    captcha: { ...context.config.captcha, issuanceEnabled: false, generationEnabled: false },
  };
  validateAppConfiguration(context.dsn, configuration);
  const filename = join(context.tempDir, 'rpc-' + role + '.json');
  writeFileSync(filename, JSON.stringify(configuration), { flag: 'wx', mode: 0o600 });
  const processHandle = fork(join(root, 'dist/apps', role, 'apps', role, 'src/main.js'), [], {
    cwd: root,
    execArgv: ['--require', join(__dirname, 'secure-rpc-hooks.cjs')],
    env: { ...context.env, CONFIG_FILE: filename },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  context.children.push(processHandle);
  return processHandle;
}

/** @param {Database} db @param {number} failures */
async function account(db, failures) {
  const email = randomUUID() + '@example.test';
  const password = randomBytes(20).toString('base64url') + '!9Aa';
  const result = await db.query(
    'INSERT INTO "user" (email,password,name,surname,"roleId",verified,blocked,language,"failedLoginAttempts","failedLoginWindowStartedAt") ' +
      "SELECT $1,$2,'RPC','Fixture',id,true,false,'en',$3,now() FROM user_role WHERE type='user' AND \"deletedAt\" IS NULL LIMIT 1 RETURNING id",
    [email, await argon2.hash(password), failures],
  );
  assert.equal(result.rowCount, 1, 'An installed role is required');
  return { id: String(result.rows[0].id), email, password };
}

/** @param {Database} db @param {string} pepper @param {string} email */
async function proof(db, pepper, email) {
  const token = randomBytes(32).toString('hex');
  const template = await db.query(
    "INSERT INTO captcha_template(code,name,generator,status) VALUES ($1,'RPC','owned','active') RETURNING id",
    [randomUUID()],
  );
  const config = await db.query(
    "INSERT INTO captcha_config(\"templateId\",version,status,state,\"pepperId\") VALUES ($1,1,'active','active','legacy') RETURNING id",
    [template.rows[0].id],
  );
  const asset = await db.query(
    'INSERT INTO captcha_asset("templateId","configId","expiresAt","storageKey","identityVersion",state,"answerHash","answerNormalizedHash",status,"usedCount") ' +
      "VALUES ($1,$2,now()+interval '5 minutes','owned/unused','legacy','used',$3,$4,'used',1) RETURNING id",
    [template.rows[0].id, config.rows[0].id, digest(randomUUID()), digest(randomUUID())],
  );
  const challenge = await db.query(
    'INSERT INTO captcha_challenge("assetId",context,status,"attemptsCount","expiresAt","completedAt") ' +
      "VALUES ($1,'login','passed',1,now()+interval '5 minutes',now()) RETURNING id",
    [asset.rows[0].id],
  );
  await db.query(
    'INSERT INTO captcha_proof("challengeId","tokenDigest",context,"subjectHash","expiresAt") ' +
      "VALUES ($1,$2,'login',$3,now()+interval '5 minutes')",
    [challenge.rows[0].id, digest(token), hashCaptchaSubject(pepper, email)],
  );
  return token;
}

/** All assertions use booleans, counts and finite outcomes, keeping credentials out of failures.
 * @param {Database} db @param {string} id @param {string} token @param {boolean} committed */
async function checkStrike(db, id, token, committed) {
  const result = await db.query(
    'SELECT u."failedLoginAttempts" AS attempts,u."lockedUntil" IS NOT NULL AS locked,p."consumedAt" IS NOT NULL AS consumed,' +
      '(SELECT count(*)::int FROM auth_session WHERE "userId"=u.id) AS sessions,' +
      '(SELECT count(*)::int FROM mail m JOIN delivery_outbox o ON o."mailId"=m.id WHERE m."recipientUserId"=u.id AND m.purpose=\'lock_alert\') AS notices ' +
      'FROM "user" u CROSS JOIN captcha_proof p WHERE u.id=$1 AND p."tokenDigest"=$2',
    [id, digest(token)],
  );
  assert.deepEqual(result.rows, [
    { attempts: committed ? 5 : 4, locked: committed, consumed: committed, sessions: 0, notices: committed ? 1 : 0 },
  ]);
}

/** @param {Database} db @param {string} token @param {boolean} rotated @param {boolean} revoked */
async function checkFamily(db, token, rotated, revoked) {
  const result = await db.query(
    'SELECT s."revokedAt" IS NOT NULL AS revoked,r."consumedAt" IS NOT NULL AS consumed,' +
      '(SELECT count(*)::int FROM refresh WHERE "sessionId"=s.id) AS generations,' +
      '(SELECT count(*)::int FROM refresh WHERE "sessionId"=s.id AND "consumedAt" IS NULL AND NOT "isRevoked") AS live ' +
      'FROM refresh r JOIN auth_session s ON s.id=r."sessionId" WHERE r."tokenDigest"=$1',
    [digest(token)],
  );
  assert.deepEqual(result.rows, [{ revoked, consumed: rotated, generations: rotated ? 2 : 1, live: revoked ? 0 : 1 }]);
}

/** @typedef {{data?:{refreshToken?:string},error?:{code?:string,details?:{messageKey?:string}}}} Body */
/** @param {Context} context @param {Database} db @param {Child} auth @param {Child} backend @param {AbortSignal} parent */
async function exercise(context, db, auth, backend, parent) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(90000)]);
  const events = on(auth, 'message', { signal });
  const http = on(backend, 'message', { signal });
  let stage = 'backend-start';
  /** @param {string} expected @param {Promise<unknown>} [pending] */
  const expectEvent = async (expected, pending) => {
    stage = expected;
    const receipt = events.next();
    const event = pending
      ? await Promise.race([
          receipt,
          pending.then(() => {
            throw new Error('RPC_REPLY_BEFORE_BARRIER');
          }),
        ])
      : await receipt;
    assert.equal(event.value?.[0], expected);
  };
  /** @param {string} point */
  const release = (point) => {
    if (auth.connected) auth.send('release:' + point);
  };

  try {
    const port = (await http.next()).value?.[0];
    assert(typeof port === 'number' && port > 0 && port <= 65535, 'Expected the owned backend listener');
    /** @param {string} path @param {object} payload @param {AbortSignal} [abort] */
    async function post(path, payload, abort = signal) {
      const response = await fetch('http://127.0.0.1:' + port + '/api/v1/auth/' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-auth-transport': 'bearer' },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([abort, AbortSignal.timeout(10000)]),
        redirect: 'error',
      });
      const body = /** @type {Body} */ (await response.json());
      return { code: response.status, body };
    }
    const challengeAccount = async () => {
      const user = await account(db, 4);
      const captchaProof = await proof(db, context.config.captcha.hashPepper, user.email);
      return { id: user.id, payload: { email: user.email, password: randomBytes(20).toString('hex'), captchaProof } };
    };

    // Disconnect only after the actual password check. Release the server once the backend has seen the close.
    stage = 'proof-setup';
    const rejected = await challengeAccount();
    const browser = new AbortController();
    const request = post('login', rejected.payload, AbortSignal.any([browser.signal, signal])).then(
      () => false,
      () => browser.signal.aborted,
    );
    try {
      await expectEvent('password-checked', request);
      stage = 'disconnect';
      browser.abort();
      assert(await request, 'The pending login must have disconnected');
      assert.equal((await http.next()).value?.[0], 'backend-aborted');
    } finally {
      browser.abort();
      release('password-checked');
    }
    await expectEvent('released:password-checked');
    await expectEvent('strike-committed');
    await checkStrike(db, rejected.id, rejected.payload.captchaProof, true);
    stage = 'rollback';
    const fault = await challengeAccount();
    const rolledBack = await post('login', fault.payload);
    assert.equal(rolledBack.code, 503);
    await expectEvent('fault-before-commit');
    await checkStrike(db, fault.id, fault.payload.captchaProof, false);

    stage = 'login';
    const accountData = await account(db, 0);
    const login = async () => {
      const result = await post('login', { email: accountData.email, password: accountData.password });
      assert.equal(result.code, 201);
      const refreshToken = result.body.data?.refreshToken;
      assert(typeof refreshToken === 'string' && refreshToken.length > 32);
      return refreshToken;
    };
    const previous = await login();
    const other = await login();
    const lost = post('refresh', { refreshToken: previous }).catch(() => undefined);
    try {
      await expectEvent('rotation', lost);
      await expectEvent('rotation-committed', lost);
      await checkFamily(db, previous, true, false);
      await checkFamily(db, other, false, false);
      const response = await lost;
      assert(response && response.code === 503 && response.body.error?.code === 'SERVICE_UNAVAILABLE');
      assert.equal(response.body.error.details?.messageKey, 'user.auth.refreshOutcomeUnknown');
      assert(!response.body.data && !/accessToken|refreshToken/.test(JSON.stringify(response.body)));
    } finally {
      release('rotation-committed');
    }
    // A second automatic dispatch would appear in the IPC stream before the release or revoke this family.
    await expectEvent('released:rotation-committed');
    await checkFamily(db, previous, true, false);
    stage = 'explicit-replay';
    const replay = await post('refresh', { refreshToken: previous });
    assert.equal(replay.code, 403);
    await expectEvent('rotation');
    await checkFamily(db, previous, true, true);
    await checkFamily(db, other, false, false);
    stage = 'new-login';
    const replacement = await login();
    const logout = post('logout', { refreshToken: replacement }).catch(() => undefined);
    try {
      await expectEvent('logout', logout);
      await expectEvent('logout-committed', logout);
      await checkFamily(db, replacement, false, true);
      const response = await logout;
      assert(response && response.code === 503 && response.body.error?.code === 'SERVICE_UNAVAILABLE');
      assert.equal(response.body.error.details?.messageKey, 'user.auth.dependencyUnavailable');
    } finally {
      release('logout-committed');
    }
    await expectEvent('released:logout-committed');
    await checkFamily(db, other, false, false);
  } catch {
    // Never let a query error, HTTP response or assertion diff enter the runner console.
    throw new Error('RPC_FIXTURE_FAILED ' + stage);
  } finally {
    await events.return?.();
    await http.return?.();
  }
}

/** Additional E2E run after the ordinary child has closed. No database or host settings may be supplied by callers.
 * @param {Context} context @param {AbortSignal} signal */
async function runRpcRegression(context, signal) {
  await withPostgres(context.dsn, signal, async (db) => {
    await assertOwnedDatabase(db, context.dsn, context.proofPath);
    const issuer = issueAuthority(context.tempDir, 'rpc-auth-ca');
    const caller = issueAuthority(context.tempDir, 'rpc-client-ca');
    const clientDnsName = 'backend.local.test';
    const port = context.config.grpc.authService.port;
    const auth = child(context, 'auth-service', {
      port,
      bindHost: '127.0.0.1',
      tls: {
        caFile: caller.caFile,
        clientDnsName,
        ...issuer.issue('rpc-auth', ['localhost'], 'serverAuth'),
      },
    });
    await withRequiredChild(auth, 'auth RPC fixture', signal, async (authSignal) => {
      await waitFor((s) => tcpReady(port, s), 'auth RPC listener', 60000, authSignal);
      const backend = child(context, 'backend', {
        url: 'localhost:' + port,
        deadlineMs: 2000,
        tls: {
          caFile: issuer.caFile,
          ...caller.issue('rpc-backend', [clientDnsName], 'clientAuth'),
        },
      });
      await withRequiredChild(backend, 'backend RPC fixture', authSignal, (s) =>
        exercise(context, db, auth, backend, s),
      );
    });
  });
  console.log('Auth RPC regression PASS: mTLS, admitted login, rollback, lost rotation, scoped replay and logout.');
}

module.exports = { runRpcRegression };
