import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BadRequestException, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { verify } from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { AuthMode } from '@libs/auth/auth-mode.enum';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';
import { isAuthTokenClaims } from '@libs/auth/auth-token';
import type { AuthTokenPair } from '../../application/auth.contracts';
import { clearAuthCookies, writeAuthCookie } from './auth-cookies.helper';

type Transport = 'cookie' | 'bearer';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOGIN_PATH = '/api/v1/auth/login';
const LOGOUT_PATH = '/api/v1/auth/logout';

function equal(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function stringHeader(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 16_384)
    throw new BadRequestException('common.auth.ambiguousCredentials');
  return value;
}

function path(request: FastifyRequest): string {
  // Fastify may match percent-encoded static segments. Use its matched route, not attacker-controlled raw URL spelling.
  return request.routeOptions?.url ?? '';
}

@Injectable()
export class HttpAuthService {
  constructor(private readonly configService: ConfigService) {}

  get configuration() {
    return resolveAuthConfiguration((key) => this.configService.get<unknown>(key));
  }

  private cookie(
    request: FastifyRequest,
    kind: 'accessToken' | 'refreshToken' | 'csrf' | 'csrfSeed',
  ): string | undefined {
    const value = request.cookies?.[this.configuration.cookies[kind].name];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length > 16_384)
      throw new BadRequestException('common.auth.ambiguousCredentials');
    return value || undefined;
  }

  hasAmbientCredentials(request: FastifyRequest): boolean {
    return (
      this.configuration.mode !== AuthMode.RESPONSE_ONLY &&
      !!(this.cookie(request, 'accessToken') || this.cookie(request, 'refreshToken'))
    );
  }

  private bearer(request: FastifyRequest): string | undefined {
    const header = stringHeader(request, 'authorization');
    if (header === undefined) return undefined;
    const match = /^Bearer ([^\s,]+)$/i.exec(header);
    if (!match) throw new BadRequestException('common.auth.ambiguousCredentials');
    return match[1];
  }

  accessToken(request: FastifyRequest): string | undefined {
    const mode = this.configuration.mode;
    const header = this.bearer(request);
    const cookie = this.cookie(request, 'accessToken');
    if (mode === AuthMode.COOKIES_ONLY) {
      if (header) throw new BadRequestException('common.auth.credentialTransport');
      return cookie;
    }
    if (mode === AuthMode.RESPONSE_ONLY) return header;
    if (header && cookie && !equal(header, cookie)) throw new BadRequestException('common.auth.ambiguousCredentials');
    return cookie ?? header;
  }

  refreshCredential(request: FastifyRequest, body?: unknown): { token?: string; transport: Transport } {
    const mode = this.configuration.mode;
    const candidate = body && typeof body === 'object' ? (body as Record<string, unknown>).refreshToken : undefined;
    if (candidate !== undefined && (typeof candidate !== 'string' || candidate.length > 16_384))
      throw new BadRequestException('common.auth.ambiguousCredentials');
    const token = candidate;
    const cookie = this.cookie(request, 'refreshToken');
    if (mode === AuthMode.COOKIES_ONLY) {
      if (token) throw new BadRequestException('common.auth.credentialTransport');
      return { token: cookie, transport: 'cookie' };
    }
    if (mode === AuthMode.RESPONSE_ONLY) return { token, transport: 'bearer' };
    if (cookie && token && !equal(cookie, token)) throw new BadRequestException('common.auth.ambiguousCredentials');
    return { token: cookie ?? token, transport: cookie ? 'cookie' : 'bearer' };
  }

  loginTransport(request: FastifyRequest): Transport {
    const mode = this.configuration.mode;
    const selected = stringHeader(request, 'x-auth-transport');
    if (selected !== undefined && selected !== 'bearer')
      throw new BadRequestException('common.auth.credentialTransport');
    if (mode === AuthMode.RESPONSE_ONLY) return 'bearer';
    if (selected === 'bearer') {
      if (mode !== AuthMode.HYBRID || this.hasAmbientCredentials(request))
        throw new BadRequestException('common.auth.ambiguousCredentials');
      return 'bearer';
    }
    return 'cookie';
  }

  logoutUsesCookies(request: FastifyRequest, body?: unknown): boolean {
    const credential = this.refreshCredential(request, body);
    return (
      this.configuration.mode !== AuthMode.RESPONSE_ONLY &&
      (this.hasAmbientCredentials(request) || credential.transport === 'cookie' || !credential.token)
    );
  }

  assertTrustedOrigin(request: FastifyRequest): void {
    const origin = stringHeader(request, 'origin');
    const referer = stringHeader(request, 'referer');
    let actual: string | undefined;
    if (origin !== undefined) {
      try {
        const parsed = new URL(origin);
        if (parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol)) throw new Error();
        actual = parsed.origin;
      } catch {
        throw new ForbiddenException('common.csrf.origin');
      }
    } else if (referer !== undefined) {
      try {
        const parsed = new URL(referer);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
        actual = parsed.origin;
      } catch {
        throw new ForbiddenException('common.csrf.origin');
      }
    }
    if (actual && !this.configuration.trustedOrigins.includes(actual))
      throw new ForbiddenException('common.csrf.origin');
    if (this.hasAmbientCredentials(request) && stringHeader(request, 'sec-fetch-site') === 'cross-site' && !actual) {
      throw new ForbiddenException('common.csrf.origin');
    }
  }

  assertUnsafeRequest(request: FastifyRequest): void {
    if (SAFE_METHODS.has(request.method.toUpperCase())) return;
    this.assertTrustedOrigin(request);
    // Resolve conflicts before deciding whether explicit native credentials avoid CSRF.
    this.accessToken(request);
    if (path(request) === '/api/v1/auth/refresh' || path(request) === LOGOUT_PATH)
      this.refreshCredential(request, request.body);
    const browserLogin = path(request) === LOGIN_PATH && this.loginTransport(request) === 'cookie';
    const browserLogout = path(request) === LOGOUT_PATH && this.logoutUsesCookies(request, request.body);
    const requiresProof = browserLogin || browserLogout || this.hasAmbientCredentials(request);
    if (!requiresProof || !this.configuration.csrf.enabled) return;
    const proof = this.cookie(request, 'csrf');
    const header = stringHeader(request, 'x-csrf-token');
    if (!proof || !header || !equal(proof, header)) throw new ForbiddenException('common.csrf.invalid');
    const refresh = this.cookie(request, 'refreshToken');
    let binding: string;
    if (refresh) {
      binding = `refresh:${refresh}`;
    } else {
      // A preauth context can establish a new session or clear local remnants only.
      if (this.hasAmbientCredentials(request) && !browserLogin && path(request) !== LOGOUT_PATH)
        throw new ForbiddenException('common.csrf.invalid');
      const seed = this.cookie(request, 'csrfSeed');
      if (!seed || !this.verifySigned(seed, 'seed', 'preauth')) throw new ForbiddenException('common.csrf.invalid');
      binding = `preauth:${seed}`;
    }
    if (!this.verifySigned(proof, 'proof', binding)) throw new ForbiddenException('common.csrf.invalid');
  }

  bootstrap(request: FastifyRequest, reply: FastifyReply): { csrfToken: string } {
    this.assertTrustedOrigin(request);
    this.accessToken(request);
    const configuration = this.configuration;
    if (configuration.mode === AuthMode.RESPONSE_ONLY || !configuration.csrf.enabled)
      throw new BadRequestException('common.csrf.unavailable');
    reply.header('Cache-Control', 'no-store');
    const now = Math.floor(Date.now() / 1000);
    const refresh = this.cookie(request, 'refreshToken');
    let binding: string;
    let expires =
      now +
      Math.min(
        configuration.csrf.preauthMaxAgeSeconds,
        configuration.cookies.csrfSeed.maxAgeSeconds,
        configuration.cookies.csrf.maxAgeSeconds,
      );
    if (refresh) {
      binding = `refresh:${refresh}`;
      // Invalid/expired credentials still get a short, bound local-logout proof.
      // This operation makes no authentication decision and cannot renew credentials.
      try {
        const claims = verify(refresh, configuration.refresh.secret, {
          algorithms: [configuration.refresh.jwtAlgorithm],
        });
        if (isAuthTokenClaims(claims, 'refresh'))
          expires = Math.min(
            claims.exp,
            claims.iat + configuration.cookies.refreshToken.maxAgeSeconds,
            now + configuration.cookies.csrf.maxAgeSeconds,
          );
      } catch {
        /* Local clearing remains available. */
      }
      this.clearSeed(reply);
    } else {
      const seed = this.signed('seed', 'preauth', expires);
      writeAuthCookie(reply, configuration.cookies.csrfSeed, seed, expires, now);
      binding = `preauth:${seed}`;
    }
    const csrfToken = this.signed('proof', binding, expires);
    writeAuthCookie(reply, configuration.cookies.csrf, csrfToken, expires, now);
    return { csrfToken };
  }

  presentTokens(
    reply: FastifyReply,
    tokens: AuthTokenPair,
    transport: Transport,
  ): { accessToken?: string; refreshToken?: string; csrfToken?: string } {
    const configuration = this.configuration;
    let csrfToken: string | undefined;
    if (transport === 'cookie' && configuration.mode !== AuthMode.RESPONSE_ONLY) {
      const access = verify(tokens.accessToken, configuration.access.secret, {
        algorithms: [configuration.access.jwtAlgorithm],
      });
      const refresh = verify(tokens.refreshToken, configuration.refresh.secret, {
        algorithms: [configuration.refresh.jwtAlgorithm],
      });
      if (!isAuthTokenClaims(access, 'access') || !isAuthTokenClaims(refresh, 'refresh'))
        throw new UnauthorizedException('user.auth.invalidJwtPayload');
      writeAuthCookie(reply, configuration.cookies.accessToken, tokens.accessToken, access.exp);
      writeAuthCookie(reply, configuration.cookies.refreshToken, tokens.refreshToken, refresh.exp);
      if (configuration.csrf.enabled) {
        const csrfExpires = Math.min(
          refresh.exp,
          refresh.iat + configuration.cookies.refreshToken.maxAgeSeconds,
          Math.floor(Date.now() / 1000) + configuration.cookies.csrf.maxAgeSeconds,
        );
        csrfToken = this.signed('proof', `refresh:${tokens.refreshToken}`, csrfExpires);
        writeAuthCookie(reply, configuration.cookies.csrf, csrfToken, csrfExpires);
      }
      this.clearSeed(reply);
    }
    return {
      accessToken: configuration.mode === AuthMode.COOKIES_ONLY ? undefined : tokens.accessToken,
      refreshToken: configuration.mode === AuthMode.COOKIES_ONLY ? undefined : tokens.refreshToken,
      csrfToken,
    };
  }

  clear(reply: FastifyReply): void {
    if (reply.raw?.destroyed || reply.raw?.writableEnded) return;
    if (this.configuration.mode !== AuthMode.RESPONSE_ONLY) clearAuthCookies(reply, this.configuration);
  }

  private clearSeed(reply: FastifyReply): void {
    const seed = this.configuration.cookies.csrfSeed;
    reply.clearCookie(seed.name, { path: seed.path, secure: seed.secure, sameSite: seed.sameSite, httpOnly: true });
  }

  private mac(kind: string, binding: string, expires: string, nonce: string): string {
    const input = ['csrf-v1', kind, binding, expires, nonce]
      .map((value) => `${Buffer.byteLength(value)}:${value}`)
      .join('');
    return createHmac('sha256', this.configuration.access.secret).update(input).digest('base64url');
  }

  private signed(kind: string, binding: string, expires: number): string {
    const nonce = randomBytes(32).toString('base64url');
    return `v1.${expires}.${nonce}.${this.mac(kind, binding, String(expires), nonce)}`;
  }

  private verifySigned(value: string, kind: string, binding: string): boolean {
    const match = /^v1\.([1-9][0-9]{0,11})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(value);
    if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
    return equal(match[3], this.mac(kind, binding, match[1], match[2]));
  }
}
