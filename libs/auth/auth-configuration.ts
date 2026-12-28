import { BlockList, isIP } from 'node:net';
import type { Algorithm } from 'jsonwebtoken';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Static import of an export-equals callable under the CommonJS emitter.
import ms = require('ms');

import { AuthMode } from './auth-mode.enum';
import { MAX_CAPTCHA_TTL_SECONDS } from '../common/captcha-deployment';

export type AuthConfigurationGetter = (key: string) => unknown;

export interface AuthCookieConfiguration {
  name: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'strict' | 'lax' | 'none';
  path: '/';
  maxAgeSeconds: number;
}

export interface AuthConfiguration {
  access: { secret: string; jwtAlgorithm: Algorithm; durationSeconds: number };
  refresh: { secret: string; jwtAlgorithm: Algorithm; durationSeconds: number };
  rpcSharedSecret: string;
  captchaHashPepper: string;
  mode: AuthMode;
  trustedOrigins: string[];
  trustedProxies: false | string[];
  csrf: { enabled: boolean; preauthMaxAgeSeconds: number };
  cookies: Record<'accessToken' | 'refreshToken' | 'csrf' | 'csrfSeed', AuthCookieConfiguration>;
}

function invalid(code: string): never {
  // Configuration failures never echo secret values.
  throw new Error(`AUTH_CONFIG_${code}`);
}

function secret(get: AuthConfigurationGetter, key: string): string {
  const value = get(key);
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') < 32 || value.trim() !== value) {
    return invalid(`SECRET_REQUIRED:${key}`);
  }
  if (/^(.)\1+$/.test(value) || /change[-_ ]?me|development.*secret|your[-_ ]/i.test(value)) {
    return invalid(`SECRET_WEAK:${key}`);
  }
  return value;
}

function integer(value: unknown, fallback: number, key: string, maximum = 31_622_400): number {
  const result = value === undefined ? fallback : value;
  if (typeof result !== 'number' || !Number.isSafeInteger(result) || result <= 0 || result > maximum) {
    return invalid(`POSITIVE_INTEGER_SECONDS:${key}`);
  }
  return result;
}

function boolean(value: unknown, fallback: boolean, key: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') return invalid(`BOOLEAN:${key}`);
  return value;
}

function token(get: AuthConfigurationGetter, kind: 'access' | 'refresh') {
  const key = `jwt.${kind}`;
  const algorithm = get(`${key}.jwtAlgorithm`);
  // This template uses shared HMAC signing keys. No algorithm is inferred from a JWT header.
  if (algorithm !== 'HS256' && algorithm !== 'HS384' && algorithm !== 'HS512') {
    return invalid(`JWT_ALGORITHM:${key}.jwtAlgorithm`);
  }
  const duration = get(`${key}.expires`);
  let seconds: number;
  if (typeof duration === 'number') {
    seconds = duration;
  } else if (typeof duration === 'string' && /[a-z]/i.test(duration) && duration.length <= 100) {
    const milliseconds = ms(duration as ms.StringValue);
    seconds = typeof milliseconds === 'number' ? milliseconds / 1000 : NaN;
  } else {
    return invalid(`JWT_DURATION:${key}.expires`);
  }
  return {
    secret: secret(get, `${key}.token`),
    jwtAlgorithm: algorithm as Algorithm,
    durationSeconds: integer(seconds, 0, `${key}.expires`),
  };
}

function exactOrigin(value: unknown, production: boolean): string {
  if (typeof value !== 'string') return invalid('TRUSTED_ORIGIN');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalid('TRUSTED_ORIGIN');
  }
  if (url.origin !== value || !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    return invalid('TRUSTED_ORIGIN');
  if (production && url.protocol !== 'https:') return invalid('HTTPS_ORIGIN_REQUIRED');
  return value;
}

function trustedOrigins(get: AuthConfigurationGetter, production: boolean): string[] {
  const configured = get('auth.trustedOrigins');
  const hostOrigin = exactOrigin(get('host.origin'), production);
  const values = configured ?? (production ? [hostOrigin] : [hostOrigin, 'http://localhost:5173']);
  if (!Array.isArray(values) || values.length === 0 || values.length > 32) return invalid('TRUSTED_ORIGINS');
  return [...new Set(values.map((value: unknown) => exactOrigin(value, production)))];
}

function trustedProxies(value: unknown): false | string[] {
  if (value === undefined || value === false) return false;
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) return invalid('TRUSTED_PROXIES');
  for (const address of value) {
    if (typeof address !== 'string') return invalid('TRUSTED_PROXIES');
    const [ip, prefix, extra] = address.split('/');
    const version = isIP(ip);
    if (
      !version ||
      ip.includes('%') ||
      extra !== undefined ||
      (prefix !== undefined && (!/^[1-9]\d*$/.test(prefix) || Number(prefix) > (version === 4 ? 32 : 128)))
    ) {
      return invalid('TRUSTED_PROXIES');
    }
    // proxy-addr maps IPv4 peers into IPv6 before matching an IPv6 network.
    if (version === 6 && prefix && Number(prefix) <= 96) {
      const network = new BlockList();
      network.addSubnet(ip, Number(prefix), 'ipv6');
      if (network.check('::ffff:0:0', 'ipv6')) return invalid('TRUSTED_PROXIES');
    }
  }
  return value as string[];
}

/** Resolve the same security policy in the HTTP and RPC processes before accepting traffic. */
export function resolveAuthConfiguration(get: AuthConfigurationGetter): AuthConfiguration {
  if (get('jwt.algorithmJwt') !== undefined || get('jwt.jwtAlgorithm') !== undefined) {
    return invalid('LEGACY_JWT_ALGORITHM:use_jwt.access.jwtAlgorithm');
  }
  const environment = get('host.environment');
  if (environment !== 'development' && environment !== 'test' && environment !== 'production')
    return invalid('ENVIRONMENT');
  const production = environment === 'production';
  const access = token(get, 'access');
  const refresh = token(get, 'refresh');
  integer(get('captcha.maxAttemptsPerChallenge'), 2, 'captcha.maxAttemptsPerChallenge', 10);
  integer(get('captcha.challengeTtlSeconds'), 180, 'captcha.challengeTtlSeconds', MAX_CAPTCHA_TTL_SECONDS);
  integer(get('captcha.proofTtlSeconds'), 180, 'captcha.proofTtlSeconds', MAX_CAPTCHA_TTL_SECONDS);
  if (access.durationSeconds > refresh.durationSeconds) return invalid('ACCESS_EXCEEDS_SESSION');
  if (access.secret === refresh.secret) return invalid('DISTINCT_JWT_SECRETS_REQUIRED');
  const rpcSharedSecret = secret(get, 'grpc.authService.sharedSecret');
  const captchaHashPepper = secret(get, 'captcha.hashPepper');
  // gRPC combines repeated text metadata with commas. A combined value must never be a valid credential.
  if (!/^[!-~]{32,256}$/.test(rpcSharedSecret) || rpcSharedSecret.includes(',')) return invalid('RPC_METADATA');
  if ([access.secret, refresh.secret, captchaHashPepper].includes(rpcSharedSecret))
    return invalid('DISTINCT_RPC_SECRET');
  const mode = get('auth.mode') ?? AuthMode.HYBRID;
  if (!Object.values(AuthMode).includes(mode as AuthMode)) return invalid('MODE');
  const csrf = {
    enabled: boolean(get('auth.csrf.enabled'), true, 'auth.csrf.enabled'),
    preauthMaxAgeSeconds: integer(get('auth.csrf.preauthMaxAgeSeconds'), 600, 'auth.csrf.preauthMaxAgeSeconds', 3600),
  };
  if (mode !== AuthMode.RESPONSE_ONLY && !csrf.enabled) return invalid('CSRF_REQUIRED_FOR_COOKIES');
  const cookies = {} as AuthConfiguration['cookies'];
  const defaults = {
    accessToken: 'accessToken',
    refreshToken: 'refreshToken',
    csrf: 'csrf-token',
    csrfSeed: 'csrf-seed',
  };
  for (const kind of Object.keys(defaults) as Array<keyof typeof defaults>) {
    const key = `auth.cookies.${kind}`;
    if (get(`${key}.maxAge`) !== undefined) return invalid(`LEGACY_MAX_AGE:use_${key}.maxAgeSeconds`);
    if (get(`${key}.domain`) !== undefined) return invalid(`HOST_ONLY_COOKIE_REQUIRED:${key}`);
    if (get(`${key}.path`) !== undefined && get(`${key}.path`) !== '/')
      return invalid(`COOKIE_PATH_ROOT_REQUIRED:${key}`);
    const name = get(`${key}.name`) ?? `${production ? '__Host-' : ''}${defaults[kind]}`;
    if (typeof name !== 'string' || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || name.length > 128)
      return invalid(`COOKIE_NAME:${key}`);
    const secure = boolean(get(`${key}.secure`), production, `${key}.secure`);
    const httpOnly = boolean(get(`${key}.httpOnly`), kind !== 'csrf', `${key}.httpOnly`);
    if (httpOnly !== (kind !== 'csrf')) return invalid(`COOKIE_HTTP_ONLY:${key}`);
    const sameSite = get(`${key}.sameSite`) ?? 'lax';
    if (sameSite !== 'strict' && sameSite !== 'lax' && sameSite !== 'none') return invalid(`COOKIE_SAME_SITE:${key}`);
    if ((sameSite === 'none' || name.startsWith('__Host-') || name.startsWith('__Secure-')) && !secure)
      return invalid(`COOKIE_SECURE_REQUIRED:${key}`);
    if (production && (!secure || !name.startsWith('__Host-')))
      return invalid(`PRODUCTION_HOST_COOKIE_REQUIRED:${key}`);
    const fallback =
      kind === 'accessToken'
        ? access.durationSeconds
        : kind === 'csrfSeed'
          ? csrf.preauthMaxAgeSeconds
          : refresh.durationSeconds;
    cookies[kind] = {
      name,
      httpOnly,
      secure,
      sameSite,
      path: '/',
      maxAgeSeconds: integer(get(`${key}.maxAgeSeconds`), fallback, `${key}.maxAgeSeconds`),
    };
  }
  if (new Set(Object.values(cookies).map((value) => value.name)).size !== 4)
    return invalid('COOKIE_NAMES_MUST_BE_UNIQUE');
  return {
    access,
    refresh,
    mode: mode as AuthMode,
    csrf,
    cookies,
    rpcSharedSecret,
    captchaHashPepper,
    trustedOrigins: trustedOrigins(get, production),
    trustedProxies: trustedProxies(get('host.trustedProxies')),
  };
}

export function validateAuthConfiguration(configuration: Record<string, unknown>): void {
  resolveAuthConfiguration((key) =>
    key
      .split('.')
      .reduce<unknown>(
        (value, segment) =>
          value && typeof value === 'object' ? (value as Record<string, unknown>)[segment] : undefined,
        configuration,
      ),
  );
}
