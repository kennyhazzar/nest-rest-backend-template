import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException } from '@nestjs/common';
import { and, count, desc, eq } from 'drizzle-orm';
import { Client } from 'pg';
import { sign, verify } from 'jsonwebtoken';
import Redis from 'ioredis';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Static import of an export-equals callable under the CommonJS emitter.
import supertest = require('supertest');

import { AuthMode } from '@libs/auth/auth-mode.enum';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';
import { digestAuthToken, isAuthTokenClaims } from '@libs/auth/auth-token';
import { PasswordService } from '@libs/auth/password.service';
import { RoleType } from '@libs/contracts/users/role-type.enum';
import * as schema from '../../apps/backend/src/common/drizzle/schema';
import { AuthGatewayPort } from '../../apps/backend/src/modules/users/domain/services/auth-gateway.port';
import { RetentionService } from '../../apps/backend/src/modules/retention/retention.service';
import { UserRepository } from '../../apps/backend/src/modules/users/domain/repositories/user.repository';
import {
  CaptchaHashingPort,
  CaptchaAssetStoragePort,
  CaptchaPoolPort,
} from '../../apps/backend/src/modules/captcha/application/ports/captcha.ports';
import { CaptchaAnswerNormalizer } from '../../apps/backend/src/modules/captcha/domain/services/captcha-answer-normalizer.service';
import {
  CaptchaChallengeContext,
  CaptchaDifficulty,
} from '../../apps/backend/src/modules/captcha/domain/captcha.types';
import { getTestApp, TestApp } from '../setup/app';
import { closeTestDb, getTestDb } from '../setup/database';
import { waitFor } from '../infrastructure/readiness.cjs';
import { assertOwnedDatabase, parseTestDsn } from '../infrastructure/ownership.cjs';
import { AuthCookieJar } from './utils/auth-cookie-jar';

interface Browser {
  jar: AuthCookieJar;
  ip: string;
  browser: boolean;
}
interface Account {
  id: string;
  email: string;
  password: string;
  roleId: string;
}
interface TokenPair {
  accessToken: string;
  refreshToken: string;
  csrfToken?: string;
}

describe('M2 real HTTP pipeline, compiled auth RPC and authoritative stores', () => {
  let testApp: TestApp;
  let config: ConfigService;
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let origin: string;
  let clientNumber = 1;
  const updatedConfig = new Map<string, unknown>();

  const auth = () => resolveAuthConfiguration((key) => config.get<unknown>(key));
  const client = (browser = true): Browser => ({
    jar: new AuthCookieJar(),
    ip: `127.0.${Math.floor(clientNumber / 250)}.${(clientNumber++ % 250) + 2}`,
    browser,
  });
  const url = (route: string) => `${origin}${route}`;

  function setConfig(key: string, value: unknown): void {
    if (!updatedConfig.has(key)) updatedConfig.set(key, config.get<unknown>(key));
    const previous = process.env[key];
    config.set(key, value);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }

  async function send(
    client: Browser,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    route: string,
    payload?: Record<string, unknown>,
    headers: Record<string, string> = {},
    includeProof = true,
  ) {
    const cookie = client.jar.header(url(route));
    const csrf = client.jar.value(auth().cookies.csrf.name, url(route));
    const response = await testApp.app.inject({
      method,
      url: route,
      payload,
      remoteAddress: client.ip,
      headers: {
        ...(client.browser ? { origin } : {}),
        ...(cookie ? { cookie } : {}),
        ...(includeProof && csrf ? { 'x-csrf-token': csrf } : {}),
        ...headers,
      },
    });
    client.jar.receive(response.headers['set-cookie'], url(route));
    return response;
  }

  async function account(role: RoleType = RoleType.USER, exactEmail?: string): Promise<Account> {
    const [row] = await db.select().from(schema.userRole).where(eq(schema.userRole.type, role)).limit(1);
    if (!row) throw new Error('OWNED_ROLE_FIXTURE_REQUIRED');
    const password = `${randomBytes(20).toString('base64url')}!A9`;
    const email = exactEmail ?? `${randomUUID()}@example.test`;
    const [inserted] = await db
      .insert(schema.user)
      .values({
        email,
        password: await testApp.app.get(PasswordService).hashPassword(password),
        name: 'Synthetic',
        surname: 'Account',
        roleId: row.id,
        verified: true,
        blocked: false,
        language: 'en',
      })
      .returning({ id: schema.user.id });
    return { id: inserted.id, email, password, roleId: row.id };
  }

  async function bootstrap(browser: Browser): Promise<string> {
    const response = await send(browser, 'GET', '/api/v1/auth/csrf');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    return response.json<{ data: { csrfToken: string } }>().data.csrfToken;
  }

  async function login(
    user: Account,
    browser = client(false),
    extra: Record<string, unknown> = {},
    route = '/api/v1/auth/login',
  ) {
    if (browser.browser && auth().mode !== AuthMode.RESPONSE_ONLY) await bootstrap(browser);
    const response = await send(
      browser,
      'POST',
      route,
      { email: user.email, password: user.password, ...extra },
      browser.browser ? {} : { 'x-auth-transport': 'bearer' },
    );
    expect(response.statusCode).toBe(201);
    const result = response.json<{ data: TokenPair }>().data;
    return { browser, response, tokens: result };
  }

  async function me(accessToken: string): Promise<number> {
    return (await send(client(false), 'GET', '/api/v1/auth/me', undefined, { authorization: `Bearer ${accessToken}` }))
      .statusCode;
  }

  async function receivedRecoveryToken(recipient: string): Promise<string> {
    const base = process.env.TEST_MAILPIT_HTTP_URL;
    if (!base || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error('OWNED_MAILPIT_REQUIRED');
    let token: string | undefined;
    await waitFor(
      async (signal) => {
        const list = await fetch(base + '/api/v1/messages', { signal });
        if (!list.ok) throw new Error('MAILPIT_LIST_UNAVAILABLE');
        const body = (await list.json()) as { messages: Array<{ ID: string; To: Array<{ Address: string }> }> };
        for (const row of body.messages.filter((item) => item.To.some((to) => to.Address === recipient))) {
          const response = await fetch(base + '/api/v1/message/' + encodeURIComponent(row.ID), { signal });
          if (!response.ok) throw new Error('MAILPIT_MESSAGE_UNAVAILABLE');
          const message = (await response.json()) as { HTML: string; Text: string };
          token = (message.HTML + ' ' + message.Text).match(/\/reset-password\?token=([a-f0-9]{64})\b/i)?.[1];
          if (token) return;
        }
        throw new Error('RECOVERY_SUBMISSION_PENDING');
      },
      'owned recovery mail',
      45_000,
    );
    if (!token) throw new Error('OWNED_RECOVERY_TOKEN_REQUIRED');
    return token;
  }

  async function challenge(subject: string, context = CaptchaChallengeContext.LOGIN) {
    const code = `owned-${randomUUID()}`;
    const answer = randomBytes(8).toString('hex');
    const normalized = testApp.app.get(CaptchaAnswerNormalizer).normalize(answer);
    const answerHash = testApp.app.get(CaptchaHashingPort).hashAnswer(normalized);
    const [template] = await db
      .insert(schema.captchaTemplate)
      .values({ code, name: code, generator: 'svg_text', status: 'active' })
      .returning();
    const [configuration] = await db
      .insert(schema.captchaConfig)
      .values({
        templateId: template.id,
        version: 1,
        state: 'active',
        pepperId: testApp.app.get(ConfigService).getOrThrow<string>('captcha.pepperId'),
        configJson: {},
      })
      .returning();
    const id = randomUUID();
    const storage = testApp.app.get(CaptchaAssetStoragePort);
    const key = storage.objectKey(id);
    const image = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><text>${answer}</text></svg>`);
    const checksum = createHash('sha256').update(image).digest('hex');
    await db.insert(schema.captchaAsset).values({
      id,
      templateId: template.id,
      configId: configuration.id,
      storageKey: key,
      answerHash,
      answerNormalizedHash: answerHash,
      expiresAt: new Date(Date.now() + 300_000),
      identityVersion: 'v2',
      state: 'staging',
      contentSHA256: checksum,
    });
    const object = await storage.putObject({ key, body: image, contentType: 'image/svg+xml' });
    expect(await storage.inspect(key, checksum, object.version)).toEqual(object);
    const [asset] = await db
      .update(schema.captchaAsset)
      .set({ state: 'available', objectVersionId: object.version })
      .where(eq(schema.captchaAsset.id, id))
      .returning();
    await testApp.app.get(CaptchaPoolPort).pushAsset({
      templateId: template.id,
      configId: configuration.id,
      difficulty: CaptchaDifficulty.MEDIUM,
      assetId: asset.id,
    });
    const created = await send(client(false), 'POST', '/api/v1/captcha/challenges', {
      context,
      subject,
      templateCode: code,
    });
    expect(created.statusCode).toBe(201);
    return { id: created.json<{ data: { challengeId: string } }>().data.challengeId, answer, assetId: asset.id };
  }

  async function solve(value: Awaited<ReturnType<typeof challenge>>): Promise<string> {
    const result = await send(client(false), 'POST', `/api/v1/captcha/challenges/${value.id}/verify`, {
      answer: value.answer,
    });
    expect(result.statusCode).toBe(201);
    const proof = result.json<{ data: { proof?: string; success: boolean } }>().data;
    expect(proof.success && typeof proof.proof === 'string').toBe(true);
    return proof.proof!;
  }

  async function captchaBarrier<T>(challengeId: string, operations: Array<() => Promise<T>>): Promise<T[]> {
    const dsn = parseTestDsn();
    const lock = new Client({ ...dsn, connectionTimeoutMillis: 5000, query_timeout: 15_000 });
    const monitor = new Client({ ...dsn, connectionTimeoutMillis: 5000, query_timeout: 1000 });
    let pending: Array<Promise<T>> = [];
    let transaction = false;
    try {
      await Promise.all([lock.connect(), monitor.connect()]);
      await Promise.all([
        assertOwnedDatabase(lock, dsn, process.env.TEST_PROOF_FILE),
        assertOwnedDatabase(monitor, dsn, process.env.TEST_PROOF_FILE),
      ]);
      await lock.query('BEGIN');
      transaction = true;
      await lock.query('SELECT id FROM captcha_challenge WHERE id=$1 FOR UPDATE', [challengeId]);
      pending = operations.map((operation) => operation());
      await waitFor(
        async (signal) => {
          signal.throwIfAborted();
          const result = await monitor.query<{ waiting: number }>(
            "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%captcha_challenge%' AND pid<>pg_backend_pid()",
          );
          signal.throwIfAborted();
          if (result.rows[0].waiting < operations.length) throw new Error('OWNED_CAPTCHA_REQUESTS_NOT_AT_BARRIER');
        },
        'owned CAPTCHA row-lock barrier',
        10_000,
      );
      await lock.query('COMMIT');
      transaction = false;
      return await Promise.all(pending);
    } finally {
      if (transaction) await lock.query('ROLLBACK');
      await Promise.allSettled(pending);
      await Promise.all([lock.end(), monitor.end()]);
    }
  }

  beforeAll(async () => {
    testApp = await getTestApp();
    config = testApp.app.get(ConfigService);
    db = await getTestDb();
    origin = config.getOrThrow<string>('host.origin');
  });
  afterEach(() => {
    for (const [key, value] of updatedConfig) {
      const previous = process.env[key];
      config.set(key, value);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    updatedConfig.clear();
  });
  afterAll(async () => {
    await testApp?.close();
    await closeTestDb();
  });

  it('keeps owner and ADMIN/MANAGER checks for private user reads while clients use /auth/me', async () => {
    const owner = await account();
    for (const [actor, status] of [
      [owner, 200],
      [await account(), 403],
      [await account(RoleType.ADMIN), 200],
      [await account(RoleType.MANAGER), 200],
    ] as const) {
      const { browser, tokens } = await login(actor);
      const headers = { authorization: 'Bearer ' + tokens.accessToken };
      const self = await send(browser, 'GET', '/api/v1/auth/me', undefined, headers);
      expect(self.statusCode).toBe(200);
      expect(self.json<{ data: { id: string } }>().data.id).toBe(actor.id);
      const target = await send(browser, 'GET', '/api/v1/users/' + owner.id, undefined, headers);
      expect(target.statusCode).toBe(status);
      if (status === 200) expect(target.json<{ data: { id: string } }>().data.id).toBe(owner.id);
    }
  });

  it('COOKIES_ONLY browser login/refresh/logout uses one root cookie tuple and bounded integer JWT lifetimes', async () => {
    setConfig('auth.mode', AuthMode.COOKIES_ONLY);
    setConfig('auth.cookies.refreshToken.maxAgeSeconds', 60);
    setConfig('auth.cookies.csrf.maxAgeSeconds', 300);
    const user = await account();
    const browser = client();
    const { response, tokens } = await login(user, browser);
    expect(tokens.accessToken === undefined && tokens.refreshToken === undefined).toBe(true);
    const access = browser.jar.value(auth().cookies.accessToken.name, url('/api/v1/auth/me'))!;
    const refresh = browser.jar.value(auth().cookies.refreshToken.name, url('/api/v1/auth/refresh'))!;
    const claims = verify(access, auth().access.secret, { algorithms: [auth().access.jwtAlgorithm] });
    if (!isAuthTokenClaims(claims, 'access')) throw new Error('OWNED_ACCESS_CLAIMS_REQUIRED');
    const lines = response.headers['set-cookie'] as string[];
    const accessLine = lines.find((line) => line.startsWith(`${auth().cookies.accessToken.name}=`))!;
    const age = Number(/Max-Age=(\d+)/i.exec(accessLine)?.[1]);
    const refreshLine = lines.find((line) => line.startsWith(`${auth().cookies.refreshToken.name}=`))!;
    const csrfLine = lines.find((line) => line.startsWith(`${auth().cookies.csrf.name}=`))!;
    const refreshAge = Number(/Max-Age=(\d+)/i.exec(refreshLine)?.[1]);
    const csrfAge = Number(/Max-Age=(\d+)/i.exec(csrfLine)?.[1]);
    expect(refreshAge <= 60 && csrfAge > 0 && csrfAge <= refreshAge).toBe(true);
    const expiry = Date.parse(/Expires=([^;]+)/i.exec(accessLine)?.[1] ?? '');
    expect(Number.isInteger(age) && age > 0 && age <= 900 && expiry <= claims.exp * 1000).toBe(true);
    expect(/Path=\//i.test(accessLine) && /HttpOnly/i.test(accessLine) && !/Domain=/i.test(accessLine)).toBe(true);
    expect((await send(browser, 'GET', '/api/v1/auth/me')).statusCode).toBe(200);
    const rotated = await send(browser, 'POST', '/api/v1/auth/refresh', {});
    expect(rotated.statusCode).toBe(201);
    expect(rotated.json<{ data: TokenPair }>().data.refreshToken === undefined).toBe(true);
    expect(browser.jar.value(auth().cookies.refreshToken.name, url('/api/v1/auth/refresh')) !== refresh).toBe(true);
    browser.jar.receive(`accessToken=legacy; Path=/api/v1/auth`, url('/api/v1/auth/login'));
    expect((await send(browser, 'POST', '/api/v1/auth/logout', {})).statusCode).toBe(201);
    expect(browser.jar.header(url('/api/v1/auth/refresh'))).toBe('');
    expect(browser.jar.header(url('/api/v1/users'))).toBe('');
    // Independent jar time advancement proves Max-Age expiration without sleeps.
    const expiryJar = new AuthCookieJar();
    expiryJar.receive(accessLine, url('/api/v1/auth/login'), 0);
    expect(expiryJar.header(url('/api/v1/users'), age * 1000 + 1)).toBe('');
  });

  it('RESPONSE_ONLY accepts explicit credentials, ignores auth cookies and emits no auth Set-Cookie', async () => {
    setConfig('auth.mode', AuthMode.RESPONSE_ONLY);
    const user = await account();
    const native = client(false);
    native.jar.receive('accessToken=ignored; Path=/', url('/api/v1/auth/login'));
    const { response, tokens } = await login(user, native);
    expect(Boolean(tokens.accessToken && tokens.refreshToken)).toBe(true);
    expect(response.headers['set-cookie'] === undefined).toBe(true);
    expect(await me(tokens.accessToken)).toBe(200);
    expect((await send(native, 'GET', '/api/v1/auth/me')).statusCode).toBe(401);
    const rotated = await send(native, 'POST', '/api/v1/auth/refresh', { refreshToken: tokens.refreshToken });
    expect(rotated.statusCode).toBe(201);
    expect(rotated.headers['set-cookie'] === undefined).toBe(true);
    const next = rotated.json<{ data: TokenPair }>().data;
    const logout = await send(native, 'POST', '/api/v1/auth/logout', { refreshToken: next.refreshToken });
    expect(logout.statusCode).toBe(201);
    expect(logout.headers['set-cookie'] === undefined).toBe(true);
    expect(await me(next.accessToken)).toBe(401);
  });

  it('enforces browser preauth proof on canonical and encoded matched routes', async () => {
    setConfig('auth.mode', AuthMode.HYBRID);
    const user = await account();
    for (const route of ['/api/v1/auth/login', '/api/v1/auth/%6cogin', '/api/v1/%61uth/login']) {
      const browser = client();
      expect(
        (await send(browser, 'POST', route, { email: user.email, password: user.password }, {}, false)).statusCode,
      ).toBe(403);
      browser.jar.receive('csrf-token=forged; Path=/', url(route));
      expect(
        (
          await send(
            browser,
            'POST',
            route,
            { email: user.email, password: user.password },
            { 'x-csrf-token': 'forged' },
          )
        ).statusCode,
      ).toBe(403);
    }
    const valid = await login(user, client(), {}, '/api/v1/auth/%6cogin');
    expect(Boolean(valid.tokens.accessToken && valid.tokens.refreshToken)).toBe(true);
  });

  it('rejects hostile Origin/Referer/same-site sibling and keeps bearer clients functional', async () => {
    const user = await account();
    for (const forbidden of ['null', 'https://evil.example', 'https://sibling.example', `${origin}/path`]) {
      expect(
        (
          await send(
            client(false),
            'POST',
            '/api/v1/auth/login',
            { email: user.email, password: user.password },
            { 'x-auth-transport': 'bearer', origin: forbidden, 'sec-fetch-site': 'same-site' },
          )
        ).statusCode,
      ).toBe(403);
    }
    expect(
      (
        await send(
          client(false),
          'POST',
          '/api/v1/auth/login',
          { email: user.email, password: user.password },
          { 'x-auth-transport': 'bearer', referer: 'https://evil.example/path' },
        )
      ).statusCode,
    ).toBe(403);
    const allowed = await send(
      client(false),
      'POST',
      '/api/v1/auth/login',
      { email: user.email, password: user.password },
      { 'x-auth-transport': 'bearer', referer: `${origin}/client` },
    );
    expect(allowed.statusCode).toBe(201);
    expect(allowed.headers['set-cookie'] === undefined).toBe(true);
  });

  it('rejects hybrid credential conflicts and does not exempt ambient cookies when a header is present', async () => {
    const user = await account();
    const { browser, tokens } = await login(user, client());
    expect(
      (
        await send(
          browser,
          'PATCH',
          '/api/v1/users/me/theme',
          { theme: 'dark' },
          { authorization: 'Bearer conflicting' },
        )
      ).statusCode,
    ).toBe(400);
    expect((await send(browser, 'POST', '/api/v1/auth/refresh', { refreshToken: 'conflicting' })).statusCode).toBe(400);
    expect(
      (
        await send(
          browser,
          'PATCH',
          '/api/v1/users/me/theme',
          { theme: 'dark' },
          { authorization: `Bearer ${tokens.accessToken}` },
          false,
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await send(
          browser,
          'POST',
          '/api/v1/auth/login',
          { email: user.email, password: user.password },
          { 'x-auth-transport': 'bearer' },
        )
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await send(
          browser,
          'PATCH',
          '/api/v1/users/me/theme',
          { theme: 'dark' },
          { authorization: `Bearer ${tokens.accessToken}` },
        )
      ).statusCode,
    ).toBe(200);
  });

  it('rejects cross-session and pre-rotation proof while refresh works with expired access', async () => {
    const user = await account();
    const first = await login(user, client());
    const second = await login(user, client());
    const proofName = auth().cookies.csrf.name;
    const firstProof = first.browser.jar.value(proofName, url('/api/v1/auth/refresh'))!;
    const otherProof = second.browser.jar.value(proofName, url('/api/v1/auth/refresh'))!;
    first.browser.jar.receive(`${proofName}=${otherProof}; Path=/`, url('/api/v1/auth/login'));
    expect((await send(first.browser, 'POST', '/api/v1/auth/refresh', {})).statusCode).toBe(403);
    first.browser.jar.receive(`${proofName}=${firstProof}; Path=/`, url('/api/v1/auth/login'));
    const claims = verify(first.tokens.accessToken, auth().access.secret, { algorithms: [auth().access.jwtAlgorithm] });
    if (!isAuthTokenClaims(claims, 'access')) throw new Error('OWNED_ACCESS_CLAIMS_REQUIRED');
    const expired = sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 1 }, auth().access.secret, {
      algorithm: auth().access.jwtAlgorithm,
    });
    first.browser.jar.receive(
      `${auth().cookies.accessToken.name}=${expired}; Path=/; Max-Age=60`,
      url('/api/v1/auth/login'),
    );
    expect((await send(first.browser, 'GET', '/api/v1/auth/me')).statusCode).toBe(401);
    await bootstrap(first.browser);
    const beforeRotation = first.browser.jar.value(proofName, url('/api/v1/auth/refresh'))!;
    expect((await send(first.browser, 'POST', '/api/v1/auth/refresh', {})).statusCode).toBe(201);
    first.browser.jar.receive(`${proofName}=${beforeRotation}; Path=/`, url('/api/v1/auth/login'));
    expect((await send(first.browser, 'POST', '/api/v1/auth/refresh', {})).statusCode).toBe(403);
  });

  it('clears local cookies for missing/invalid refresh and failed RPC without claiming revocation', async () => {
    const emptyBrowser = client();
    expect((await send(emptyBrowser, 'POST', '/api/v1/auth/logout', {}, {}, false)).statusCode).toBe(403);
    await bootstrap(emptyBrowser);
    const localClear = await send(emptyBrowser, 'POST', '/api/v1/auth/logout', {});
    expect(localClear.statusCode).toBe(201);
    expect(localClear.json<{ data: { success: boolean } }>().data.success).toBe(false);
    expect(emptyBrowser.jar.header(url('/api/v1/auth/refresh'))).toBe('');
    for (const token of [undefined, 'synthetic-invalid-refresh']) {
      const browser = client();
      browser.jar.receive('accessToken=orphan; Path=/', url('/api/v1/auth/login'));
      if (token) browser.jar.receive(`refreshToken=${token}; Path=/`, url('/api/v1/auth/login'));
      await bootstrap(browser);
      const result = await send(browser, 'POST', '/api/v1/auth/logout', {});
      expect(result.statusCode).toBe(201);
      expect(result.json<{ data: { success: boolean } }>().data.success).toBe(false);
      expect(browser.jar.header(url('/api/v1/auth/refresh'))).toBe('');
    }
    const user = await account();
    const { browser } = await login(user, client());
    const gateway = testApp.app.get(AuthGatewayPort);
    const interrupted = jest
      .spyOn(gateway, 'logout')
      .mockRejectedValueOnce(new ServiceUnavailableException('user.auth.dependencyUnavailable'));
    try {
      const result = await send(browser, 'POST', '/api/v1/auth/logout', {});
      expect(result.statusCode).toBe(503);
      expect(browser.jar.header(url('/api/v1/auth/refresh'))).toBe('');
    } finally {
      interrupted.mockRestore();
    }
  });

  it('clears cookies on expired logout-all auth failure only after valid CSRF admission', async () => {
    const user = await account();
    const { browser, tokens } = await login(user, client());
    const claims = verify(tokens.accessToken, auth().access.secret, { algorithms: [auth().access.jwtAlgorithm] });
    if (!isAuthTokenClaims(claims, 'access')) throw new Error('OWNED_ACCESS_CLAIMS_REQUIRED');
    const expired = sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 1 }, auth().access.secret, {
      algorithm: auth().access.jwtAlgorithm,
    });
    browser.jar.receive(`accessToken=${expired}; Path=/; Max-Age=60`, url('/api/v1/auth/login'));
    expect((await send(browser, 'POST', '/api/v1/auth/logout-all', {}, {}, false)).statusCode).toBe(403);
    expect(Boolean(browser.jar.value('refreshToken', url('/api/v1/auth/refresh')))).toBe(true);
    expect((await send(browser, 'POST', '/api/v1/auth/logout-all', {})).statusCode).toBe(401);
    expect(browser.jar.header(url('/api/v1/auth/refresh'))).toBe('');
  });

  it('revokes one session at logout and every remaining session at logout-all', async () => {
    const user = await account();
    const one = await login(user);
    const two = await login(user);
    const three = await login(user);
    const oneLogout = await send(one.browser, 'POST', '/api/v1/auth/logout', { refreshToken: one.tokens.refreshToken });
    expect(oneLogout.statusCode).toBe(201);
    expect(oneLogout.headers['set-cookie'] === undefined).toBe(true);
    expect(await me(one.tokens.accessToken)).toBe(401);
    expect(await me(two.tokens.accessToken)).toBe(200);
    expect(
      (
        await send(
          two.browser,
          'POST',
          '/api/v1/auth/logout-all',
          {},
          { authorization: `Bearer ${two.tokens.accessToken}` },
        )
      ).statusCode,
    ).toBe(201);
    expect(await me(two.tokens.accessToken)).toBe(401);
    expect(await me(three.tokens.accessToken)).toBe(401);
  });

  it('retains a signed near-expiry predecessor across concurrent cleanup and detects family replay', async () => {
    const user = await account();
    const first = await login(user);
    const sibling = await login(user);
    const signed = verify(first.tokens.refreshToken, auth().refresh.secret, {
      algorithms: [auth().refresh.jwtAlgorithm],
    });
    if (!isAuthTokenClaims(signed, 'refresh')) throw new Error('OWNED_REFRESH_CLAIMS_REQUIRED');
    await db
      .update(schema.authSession)
      .set({ expiresAt: new Date(Date.now() + 90_000) })
      .where(eq(schema.authSession.id, signed.sid));
    const rotate = (token: string) => send(first.browser, 'POST', '/api/v1/auth/refresh', { refreshToken: token });
    const near = await rotate(first.tokens.refreshToken);
    expect(near.statusCode).toBe(201);
    const predecessor = near.json<{ data: TokenPair }>().data.refreshToken;
    const claims = verify(predecessor, auth().refresh.secret, { algorithms: [auth().refresh.jwtAlgorithm] });
    if (!isAuthTokenClaims(claims, 'refresh')) throw new Error('OWNED_REFRESH_CLAIMS_REQUIRED');
    const remaining = claims.exp - Math.floor(Date.now() / 1000);
    expect(remaining > 0 && remaining <= 90).toBe(true);
    const successor = await rotate(predecessor);
    expect(successor.statusCode).toBe(201);
    const replicas = [new RetentionService(db, config), new RetentionService(db, config)];
    try {
      const [replay] = await Promise.all([rotate(predecessor), ...replicas.map((replica) => replica.sweep())]);
      // The public M2 contract reports a known, revoked refresh token as forbidden.
      expect(replay.statusCode).toBe(403);
      const [history] = await db
        .select({ consumedAt: schema.refresh.consumedAt })
        .from(schema.refresh)
        .where(eq(schema.refresh.tokenDigest, digestAuthToken(predecessor)));
      expect(history?.consumedAt instanceof Date).toBe(true);
      expect(await me(successor.json<{ data: TokenPair }>().data.accessToken)).toBe(401);
      expect(await me(sibling.tokens.accessToken)).toBe(200);
    } finally {
      await Promise.all(replicas.map((replica) => replica.onModuleDestroy()));
    }
  });

  it('uses current PG role/block/email epochs even when Redis holds a stale positive version', async () => {
    const administrator = await account(RoleType.ADMIN);
    const target = await account(RoleType.ADMIN);
    const admin = await login(administrator);
    const old = await login(target);
    const [role] = await db.select().from(schema.userRole).where(eq(schema.userRole.type, RoleType.USER)).limit(1);
    const redis = new Redis({
      host: config.getOrThrow('redis.host'),
      port: Number(config.getOrThrow('redis.port')),
      password: config.get<string>('redis.password') || undefined,
      maxRetriesPerRequest: 1,
    });
    try {
      await redis.set(`auth:user:${target.id}:tokenVersion`, '1');
      expect(
        (
          await send(
            admin.browser,
            'PATCH',
            `/api/v1/users/${target.id}`,
            { roleId: role.id },
            { authorization: `Bearer ${admin.tokens.accessToken}` },
          )
        ).statusCode,
      ).toBe(200);
      expect(await me(old.tokens.accessToken)).toBe(401);
      const downgraded = await login(target);
      expect(
        (
          await send(downgraded.browser, 'GET', '/api/v1/users', undefined, {
            authorization: `Bearer ${downgraded.tokens.accessToken}`,
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await send(
            admin.browser,
            'PATCH',
            `/api/v1/users/${target.id}`,
            { email: `${randomUUID()}@example.test` },
            { authorization: `Bearer ${admin.tokens.accessToken}` },
          )
        ).statusCode,
      ).toBe(200);
      expect(await me(downgraded.tokens.accessToken)).toBe(401);
      const [current] = await db.select().from(schema.user).where(eq(schema.user.id, target.id));
      const newIdentity = await login({ ...target, email: current.email });
      expect(
        (
          await send(
            admin.browser,
            'PATCH',
            `/api/v1/users/${target.id}`,
            { blocked: true },
            { authorization: `Bearer ${admin.tokens.accessToken}` },
          )
        ).statusCode,
      ).toBe(200);
      expect(await me(newIdentity.tokens.accessToken)).toBe(401);
    } finally {
      await redis.quit();
    }
  });

  it('sees current permission rows after revocation instead of a process ability cache', async () => {
    const administrator = await account(RoleType.ADMIN);
    const logged = await login(administrator);
    const [permission] = await db
      .select()
      .from(schema.rolePermission)
      .where(
        and(
          eq(schema.rolePermission.roleType, RoleType.ADMIN),
          eq(schema.rolePermission.action, 'read'),
          eq(schema.rolePermission.subject, 'UserAdmin'),
        ),
      )
      .limit(1);
    if (!permission) throw new Error('OWNED_PERMISSION_FIXTURE_REQUIRED');
    expect(
      (
        await send(logged.browser, 'GET', '/api/v1/users', undefined, {
          authorization: `Bearer ${logged.tokens.accessToken}`,
        })
      ).statusCode,
    ).toBe(200);
    try {
      await db
        .update(schema.rolePermission)
        .set({ isActive: false })
        .where(eq(schema.rolePermission.id, permission.id));
      expect(
        (
          await send(logged.browser, 'GET', '/api/v1/users', undefined, {
            authorization: `Bearer ${logged.tokens.accessToken}`,
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      await db
        .update(schema.rolePermission)
        .set({ isActive: permission.isActive })
        .where(eq(schema.rolePermission.id, permission.id));
    }
  });

  it('changes and resets passwords through RPC, revokes old access and consumes recovery once', async () => {
    const user = await account();
    const one = await login(user);
    const two = await login(user);
    const nextPassword = `${randomBytes(20).toString('base64url')}!B8`;
    expect(
      (
        await send(
          one.browser,
          'POST',
          '/api/v1/auth/change-password',
          { currentPassword: user.password, newPassword: nextPassword },
          { authorization: `Bearer ${one.tokens.accessToken}` },
        )
      ).statusCode,
    ).toBe(201);
    expect(await me(one.tokens.accessToken)).toBe(401);
    expect(await me(two.tokens.accessToken)).toBe(401);
    const changed = await login({ ...user, password: nextPassword });
    expect((await send(client(false), 'POST', '/api/v1/auth/forgot-password', { email: user.email })).statusCode).toBe(
      201,
    );
    const [mail] = await db
      .select()
      .from(schema.mail)
      .where(eq(schema.mail.to, user.email))
      .orderBy(desc(schema.mail.createdAt))
      .limit(1);
    expect(mail?.purpose).toBe('recovery_user');
    expect(Object.hasOwn(mail?.variables ?? {}, 'resetUrl')).toBe(false);
    const token = await receivedRecoveryToken(user.email);
    const finalPassword = `${randomBytes(20).toString('base64url')}!C7`;
    expect(
      (await send(client(false), 'POST', '/api/v1/auth/reset-password', { token, newPassword: finalPassword }))
        .statusCode,
    ).toBe(201);
    expect(await me(changed.tokens.accessToken)).toBe(401);
    expect(
      (await send(client(false), 'POST', '/api/v1/auth/reset-password', { token, newPassword: finalPassword }))
        .statusCode,
    ).toBe(400);
    expect((await login({ ...user, password: finalPassword })).response.statusCode).toBe(201);
    const [recovery] = await db
      .select()
      .from(schema.passwordResetToken)
      .where(eq(schema.passwordResetToken.tokenDigest, digestAuthToken(token)));
    expect(Boolean(recovery?.isUsed) && recovery.tokenDigest !== token).toBe(true);
  });

  it('enforces bounded atomic CAPTCHA attempts and exactly one terminal proof across independent PG connections', async () => {
    const subject = `${randomUUID()}@example.test`;
    const failed = await challenge(subject);
    const wrong = await captchaBarrier(failed.id, [
      () => send(client(false), 'POST', `/api/v1/captcha/challenges/${failed.id}/verify`, { answer: 'wrong-one' }),
      () => send(client(false), 'POST', `/api/v1/captcha/challenges/${failed.id}/verify`, { answer: 'wrong-two' }),
    ]);
    expect(wrong.map((result) => result.statusCode)).toEqual([201, 201]);
    expect(wrong.every((result) => result.json<{ data: { success: boolean } }>().data.success === false)).toBe(true);
    const [closed] = await db.select().from(schema.captchaChallenge).where(eq(schema.captchaChallenge.id, failed.id));
    const [attempts] = await db
      .select({ value: count() })
      .from(schema.captchaAttempt)
      .where(eq(schema.captchaAttempt.challengeId, failed.id));
    expect(closed.status === 'failed' && closed.attemptsCount === 2 && Number(attempts.value) === 2).toBe(true);
    expect(
      (await send(client(false), 'POST', `/api/v1/captcha/challenges/${failed.id}/verify`, { answer: failed.answer }))
        .statusCode,
    ).toBe(409);
    const success = await challenge(subject);
    const correct = await captchaBarrier(success.id, [
      () => send(client(false), 'POST', `/api/v1/captcha/challenges/${success.id}/verify`, { answer: success.answer }),
      () => send(client(false), 'POST', `/api/v1/captcha/challenges/${success.id}/verify`, { answer: success.answer }),
    ]);
    expect(correct.map((result) => result.statusCode).sort()).toEqual([201, 409]);
    const [proofCount] = await db
      .select({ value: count() })
      .from(schema.captchaProof)
      .where(eq(schema.captchaProof.challengeId, success.id));
    const [successChallenge] = await db
      .select()
      .from(schema.captchaChallenge)
      .where(eq(schema.captchaChallenge.id, success.id));
    expect(
      Number(proofCount.value) === 1 && successChallenge.attemptsCount === 1 && successChallenge.status === 'passed',
    ).toBe(true);
    const raw = correct.find((result) => result.statusCode === 201)!.json<{ data: { proof: string } }>().data.proof;
    const [stored] = await db.select().from(schema.captchaProof).where(eq(schema.captchaProof.challengeId, success.id));
    expect(stored.tokenDigest === digestAuthToken(raw) && stored.tokenDigest !== raw).toBe(true);
  });

  it('requires an exact account/purpose proof at the threshold and consumes proof even for a wrong password', async () => {
    const user = await account(RoleType.USER, `Case-${randomUUID()}@example.test`);
    const native = client(false);
    for (let attempt = 0; attempt < 3; attempt++)
      expect(
        (
          await send(
            native,
            'POST',
            '/api/v1/auth/login',
            { email: user.email, password: 'WrongSyntheticPassword!9' },
            { 'x-auth-transport': 'bearer' },
          )
        ).statusCode,
      ).toBe(401);
    const missing = await send(
      native,
      'POST',
      '/api/v1/auth/login',
      { email: user.email, password: user.password },
      { 'x-auth-transport': 'bearer' },
    );
    expect(missing.statusCode).toBe(401);
    expect(missing.json<{ error: { details: { requiresCaptcha: boolean } } }>().error.details.requiresCaptcha).toBe(
      true,
    );
    const wrongPurpose = await solve(await challenge(user.email, CaptchaChallengeContext.PASSWORD_RESET));
    const wrongIdentity = await solve(await challenge(user.email.toLowerCase()));
    for (const captchaProof of [randomBytes(32).toString('base64url'), wrongPurpose, wrongIdentity]) {
      expect(
        (
          await send(
            client(false),
            'POST',
            '/api/v1/auth/login',
            { email: user.email, password: user.password, captchaProof },
            { 'x-auth-transport': 'bearer' },
          )
        ).statusCode,
      ).toBe(401);
    }
    const expiredChallenge = await challenge(user.email);
    await db
      .update(schema.captchaChallenge)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.captchaChallenge.id, expiredChallenge.id));
    expect(
      (
        await send(client(false), 'POST', `/api/v1/captcha/challenges/${expiredChallenge.id}/verify`, {
          answer: expiredChallenge.answer,
        })
      ).statusCode,
    ).toBe(410);
    const expiredProof = await solve(await challenge(user.email));
    await db
      .update(schema.captchaProof)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.captchaProof.tokenDigest, digestAuthToken(expiredProof)));
    expect(
      (
        await send(
          client(false),
          'POST',
          '/api/v1/auth/login',
          { email: user.email, password: user.password, captchaProof: expiredProof },
          { 'x-auth-transport': 'bearer' },
        )
      ).statusCode,
    ).toBe(401);
    const oneUse = await solve(await challenge(user.email));
    expect(
      (
        await send(
          client(false),
          'POST',
          '/api/v1/auth/login',
          { email: user.email, password: 'WrongSyntheticPassword!9', captchaProof: oneUse },
          { 'x-auth-transport': 'bearer' },
        )
      ).statusCode,
    ).toBe(401);
    const [consumed] = await db
      .select()
      .from(schema.captchaProof)
      .where(eq(schema.captchaProof.tokenDigest, digestAuthToken(oneUse)));
    expect(consumed.consumedAt !== null).toBe(true);
    expect(
      (
        await send(
          client(false),
          'POST',
          '/api/v1/auth/login',
          { email: user.email, password: user.password, captchaProof: oneUse },
          { 'x-auth-transport': 'bearer' },
        )
      ).statusCode,
    ).toBe(401);
    const valid = await solve(await challenge(user.email));
    await testApp.app.get(RetentionService).sweep();
    expect((await login(user, client(false), { captchaProof: valid })).response.statusCode).toBe(201);
    // Supplied proof is still checked after success resets the failed count.
    expect(
      (
        await send(
          client(false),
          'POST',
          '/api/v1/auth/login',
          { email: user.email, password: user.password, captchaProof: valid },
          { 'x-auth-transport': 'bearer' },
        )
      ).statusCode,
    ).toBe(401);
  });

  it('permits one concurrent login decision for one proof and rolls back CAPTCHA proof persistence failure', async () => {
    const user = await account();
    await db
      .update(schema.user)
      .set({ failedLoginAttempts: 3, failedLoginWindowStartedAt: new Date() })
      .where(eq(schema.user.id, user.id));
    const proof = await solve(await challenge(user.email));
    const results = await Promise.all([
      send(
        client(false),
        'POST',
        '/api/v1/auth/login',
        { email: user.email, password: user.password, captchaProof: proof },
        { 'x-auth-transport': 'bearer' },
      ),
      send(
        client(false),
        'POST',
        '/api/v1/auth/login',
        { email: user.email, password: user.password, captchaProof: proof },
        { 'x-auth-transport': 'bearer' },
      ),
    ]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([201, 401]);
    const value = await challenge(user.email);
    const suffix = randomUUID().replace(/-/g, '');
    const functionName = `m2_captcha_fault_${suffix}`;
    const triggerName = `m2_captcha_trigger_${suffix}`;
    // Targeted disposable fixture only. UUID-derived SQL identifiers contain no user input or secrets.
    await db.execute(
      `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."challengeId" = '${value.id}'::uuid THEN RAISE EXCEPTION 'M2_CAPTCHA_PROOF_FAULT'; END IF; RETURN NEW; END $$`,
    );
    await db.execute(
      `CREATE TRIGGER ${triggerName} BEFORE INSERT ON captcha_proof FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
    );
    try {
      expect(
        (await send(client(false), 'POST', `/api/v1/captcha/challenges/${value.id}/verify`, { answer: value.answer }))
          .statusCode,
      ).toBe(500);
      const [current] = await db.select().from(schema.captchaChallenge).where(eq(schema.captchaChallenge.id, value.id));
      const [attempts] = await db
        .select({ value: count() })
        .from(schema.captchaAttempt)
        .where(eq(schema.captchaAttempt.challengeId, value.id));
      const [proofs] = await db
        .select({ value: count() })
        .from(schema.captchaProof)
        .where(eq(schema.captchaProof.challengeId, value.id));
      expect(
        current.status === 'pending' &&
          current.attemptsCount === 0 &&
          Number(attempts.value) === 0 &&
          Number(proofs.value) === 0,
      ).toBe(true);
    } finally {
      await db.execute(`DROP TRIGGER ${triggerName} ON captcha_proof`);
      await db.execute(`DROP FUNCTION ${functionName}()`);
    }
    expect(typeof (await solve(value))).toBe('string');
  });

  it('rejects admin-reset stale recipient snapshots before recovery/mail writes and permits a fresh retry', async () => {
    const administrator = await account(RoleType.ADMIN);
    const target = await account();
    const authenticated = await login(administrator);
    const repository = testApp.app.get(UserRepository);
    const findById = repository.findById.bind(repository);
    let snapshotSeen = false;
    let pauseOnce = true;
    let releaseSnapshot: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    const intercepted = jest.spyOn(repository, 'findById').mockImplementation(async (id, options) => {
      const result = await findById(id, options);
      if (id === target.id && pauseOnce) {
        pauseOnce = false;
        snapshotSeen = true;
        await released;
      }
      return result;
    });
    const pending = send(
      authenticated.browser,
      'POST',
      `/api/v1/users/${target.id}/reset-password`,
      {},
      { authorization: `Bearer ${authenticated.tokens.accessToken}` },
    );
    const newEmail = `${randomUUID()}@example.test`;
    try {
      await waitFor(
        async (signal) => {
          signal.throwIfAborted();
          if (!snapshotSeen) throw new Error('OWNED_ADMIN_RESET_NOT_AT_SNAPSHOT_BARRIER');
        },
        'owned admin-reset snapshot barrier',
        5000,
      );
      await repository.update(target.id, { email: newEmail });
      releaseSnapshot();
      expect((await pending).statusCode).toBe(409);
      const [recovery] = await db
        .select({ value: count() })
        .from(schema.passwordResetToken)
        .where(eq(schema.passwordResetToken.userId, target.id));
      const [oldRecipient] = await db
        .select({ value: count() })
        .from(schema.mail)
        .where(eq(schema.mail.to, target.email));
      expect(Number(recovery.value) === 0 && Number(oldRecipient.value) === 0).toBe(true);
    } finally {
      releaseSnapshot();
      await Promise.allSettled([pending]);
      intercepted.mockRestore();
    }
    const fresh = await send(
      authenticated.browser,
      'POST',
      `/api/v1/users/${target.id}/reset-password`,
      {},
      { authorization: `Bearer ${authenticated.tokens.accessToken}` },
    );
    expect(fresh.statusCode).toBe(201);
    const [recovery] = await db
      .select()
      .from(schema.passwordResetToken)
      .where(eq(schema.passwordResetToken.userId, target.id));
    const [current] = await db.select().from(schema.user).where(eq(schema.user.id, target.id));
    const [newRecipient] = await db.select({ value: count() }).from(schema.mail).where(eq(schema.mail.to, newEmail));
    expect(recovery.tokenVersion === current.tokenVersion && Number(newRecipient.value) === 1).toBe(true);
  });

  it('preserves actual TCP HTTP browser login/refresh/logout using the same RFC jar', async () => {
    const user = await account();
    const jar = new AuthCookieJar();
    const network = async (method: 'get' | 'post', route: string, payload?: Record<string, unknown>) => {
      let request = supertest(testApp.app.getHttpServer())[method](route).set('Origin', origin);
      const cookie = jar.header(url(route));
      if (cookie) request = request.set('Cookie', cookie);
      const proof = jar.value(auth().cookies.csrf.name, url(route));
      if (proof) request = request.set('X-CSRF-Token', proof);
      if (payload) request = request.send(payload);
      const response = await request.timeout({ response: 5000, deadline: 15000 });
      jar.receive(response.headers['set-cookie'], url(route));
      return response;
    };
    expect((await network('get', '/api/v1/auth/csrf')).status).toBe(200);
    expect((await network('post', '/api/v1/auth/login', { email: user.email, password: user.password })).status).toBe(
      201,
    );
    expect((await network('post', '/api/v1/auth/refresh', {})).status).toBe(201);
    expect((await network('post', '/api/v1/auth/logout', {})).status).toBe(201);
    expect(jar.header(url('/api/v1/auth/refresh'))).toBe('');
  });
});
