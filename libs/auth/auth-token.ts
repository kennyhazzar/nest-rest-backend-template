import { createHash } from 'node:crypto';
import { RoleType } from '@libs/contracts/users/role-type.enum';
import type { JwtPayloadApp } from './jwt-payload.interface';

export const AUTH_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function digestAuthToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/** Signature verification must precede this structural/purpose validation. */
export function isAuthTokenClaims(payload: unknown, purpose: 'access' | 'refresh'): payload is JwtPayloadApp {
  if (!payload || typeof payload !== 'object') return false;
  const claim = payload as Record<string, unknown>;
  return (
    typeof claim.sub === 'string' &&
    AUTH_UUID_PATTERN.test(claim.sub) &&
    typeof claim.rid === 'string' &&
    AUTH_UUID_PATTERN.test(claim.rid) &&
    typeof claim.sid === 'string' &&
    AUTH_UUID_PATTERN.test(claim.sid) &&
    typeof claim.rty === 'string' &&
    Object.values(RoleType).includes(claim.rty as RoleType) &&
    typeof claim.lng === 'string' &&
    claim.lng.length > 0 &&
    claim.lng.length <= 6 &&
    typeof claim.tv === 'number' &&
    Number.isSafeInteger(claim.tv) &&
    claim.tv >= 1 &&
    typeof claim.iat === 'number' &&
    Number.isSafeInteger(claim.iat) &&
    claim.iat > 0 &&
    typeof claim.exp === 'number' &&
    Number.isSafeInteger(claim.exp) &&
    claim.exp > claim.iat &&
    claim.typ === purpose &&
    (purpose !== 'refresh' || (typeof claim.jti === 'string' && AUTH_UUID_PATTERN.test(claim.jti)))
  );
}
