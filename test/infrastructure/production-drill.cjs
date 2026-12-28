// @ts-check
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { authCalls } = require('./rpc-fixture.cjs');
const { waitFor, httpReady } = require('./readiness.cjs');
const { attachedService, partialRequest } = require('./attached-service.cjs');
const { withReplacement } = require('./environment.cjs');
const { seedInspectionStock, refreshInspectionStock, runSecureInspection } = require('./secure-inspection.cjs');
const { transfer } = require('./restore.cjs');
const {
  owned,
  reference,
  matches,
  direct,
  securityCanaries,
  freezeDelivery,
  permissionChanges,
  openRecovery,
} = require('./recovery-reference.cjs');
/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Context */
/** @typedef {typeof import('./secure-smoke.cjs').provision} Provision */
/** @typedef {Awaited<ReturnType<Provision>>} Accounts */
/** @typedef {Awaited<ReturnType<typeof import('./secure-services.cjs').secureServices>>} Services */
/** @typedef {{api:object,server:object,backend:string,auth:string,svc:Services,provision:Provision,db:Accounts}} Release */
/** @typedef {Awaited<ReturnType<typeof attachedService>>} Process */
/** @param {Context} ctx */
async function sink(ctx) {
  const res = await fetch('http://127.0.0.1:' + ctx.containers.smtp.ports['8025'] + '/api/v1/messages?limit=1', {
    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(3000)]),
  });
  assert.equal(res.status, 200);
  const { total } = await res.json();
  assert(Number.isSafeInteger(total));
  return Number(total);
}
/** @param {Context} ctx @param {Context} parent @param {number} count @param {Process} app */
async function accepted(ctx, parent, count, app) {
  try {
    await waitFor(
      async (signal) =>
        owned({ ...ctx, signal }, async (db) => {
          const result = await db.query(`SELECT count(*)::int AS n,count(p."mailId")::int AS remaining FROM mail m
       JOIN mail_attempt a ON a."mailId"=m.id LEFT JOIN mail_payload p ON m.id=p."mailId"
       WHERE m.state='smtp_accepted' AND a."finishedAt" IS NOT NULL AND a."acceptedCount">0`);
          assert.equal(result.rows[0].n, count);
          assert.equal(result.rows[0].remaining, 0);
        }),
      'committed SMTP outcomes',
      45000,
      ctx.signal,
    );
    assert.equal(await sink(parent), count + parentSink(parent));
  } catch (error) {
    const counts = await owned(
      ctx,
      async (client) =>
        (
          await client.query(`SELECT
      count(*) FILTER(WHERE m.state='queued') AS queued,
      count(*) FILTER(WHERE m.state='smtp_accepted') AS accepted,
      count(*) FILTER(WHERE m.state='retry_wait') AS retry,
      count(*) FILTER(WHERE m.state='suppressed') AS suppressed,
      count(*) FILTER(WHERE o.state='leased') AS leased,
      count(*) FILTER(WHERE o.state='published') AS published,
      count(*) FILTER(WHERE o.state='ready') AS ready,
      count(*) FILTER(WHERE m.state='failed_permanent') AS permanent
      FROM mail m LEFT JOIN delivery_outbox o ON m.id=o."mailId" AND m.cycle=o.cycle`)
        ).rows[0],
    );
    console.log('Delivery state counts', counts);
    for (const code of [
      'CONSUMER_READY',
      'CONSUMER_PAUSED',
      'WORKER_UNAVAILABLE',
      'TICK_FAILED',
      'TICK_COMPLETED',
      'ENQUEUE_FAILED',
    ])
      console.log(code, app.stream.count('worker', code));
    throw error;
  }
}
const initialCounts = new WeakMap();
/** @param {Context} ctx */
function parentSink(ctx) {
  const count = initialCounts.get(ctx);
  assert(Number.isSafeInteger(count));
  return Number(count);
}
/** @param {string} url @param {object} [data] @param {Record<string,string>} [headers] */
async function request(url, data, headers = {}) {
  const response = await fetch(url, {
    method: data ? 'POST' : 'GET',
    headers: { 'x-auth-transport': 'bearer', ...(data ? { 'content-type': 'application/json' } : {}), ...headers },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const result = await response.json();
  return { status: response.status, id: response.headers.get('x-request-id'), data: result.data, error: result.error };
}
/** @param {Process} app @param {string} email @param {string} answer */
async function challenge(app, email, answer) {
  const base = app.base + '/captcha/challenges';
  const create = await request(base, { context: 'login', subject: email });
  assert.equal(create.status, 201);
  const id = create.data?.challengeId;
  assert(typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id));
  const image = await fetch(base + '/' + id + '/image', { signal: AbortSignal.timeout(5000) });
  assert.equal(image.status, 200);
  assert((await image.text()).includes(answer));
  const result = await request(base + '/' + id + '/verify', { answer });
  assert(result.data?.success && typeof result.data.proof === 'string', 'Verified versioned CAPTCHA');
  return String(result.data.proof);
}
/** @param {Process} app @param {Context} ctx */
async function drainHttp(app, ctx) {
  const health = app.base + '/health';
  const finish = await partialRequest(app.port, ctx.signal);
  const warmed = await request(health + '/ready');
  assert.equal(warmed.status, 200);
  const started = performance.now();
  await app.signal();
  await waitFor(
    async () => {
      assert(app.stream.count('lifecycle') >= 2);
    },
    'drain observation',
    5000,
    ctx.signal,
  );
  const deadline = performance.now();
  const closed = await request(health + '/ready');
  assert.equal(closed.status, 503);
  assert(closed.id && closed.error?.request_id === closed.id);
  const refusalMs = Math.ceil(performance.now() - deadline);
  assert(refusalMs < 250, 'Cached readiness leaked or stalled');
  assert.equal((await request(health + '/live')).status, 200);
  assert.equal((await request(health + '/live/extra')).status, 503);
  await app.signal('SIGINT');
  await finish();
  await app.finish();
  assert(performance.now() - started < 30000);
  console.log('HTTP drain PASS: refusal ms=' + refusalMs + ', total ms=' + Math.ceil(performance.now() - started));
}
/** Trigger lives only on the separately proven source and is removed before the cut.
 * @param {Context} ctx @param {Process} auth @param {ReturnType<typeof authCalls>} rpc */
async function drainRpc(ctx, auth, rpc) {
  return owned(ctx, async (db) => {
    await db.query(`CREATE FUNCTION public.fixture_hold() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN PERFORM pg_sleep(1.9); RETURN NEW; END $$;
       CREATE TRIGGER fixture_hold BEFORE INSERT ON password_reset_token FOR EACH ROW EXECUTE FUNCTION public.fixture_hold()`);
    const call = rpc
      .call('ForgotPassword', { email: ctx.config.admin.email })
      .then((result) => ({ result, duringDrain: auth.stream.count('lifecycle') >= 2 }))
      .catch(() => undefined);
    try {
      const deadline = performance.now() + 4000;
      for (;;) {
        const { rowCount } = await db.query(
          "SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event='PgSleep'",
        );
        if (rowCount) break;
        assert(performance.now() < deadline, 'RPC transaction barrier');
        await delay(20, undefined, { signal: ctx.signal });
      }
      await auth.signal();
      const result = await call;
      assert(result?.duringDrain && result.result?.userId, 'Expected admitted RPC response during drain');
      rpc.close();
      await auth.finish();
    } finally {
      await db.query('DROP TRIGGER fixture_hold ON password_reset_token; DROP FUNCTION public.fixture_hold()');
    }
  });
}

/** @template T
 * @param {Context} ctx @param {Context} source @param {Release} release @param {Accounts} db
 * @param {object} payload @param {string[]} markers
 * @param {(api:Process, client:ReturnType<typeof authCalls>)=>Promise<T>} proveAccess */
async function pair(ctx, source, release, db, payload, markers, proveAccess) {
  assert(ctx.pgTLS);
  const file = (/** @type {string} */ name) => join(source.tempDir, name);
  const captcha = { ...source.config.captcha, generationEnabled: false, issuanceEnabled: true };
  const ca = ctx.pgTLS.caFile;
  const auth = await attachedService(
    ctx,
    release.auth,
    'auth-service',
    { ...release.server, captcha, database: db.auth, delivery: { payload } },
    [ca, file('client-ca.crt'), file('auth.crt'), file('auth.key')],
    markers,
  );
  const rpc = authCalls(source.tempDir, auth.port, source.config.grpc.authService.sharedSecret);
  try {
    await rpc.ready();
    const launch = async (/** @type {boolean} */ workersEnabled) =>
      attachedService(
        ctx,
        release.backend,
        'backend',
        { ...release.api, captcha, database: db.backend, delivery: { payload, workersEnabled } },
        [ca, release.svc.caFile, file('server-ca.crt'), file('caller.crt'), file('caller.key')],
        markers,
        !workersEnabled,
      );
    const before = await sink(source);
    const pre = await launch(false);
    assert(pre.stream.count('worker', 'CONSUMER_DISABLED') > 0);
    assert.equal((await request(pre.base + '/health/ready')).status, 200);
    await delay(5000, undefined, { signal: ctx.signal });
    assert.equal((await request(pre.base + '/health/ready')).status, 200);
    const prepared = await proveAccess(pre, rpc);
    await pre.signal();
    await pre.finish();
    assert.equal(await sink(source), before);
    const app = await launch(true);
    await httpReady(app.base + '/health/ready', AbortSignal.timeout(3000));
    await delay(5000, undefined, { signal: ctx.signal });
    await httpReady(app.base + '/health/ready', AbortSignal.timeout(3000));
    return { auth, app, rpc, prepared };
  } catch (error) {
    rpc.close();
    throw error;
  }
}

/** @param {Context} target */
async function assertEmpty(target) {
  await owned(target, async (db) => {
    const tables = await db.query("SELECT FROM pg_catalog.pg_tables WHERE schemaname IN ('public', 'drizzle')");
    assert.equal(tables.rowCount, 0);
  });
}

/** @param {Context} ctx @param {Release} release */
async function productionDrill(ctx, release) {
  const { backend, svc, db } = release;
  const { email, password } = ctx.config.admin;
  const current = 'Aa1!' + randomBytes(26).toString('hex');
  const { storageNamespace: namespace, hashPepper, pepperId } = ctx.config.captcha;
  const s3 = svc.config(true).s3;
  const seed = await seedInspectionStock(ctx, { s3, namespace, hashPepper, pepperId });
  initialCounts.set(ctx, await sink(ctx));
  const suppliedId = randomUUID();
  const markers = [
    suppliedId,
    ctx.config.grpc.authService.sharedSecret,
    email,
    password,
    current,
    seed.answer,
    hashPepper,
    ctx.config.delivery.payload.keys.fixture,
    s3.secretKey,
    ctx.config.jwt.access.token,
    db.auth.password,
    db.backend.password,
  ];
  const operationId = randomUUID();
  /** @type {Buffer[]} */
  const archives = [];
  /** @type {ReturnType<typeof authCalls> | undefined} */
  let sourceRpc;
  try {
    const { app, auth, rpc, prepared } = await pair(
      ctx,
      ctx,
      release,
      db,
      ctx.config.delivery.payload,
      markers,
      async (app, rpc) => {
        const invalid = await request(
          app.base + '/auth/login?probe=' + suppliedId,
          { email: suppliedId, password: suppliedId },
          { 'x-request-id': suppliedId },
        );
        assert(
          invalid.status === 400 && invalid.id && invalid.id !== suppliedId && invalid.error?.request_id === invalid.id,
        );
        const bad = await fetch(app.base + '/%zz?probe=' + suppliedId, { signal: AbortSignal.timeout(3000) });
        await bad.body?.cancel();
        assert.equal(bad.status, 400);
        const proof = await challenge(app, email, seed.answer);
        const original = await rpc.call('Login', { email, password });
        const canaries = await securityCanaries(ctx, rpc);
        const directId = await direct(ctx, ctx.config, operationId);
        const old = await transfer(ctx, 'dump');
        archives.push(old);
        return { proof, original, canaries, old, directId };
      },
    );
    sourceRpc = rpc;
    const { proof, original, canaries, old, directId } = prepared;
    await canaries.revoke();
    await rpc.call('Login', { email, password, captchaProof: proof });
    await assert.rejects(rpc.call('Login', { email, password, captchaProof: proof }), { code: 'RPC_LOGIN_DENIED' });
    await rpc.call('ChangePassword', {
      userId: original.userId,
      accessToken: original.accessToken,
      currentPassword: password,
      newPassword: current,
    });
    const loggedOut = await rpc.call('Login', { email, password: current });
    const rotated = await rpc.call('RefreshTokens', { refreshToken: loggedOut.refreshToken });
    await rpc.call('Logout', { refreshToken: rotated.refreshToken });
    await accepted(ctx, ctx, 1, app);
    await drainHttp(app, ctx);
    const priorBroker = svc.config(true);
    const lost = await freezeDelivery(ctx, db, priorBroker);
    await drainRpc(ctx, auth, rpc);
    await permissionChanges(ctx);
    const token = await openRecovery(ctx, ctx.config);
    const stock = await refreshInspectionStock(ctx, { s3, stock: seed });
    const expected = await reference(ctx);
    assert(
      expected.effects.some((e) => e.requestId && e.outcome) &&
        expected.effects.some((e) => e.publication === 'ready' && e.keyId),
    );
    const replaced = structuredClone(expected);
    replaced.effects[0].id = randomUUID();
    assert(!matches(replaced, expected).admit, 'Counts alone cannot authorize recovery');
    const exact = await transfer(ctx, 'dump');
    archives.push(exact);
    const lease = await ctx.retireSource();
    const replacement = await svc.replaceWriters();
    console.log('Production drain PASS: PID 1, admitted RPC, partial HTTP, protected SMTP, complete process streams.');
    await withReplacement(lease, async (target) => {
      const middle = Math.floor(exact.length / 2);
      exact[middle] ^= 1;
      try {
        await assert.rejects(transfer(target, 'restore', exact), /DISPOSABLE_ARCHIVE_MISMATCH/);
      } finally {
        exact[middle] ^= 1;
      }
      await assertEmpty(target);
    });
    await withReplacement(lease, async (target) => {
      // Only this disposable target has the trigger. A sequence survives transaction rollback
      // and proves that two tables had already been created when the restore failed.
      await owned(target, async (db) => {
        await db.query(`CREATE SEQUENCE public.restore_progress;
          CREATE FUNCTION public.interrupt_restore() RETURNS event_trigger LANGUAGE plpgsql AS $fixture$
          BEGIN
            IF nextval('public.restore_progress') = 2 THEN RAISE EXCEPTION 'fixture interrupt'; END IF;
          END; $fixture$;
          CREATE EVENT TRIGGER interrupt_fixture ON ddl_command_end
          WHEN TAG IN ('CREATE TABLE') EXECUTE FUNCTION public.interrupt_restore()`);
      });
      await assert.rejects(transfer(target, 'restore', exact), /DISPOSABLE_RESTORE_FAILED/);
      await owned(target, async (db) => {
        assert.equal(
          (await db.query('SELECT last_value::int AS applied FROM public.restore_progress')).rows[0].applied,
          2,
        );
      });
      await assertEmpty(target);
      console.log('Restore rollback PASS after two DDL statements');
    });
    for (const mismatch of [{ proofPath: ctx.proofPath }, { nonce: ctx.nonce }, { containers: ctx.containers }]) {
      await withReplacement(lease, async (target) => {
        await assert.rejects(transfer({ ...target, ...mismatch }, 'restore', old));
        await assertEmpty(target);
      });
    }
    await withReplacement(lease, async (target) => {
      await transfer(target, 'restore', old);
      const stale = await reference(target);
      assert(stale.effects.some((row) => row.id === directId && row.state === 'queued'));
      assert(expected.effects.some((row) => row.id === directId && row.state === 'smtp_accepted'));
      assert(!stale.effects.some((row) => row.id === lost.lost || row.requestId === lost.decision.requestId));
      const observed = matches(stale, expected);
      assert(!observed.access && !observed.delivery && !observed.admit);
      assert.equal(await lost.state(priorBroker), 'waiting');
      assert.equal(await lost.state(replacement(true)), 'unknown');
      assert(!target.containers['live-backend'] && !target.containers['live-auth-service']);
      assert.equal(await sink(ctx), parentSink(ctx) + 1);
    });
    console.log('Recovery refusal PASS: broken archive, identity mismatch, stale access and missing external effects.');
    await withReplacement(lease, async (target) => {
      const activeKeyId = 'replacement';
      const payload = {
        activeKeyId,
        keys: { ...ctx.config.delivery.payload.keys, [activeKeyId]: randomBytes(32).toString('base64') },
      };
      require('./secure-inspection.cjs').assertFreshMaterial(ctx.config.delivery.payload, payload);
      const nextConfig = { delivery: { payload } };
      const inspection = { ...target, containers: { ...target.containers, objects: ctx.containers.objects } };
      const inputs = {
        s3: replacement(true).s3,
        namespace,
        pepperId,
        challengeTtlSeconds: 180,
        activeKeyId,
        historicalKeyIds: ['fixture'],
        stock,
        sourceRunId: ctx.runId,
        sourceNonce: ctx.nonce,
        verifyRestore: true,
      };
      const accounts = await owned(target, (client) =>
        release.provision(target, backend, client, {
          archive: exact,
          operator: db.operator.username,
          authorize: async () => {
            assert(matches(await reference(target), expected).admit, 'Independent reference mismatch');
            assert((await openRecovery(target, nextConfig)) === token, 'Recovery envelope proof');
            await runSecureInspection(inspection, backend, { ...inputs, beforeMaintenance: true, negative: false });
          },
        }),
      );
      await runSecureInspection(inspection, backend, { ...inputs, serviceDatabase: accounts.backend });
      assert(accounts.operator.password !== db.operator.password);
      await require('./recovery-reference.cjs').verifyDecision(target, accounts, nextConfig, lost.decision);
      assert(matches(await reference(target), expected).admit);
      assert.equal(await lost.state(priorBroker), 'waiting');
      assert.equal(await lost.state(replacement(true)), 'unknown');
      await ctx.docker(['stop', '--time', '10', ctx.containers.broker.id]);
      assert.equal(await sink(ctx), parentSink(ctx) + 1);
      assert((await direct(target, nextConfig, operationId)) === directId, 'Direct intent lost idempotency');
      const resumed = await pair(
        target,
        ctx,
        { ...release, api: { ...release.api, ...replacement(false) } },
        accounts,
        payload,
        [...markers, payload.keys.replacement, token, proof, original.accessToken, loggedOut.refreshToken],
        async (api, client) => {
          for (const access of [
            original.accessToken,
            loggedOut.accessToken,
            ...canaries.sessions.map((row) => row.accessToken),
          ]) {
            const me = await request(api.base + '/auth/me', undefined, { authorization: 'Bearer ' + access });
            assert([401, 403].includes(me.status));
          }
          await assert.rejects(client.call('RefreshTokens', { refreshToken: loggedOut.refreshToken }), {
            code: 'RPC_REFRESHTOKENS_DENIED',
          });
          await assert.rejects(client.call('Login', { email, password }), { code: 'RPC_LOGIN_DENIED' });
          await assert.rejects(client.call('Login', { email, password: current, captchaProof: proof }), {
            code: 'RPC_LOGIN_DENIED',
          });
          console.log('Restored credential refusal PASS');
          const freshProof = await challenge(api, email, seed.answer);
          const fresh = await client.call('Login', { email, password: current, captchaProof: freshProof });
          assert.equal(
            (await request(api.base + '/auth/me', undefined, { authorization: 'Bearer ' + fresh.accessToken })).status,
            200,
          );
          console.log('Restored access PASS before delivery');
        },
      );
      try {
        const { rpc: client, app: api } = resumed;
        await accepted(target, ctx, 3, api);
        const replay = await reference(target);
        assert(
          replay.effects.some(
            (row) => row.id === lost.lost && row.generation > lost.generation && row.state === 'smtp_accepted',
          ),
        );
        assert(replay.effects.some((row) => row.requestId && row.state === 'outcome_unknown'));
        const reset = { token, newPassword: 'Aa1!' + randomBytes(26).toString('hex') };
        await client.call('ResetPassword', reset);
        await assert.rejects(client.call('ResetPassword', reset), { code: 'RPC_RESETPASSWORD_DENIED' });
        await client.call('Login', { email, password: reset.newPassword });
        assert.equal(await sink(ctx), parentSink(ctx) + 3);
        await api.signal();
        await api.finish();
        client.close();
        await resumed.auth.signal();
        await resumed.auth.finish();
      } finally {
        resumed.rpc.close();
      }
    });
    console.log(
      'Current recovery PASS: fresh owned clusters, exact storage versions, new key, scoped roles, replay refusal and verified delivery.',
    );
  } finally {
    sourceRpc?.close();
    for (const archive of archives) archive.fill(0);
  }
}
module.exports = { productionDrill };
