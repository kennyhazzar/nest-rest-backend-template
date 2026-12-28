import { ConfigService } from '@nestjs/config';
import { createAuthTestConfiguration } from '../fixtures/auth.configuration';
import { resolveAuthConfiguration, validateAuthConfiguration } from '@libs/auth/auth-configuration';
import { AuthMode } from '@libs/auth/auth-mode.enum';

describe('Authentication startup configuration', () => {
  let config: ConfigService;
  const resolve = () => resolveAuthConfiguration((key) => config.get<unknown>(key));
  beforeEach(() => {
    config = new ConfigService(createAuthTestConfiguration());
  });
  function setConfig(key: string, value: unknown): void {
    const previous = process.env[key];
    config.set(key, value);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }

  it('uses explicit integer seconds and safe local cookie/proxy defaults', () => {
    const result = resolve();
    expect(result.access.durationSeconds).toBe(900);
    expect(result.refresh.durationSeconds).toBe(604800);
    expect(result.cookies.accessToken).toMatchObject({
      name: 'accessToken',
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      path: '/',
      maxAgeSeconds: 900,
    });
    expect(result.cookies.csrf.httpOnly).toBe(false);
    expect(result.cookies.csrfSeed.httpOnly).toBe(true);
    expect(result.csrf.enabled).toBe(true);
    expect(result.trustedProxies).toBe(false);
    expect(result.trustedOrigins).toEqual(['http://localhost:3000', 'http://localhost:5173']);
    expect(() => validateAuthConfiguration(createAuthTestConfiguration())).not.toThrow();
  });

  it('permits explicit response-only clients without browser CSRF and numeric second durations', () => {
    setConfig('auth.mode', AuthMode.RESPONSE_ONLY);
    setConfig('auth.csrf.enabled', false);
    setConfig('jwt.access.expires', 900);
    setConfig('host.trustedProxies', ['127.0.0.1', '10.0.0.0/8', '::1/128']);
    setConfig('auth.trustedOrigins', ['https://client.example', 'https://client.example']);
    expect(resolve().trustedOrigins).toEqual(['https://client.example']);
    expect(resolve().trustedProxies).toHaveLength(3);
    expect(resolve().csrf.enabled).toBe(false);
  });

  it('requires production HTTPS, Secure host-only cookie prefixes and preserves a supported custom name', () => {
    setConfig('host.environment', 'production');
    setConfig('host.origin', 'https://api.example');
    setConfig('auth.cookies.accessToken.name', '__Host-session-access');
    const result = resolve();
    expect(result.cookies.accessToken.name).toBe('__Host-session-access');
    expect(Object.values(result.cookies).every((cookie) => cookie.secure && cookie.name.startsWith('__Host-'))).toBe(
      true,
    );
    expect(result.trustedOrigins).toEqual(['https://api.example']);
  });

  it.each([
    ['host.environment', 'prod'],
    ['host.environment', undefined],
    ['host.origin', 'http://localhost:3000/path'],
    ['host.origin', 'not-an-origin'],
    ['host.origin', 'https://user:pass@api.example'],
    ['jwt.algorithmJwt', 'HS256'],
    ['jwt.jwtAlgorithm', 'HS512'],
    ['jwt.access.jwtAlgorithm', undefined],
    ['jwt.access.jwtAlgorithm', 'none'],
    ['jwt.access.jwtAlgorithm', 'RS256'],
    ['jwt.access.expires', '900'],
    ['jwt.access.expires', 'bad-duration'],
    ['jwt.access.expires', '1.5s'],
    ['jwt.access.expires', 0],
    ['jwt.access.expires', -1],
    ['jwt.access.expires', 31_622_401],
    ['jwt.access.token', undefined],
    ['jwt.access.token', 'short'],
    ['jwt.access.token', 'x'.repeat(64)],
    ['jwt.access.token', 'development-secret-change-me-value'],
    ['jwt.access.token', ` ${'a'.repeat(64)}`],
    ['grpc.authService.sharedSecret', undefined],
    ['grpc.authService.sharedSecret', 'Aa'.repeat(129)],
    ['grpc.authService.sharedSecret', 'Aa'.repeat(20) + ',merged'],
    ['grpc.authService.sharedSecret', 'Aa'.repeat(20) + ' xyz'],
    ['grpc.authService.sharedSecret', 'Aa'.repeat(20) + '\nxyz'],
    ['grpc.authService.sharedSecret', 'Aa'.repeat(20) + 'я'],
    ['captcha.hashPepper', 'weak'],
    ['auth.mode', 'OTHER'],
    ['auth.csrf.enabled', 'true'],
    ['auth.csrf.enabled', false],
    ['auth.csrf.preauthMaxAgeSeconds', 1.5],
    ['captcha.maxAttemptsPerChallenge', 0],
    ['captcha.proofTtlSeconds', 3601],
    ['captcha.challengeTtlSeconds', NaN],
    ['auth.cookies.accessToken.maxAge', 900000],
    ['auth.cookies.accessToken.domain', '.example.test'],
    ['auth.cookies.accessToken.path', '/auth'],
    ['auth.cookies.accessToken.name', 'invalid;cookie'],
    ['auth.cookies.accessToken.name', 1],
    ['auth.cookies.accessToken.secure', 'false'],
    ['auth.cookies.accessToken.httpOnly', false],
    ['auth.cookies.csrf.httpOnly', true],
    ['auth.cookies.csrf.sameSite', 'other'],
    ['auth.cookies.csrf.sameSite', 'none'],
    ['auth.cookies.csrf.name', '__Host-csrf'],
    ['auth.cookies.csrf.name', '__Secure-csrf'],
    ['auth.cookies.csrf.maxAgeSeconds', Infinity],
    ['auth.cookies.csrf.name', 'accessToken'],
    ['auth.trustedOrigins', []],
    ['auth.trustedOrigins', ['null']],
    ['auth.trustedOrigins', [42]],
    ['auth.trustedOrigins', ['https://client.example/']],
    ['auth.trustedOrigins', ['ftp://client.example']],
    ['host.trustedProxies', true],
    ['host.trustedProxies', ['0.0.0.0/0']],
    ['host.trustedProxies', ['::ffff:0.0.0.0/96']],
    ['host.trustedProxies', ['::ffff:0:0/96']],
    ['host.trustedProxies', ['::/80']],
    ['host.trustedProxies', ['fe80::1%eth0']],
    ['host.trustedProxies', ['::/00']],
    ['host.trustedProxies', []],
    ['host.trustedProxies', ['localhost']],
    ['host.trustedProxies', ['10.0.0.0/33']],
    ['host.trustedProxies', ['::1/129']],
    ['host.trustedProxies', ['10.0.0.0/a']],
    ['host.trustedProxies', ['10.0.0.0/8/1']],
    ['host.trustedProxies', [1]],
  ] as const)('rejects invalid %s without echoing values', (key, value) => {
    setConfig(key, value);
    expect(resolve).toThrow(/^AUTH_CONFIG_/);
  });

  it('rejects an access lifetime beyond the absolute session lifetime and reused signing keys', () => {
    setConfig('jwt.access.expires', '8d');
    expect(resolve).toThrow('AUTH_CONFIG_ACCESS_EXCEEDS_SESSION');
    setConfig('jwt.access.expires', '15m');
    setConfig('jwt.refresh.token', config.get('jwt.access.token'));
    expect(resolve).toThrow('AUTH_CONFIG_DISTINCT_JWT_SECRETS_REQUIRED');
  });

  it('limits the RPC key to distinct printable credentials in the metadata range', () => {
    for (const n of [32, 256]) {
      setConfig('grpc.authService.sharedSecret', 'Aa'.repeat(n / 2));
      expect(resolve).not.toThrow();
    }
    for (const path of ['jwt.access.token', 'jwt.refresh.token', 'captcha.hashPepper']) {
      setConfig('grpc.authService.sharedSecret', config.get(path));
      expect(resolve).toThrow('AUTH_CONFIG_DISTINCT_RPC_SECRET');
    }
  });

  it('validates host.origin independently from an explicit trusted list in production', () => {
    setConfig('host.environment', 'production');
    setConfig('auth.trustedOrigins', ['https://client.example']);
    expect(resolve).toThrow('AUTH_CONFIG_HTTPS_ORIGIN_REQUIRED');
    setConfig('host.origin', 'https://api.example');
    setConfig('auth.cookies.csrf.secure', false);
    expect(resolve).toThrow('AUTH_CONFIG_COOKIE_SECURE_REQUIRED');
    setConfig('auth.cookies.csrf.secure', true);
    setConfig('auth.cookies.csrf.name', 'csrf-token');
    expect(resolve).toThrow('AUTH_CONFIG_PRODUCTION_HOST_COOKIE_REQUIRED');
  });
});
