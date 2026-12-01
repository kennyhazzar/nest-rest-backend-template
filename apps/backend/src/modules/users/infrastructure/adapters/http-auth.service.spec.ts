import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { CookieSerializeOptions } from '@fastify/cookie';
import { sign } from 'jsonwebtoken';
import { AuthMode } from '@libs/auth/auth-mode.enum';
import { RoleType } from '@libs/contracts/users/role-type.enum';
import { createAuthTestConfiguration } from '../../../../../../../test/fixtures/auth.configuration';
import { HttpAuthService } from './http-auth.service';

function request(route = '/api/v1/auth/login', overrides: Record<string, unknown> = {}): FastifyRequest {
  return {
    method: 'POST',
    url: route,
    routeOptions: { url: route },
    headers: {},
    cookies: {},
    ...overrides,
  } as unknown as FastifyRequest;
}

function response() {
  const cookies: Record<string, string> = {};
  const written: Array<{ name: string; value: string; options: CookieSerializeOptions }> = [];
  const cleared: Array<{ name: string; path?: string }> = [];
  const reply = {
    setCookie: jest.fn((name: string, value: string, options: CookieSerializeOptions) => {
      cookies[name] = value;
      written.push({ name, value, options });
    }),
    clearCookie: jest.fn((name: string, options: CookieSerializeOptions) => {
      delete cookies[name];
      cleared.push({ name, path: options.path });
    }),
    header: jest.fn(),
  } as unknown as FastifyReply;
  return { reply, cookies, written, cleared };
}

describe('Mode-aware HTTP authentication and bound CSRF', () => {
  let config: ConfigService;
  let http: HttpAuthService;
  beforeEach(() => {
    config = new ConfigService(createAuthTestConfiguration());
    http = new HttpAuthService(config);
  });
  function setConfig(key: string, value: unknown): void {
    const previous = process.env[key];
    config.set(key, value);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }

  function pair() {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      sub: randomUUID(),
      rid: randomUUID(),
      sid: randomUUID(),
      tv: 1,
      rty: RoleType.USER,
      lng: 'en',
      iat: now,
    };
    return {
      accessToken: sign({ ...claims, typ: 'access', exp: now + 600 }, http.configuration.access.secret, {
        algorithm: 'HS256',
      }),
      refreshToken: sign(
        { ...claims, typ: 'refresh', exp: now + 3600, jti: randomUUID() },
        http.configuration.refresh.secret,
        { algorithm: 'HS512' },
      ),
    };
  }

  it('requires a preauth bootstrap for browser login and rejects arbitrary equal cookie/header values', () => {
    expect(() => http.assertUnsafeRequest(request())).toThrow(ForbiddenException);
    expect(() =>
      http.assertUnsafeRequest(
        request(undefined, { cookies: { 'csrf-token': 'forged' }, headers: { 'x-csrf-token': 'forged' } }),
      ),
    ).toThrow(ForbiddenException);
    const browser = response();
    const proof = http.bootstrap(request('/api/v1/auth/csrf', { method: 'GET' }), browser.reply).csrfToken;
    expect(() =>
      http.assertUnsafeRequest(request(undefined, { cookies: browser.cookies, headers: { 'x-csrf-token': proof } })),
    ).not.toThrow();
    expect(browser.reply.header).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(browser.written.find((item) => item.name === 'csrf-seed')?.options.httpOnly).toBe(true);
    expect(browser.written.find((item) => item.name === 'csrf-token')?.options.httpOnly).toBe(false);
  });

  it('binds preauth proof to its server-signed seed and the canonical matched login route', () => {
    const first = response();
    const second = response();
    const proof = http.bootstrap(request(), first.reply).csrfToken;
    http.bootstrap(request(), second.reply);
    expect(() =>
      http.assertUnsafeRequest(
        request(undefined, { cookies: { ...second.cookies, 'csrf-token': proof }, headers: { 'x-csrf-token': proof } }),
      ),
    ).toThrow(ForbiddenException);
    expect(() =>
      http.assertUnsafeRequest(
        request(undefined, { url: '/api/v1/%61uth/%6cogin', headers: { origin: 'http://localhost:3000' } }),
      ),
    ).toThrow(ForbiddenException);
    first.cookies['csrf-seed'] = `${first.cookies['csrf-seed']}x`;
    expect(() =>
      http.assertUnsafeRequest(request(undefined, { cookies: first.cookies, headers: { 'x-csrf-token': proof } })),
    ).toThrow(ForbiddenException);
  });

  it('rotates authenticated proof with refresh credentials and rejects cross-session/replayed proofs', () => {
    const browser = response();
    http.bootstrap(request(), browser.reply);
    const initial = http.presentTokens(browser.reply, pair(), 'cookie');
    expect(browser.cookies['csrf-seed']).toBeUndefined();
    const mutation = () =>
      request('/api/v1/users/me/theme', {
        cookies: browser.cookies,
        headers: { 'x-csrf-token': browser.cookies['csrf-token'] },
      });
    expect(() => http.assertUnsafeRequest(mutation())).not.toThrow();
    const oldProof = browser.cookies['csrf-token'];
    http.presentTokens(browser.reply, pair(), 'cookie');
    expect(() =>
      http.assertUnsafeRequest(
        request('/api/v1/auth/refresh', {
          cookies: { ...browser.cookies, 'csrf-token': oldProof },
          headers: { 'x-csrf-token': oldProof },
        }),
      ),
    ).toThrow(ForbiddenException);
    expect(Boolean(initial.accessToken && initial.refreshToken && initial.csrfToken)).toBe(true);
  });

  it('bootstraps using a refresh binding after access expiration and supports local logout of invalid/missing credentials', () => {
    const tokens = pair();
    for (const refreshToken of [tokens.refreshToken, 'synthetic-invalid-refresh']) {
      const browser = response();
      const cookies = { accessToken: 'expired-access', refreshToken };
      const proof = http.bootstrap(request('/api/v1/auth/csrf', { cookies }), browser.reply).csrfToken;
      expect(() =>
        http.assertUnsafeRequest(
          request('/api/v1/auth/logout', {
            cookies: { ...cookies, ...browser.cookies },
            headers: { 'x-csrf-token': proof },
          }),
        ),
      ).not.toThrow();
    }
    const browser = response();
    const proof = http.bootstrap(
      request('/api/v1/auth/csrf', { cookies: { accessToken: 'orphan-access' } }),
      browser.reply,
    ).csrfToken;
    const cookies = { ...browser.cookies, accessToken: 'orphan-access' };
    expect(() =>
      http.assertUnsafeRequest(request('/api/v1/auth/logout', { cookies, headers: { 'x-csrf-token': proof } })),
    ).not.toThrow();
    expect(() =>
      http.assertUnsafeRequest(request('/api/v1/users/me/theme', { cookies, headers: { 'x-csrf-token': proof } })),
    ).toThrow(ForbiddenException);
  });

  it('rejects conflicts before CSRF exemption and retains cookie policy with an identical bearer header', () => {
    expect(() =>
      http.accessToken(
        request(undefined, { cookies: { accessToken: 'one' }, headers: { authorization: 'Bearer two' } }),
      ),
    ).toThrow(BadRequestException);
    expect(() =>
      http.refreshCredential(request(undefined, { cookies: { refreshToken: 'one' } }), { refreshToken: 'two' }),
    ).toThrow(BadRequestException);
    expect(() =>
      http.assertUnsafeRequest(
        request('/api/v1/users/me/theme', {
          cookies: { accessToken: 'same' },
          headers: { authorization: 'Bearer same' },
        }),
      ),
    ).toThrow(ForbiddenException);
    expect(() =>
      http.loginTransport(
        request(undefined, { cookies: { accessToken: 'ambient' }, headers: { 'x-auth-transport': 'bearer' } }),
      ),
    ).toThrow(BadRequestException);
    expect(() => http.accessToken(request(undefined, { headers: { authorization: 'Basic value' } }))).toThrow(
      BadRequestException,
    );
    expect(() =>
      http.accessToken(request(undefined, { headers: { authorization: ['Bearer one', 'Bearer two'] } })),
    ).toThrow(BadRequestException);
    expect(() => http.refreshCredential(request(), { refreshToken: {} })).toThrow(BadRequestException);
  });

  it('supports anonymous native hybrid login and explicit refresh without creating cookies', () => {
    const native = request(undefined, { headers: { 'x-auth-transport': 'bearer' } });
    expect(http.loginTransport(native)).toBe('bearer');
    expect(() => http.assertUnsafeRequest(native)).not.toThrow();
    const browser = response();
    const presented = http.presentTokens(browser.reply, pair(), 'bearer');
    expect(Boolean(presented.accessToken && presented.refreshToken)).toBe(true);
    expect(browser.written).toHaveLength(0);
    expect(() =>
      http.assertUnsafeRequest(request('/api/v1/auth/refresh', { body: { refreshToken: 'explicit' } })),
    ).not.toThrow();
  });

  it('requires bootstrap for browser local logout while explicit native logout has no cookie transport', () => {
    expect(() => http.assertUnsafeRequest(request('/api/v1/auth/logout'))).toThrow(ForbiddenException);
    const browser = response();
    const proof = http.bootstrap(request('/api/v1/auth/csrf'), browser.reply).csrfToken;
    expect(() =>
      http.assertUnsafeRequest(
        request('/api/v1/auth/logout', { cookies: browser.cookies, headers: { 'x-csrf-token': proof } }),
      ),
    ).not.toThrow();
    const native = request('/api/v1/auth/logout', { body: { refreshToken: 'explicit' } });
    expect(() => http.assertUnsafeRequest(native)).not.toThrow();
    expect(http.logoutUsesCookies(native, native.body)).toBe(false);
  });

  it('makes response-only credential extraction and cookie emission independent of ambient cookies', () => {
    setConfig('auth.mode', AuthMode.RESPONSE_ONLY);
    const native = request('/api/v1/users/me/theme', {
      cookies: { accessToken: 'ignored', refreshToken: 'ignored' },
      headers: { authorization: 'Bearer explicit' },
    });
    expect(http.accessToken(native)).toBe('explicit');
    expect(http.refreshCredential(native, { refreshToken: 'body' })).toEqual({ token: 'body', transport: 'bearer' });
    expect(() => http.assertUnsafeRequest(native)).not.toThrow();
    const browser = response();
    http.presentTokens(browser.reply, pair(), 'bearer');
    http.clear(browser.reply);
    expect(browser.written).toHaveLength(0);
    expect(browser.cleared).toHaveLength(0);
    expect(() => http.bootstrap(native, browser.reply)).toThrow(BadRequestException);
  });

  it('never discloses access/refresh tokens in cookie-only responses and rejects explicit bearer/body sources', () => {
    setConfig('auth.mode', AuthMode.COOKIES_ONLY);
    const browser = response();
    const result = http.presentTokens(browser.reply, pair(), 'cookie');
    expect(result.accessToken === undefined && result.refreshToken === undefined).toBe(true);
    expect(() => http.accessToken(request(undefined, { headers: { authorization: 'Bearer explicit' } }))).toThrow(
      BadRequestException,
    );
    expect(() => http.refreshCredential(request(), { refreshToken: 'body' })).toThrow(BadRequestException);
    expect(() => http.loginTransport(request(undefined, { headers: { 'x-auth-transport': 'bearer' } }))).toThrow(
      BadRequestException,
    );
  });

  it.each(['null', 'https://evil.example', 'http://localhost:3000.evil.example', 'http://localhost:3000/path'])(
    'rejects an untrusted/malformed origin on explicit native requests',
    (origin) => {
      expect(() =>
        http.assertUnsafeRequest(request(undefined, { headers: { origin, 'x-auth-transport': 'bearer' } })),
      ).toThrow(ForbiddenException);
    },
  );

  it('checks parsed Referer origins and cross-site Fetch Metadata rather than same-site trust', () => {
    expect(() =>
      http.assertTrustedOrigin(request(undefined, { headers: { referer: 'https://evil.example/path' } })),
    ).toThrow(ForbiddenException);
    expect(() => http.assertTrustedOrigin(request(undefined, { headers: { referer: 'not-a-url' } }))).toThrow(
      ForbiddenException,
    );
    expect(() =>
      http.assertTrustedOrigin(request(undefined, { headers: { referer: 'http://localhost:3000/path' } })),
    ).not.toThrow();
    expect(() =>
      http.assertTrustedOrigin(
        request(undefined, { cookies: { accessToken: 'ambient' }, headers: { 'sec-fetch-site': 'cross-site' } }),
      ),
    ).toThrow(ForbiddenException);
    expect(() =>
      http.assertUnsafeRequest(
        request(undefined, { headers: { origin: 'https://sibling.example', 'sec-fetch-site': 'same-site' } }),
      ),
    ).toThrow(ForbiddenException);
  });

  it('uses custom cookie names consistently and caps integer Max-Age/Expires at JWT expiry', () => {
    setConfig('auth.cookies.accessToken.name', 'custom-access');
    setConfig('auth.cookies.refreshToken.name', 'custom-refresh');
    setConfig('auth.cookies.csrf.name', 'custom-csrf');
    setConfig('auth.cookies.accessToken.maxAgeSeconds', 30);
    const tokens = pair();
    const browser = response();
    http.presentTokens(browser.reply, tokens, 'cookie');
    const access = browser.written.find((item) => item.name === 'custom-access')!;
    expect(access.options.maxAge).toBe(30);
    expect(Math.abs(access.options.expires!.getTime() - Date.now() - 30_000)).toBeLessThan(1100);
    expect(http.accessToken(request(undefined, { cookies: browser.cookies })) === tokens.accessToken).toBe(true);
    expect(http.refreshCredential(request(undefined, { cookies: browser.cookies })).token === tokens.refreshToken).toBe(
      true,
    );
    expect(browser.written.every((item) => Number.isInteger(item.options.maxAge) && item.options.path === '/')).toBe(
      true,
    );
    http.clear(browser.reply);
    expect(browser.cleared.some((item) => item.name === 'custom-access' && item.path === '/')).toBe(true);
    expect(browser.cleared.some((item) => item.name === 'accessToken' && item.path === '/api/v1/auth')).toBe(true);
  });

  it('caps CSRF cookie lifetime at both preauth seed and refresh-cookie binding deadlines', () => {
    setConfig('auth.cookies.csrfSeed.maxAgeSeconds', 20);
    setConfig('auth.cookies.csrf.maxAgeSeconds', 300);
    setConfig('auth.cookies.refreshToken.maxAgeSeconds', 45);
    const preauth = response();
    http.bootstrap(request('/api/v1/auth/csrf'), preauth.reply);
    expect(preauth.written.find((item) => item.name === 'csrf-seed')?.options.maxAge).toBe(20);
    expect(preauth.written.find((item) => item.name === 'csrf-token')?.options.maxAge).toBe(20);
    const authenticated = response();
    http.presentTokens(authenticated.reply, pair(), 'cookie');
    const age = authenticated.written.find((item) => item.name === 'csrf-token')!.options.maxAge!;
    expect(age > 0 && age <= 45).toBe(true);
    const rebooted = response();
    http.bootstrap(request('/api/v1/auth/csrf', { cookies: authenticated.cookies }), rebooted.reply);
    const renewedAge = rebooted.written.find((item) => item.name === 'csrf-token')!.options.maxAge!;
    expect(renewedAge > 0 && renewedAge <= 45).toBe(true);
  });

  it('allows anonymous recovery/CAPTCHA without a circular preauth requirement and exempts safe requests', () => {
    setConfig('auth.mode', AuthMode.COOKIES_ONLY);
    for (const route of ['/api/v1/auth/forgot-password', '/api/v1/auth/reset-password', '/api/v1/captcha/challenges'])
      expect(() => http.assertUnsafeRequest(request(route))).not.toThrow();
    expect(() => http.assertUnsafeRequest(request(undefined, { method: 'GET' }))).not.toThrow();
  });
});
