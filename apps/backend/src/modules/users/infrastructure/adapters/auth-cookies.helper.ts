import type { FastifyReply } from 'fastify';
import type { AuthConfiguration, AuthCookieConfiguration } from '@libs/auth/auth-configuration';

export function writeAuthCookie(
  reply: FastifyReply,
  cookie: AuthCookieConfiguration,
  value: string,
  expiresAtSeconds: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): void {
  const maxAge = Math.max(0, Math.min(cookie.maxAgeSeconds, expiresAtSeconds - nowSeconds));
  reply.setCookie(cookie.name, value, {
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    path: cookie.path,
    maxAge,
    expires: new Date((nowSeconds + maxAge) * 1000),
  });
}

export function clearAuthCookies(reply: FastifyReply, configuration: AuthConfiguration): void {
  for (const cookie of Object.values(configuration.cookies)) {
    const options = { path: cookie.path, secure: cookie.secure, sameSite: cookie.sameSite, httpOnly: cookie.httpOnly };
    reply.clearCookie(cookie.name, options);
    // Pre-M2 cookies omitted Path, so browsers used the auth endpoint's default path.
    reply.clearCookie(cookie.name, { ...options, path: '/api/v1/auth' });
  }
  for (const name of ['accessToken', 'refreshToken', 'csrf-token']) {
    if (Object.values(configuration.cookies).some((cookie) => cookie.name === name)) continue;
    reply.clearCookie(name, { path: '/' });
    reply.clearCookie(name, { path: '/api/v1/auth' });
  }
}
