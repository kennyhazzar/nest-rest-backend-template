import { createHmac } from 'node:crypto';

/** Existing account equality is exact and case-sensitive. This is intentionally identity-preserving. */
export function normalizeAuthEmail(email: string): string {
  return email;
}

export function hashCaptchaSubject(pepper: string, exactEmail: string): string {
  return createHmac('sha256', pepper)
    .update('captcha-login-subject:v1\0', 'utf8')
    .update(normalizeAuthEmail(exactEmail), 'utf8')
    .digest('hex');
}
