import { randomBytes } from 'node:crypto';
import { digestAuthToken } from '../../libs/auth/auth-token';
import { hashCaptchaSubject, normalizeAuthEmail } from '../../libs/auth/captcha-proof';

describe('Exact account CAPTCHA binding and bearer digests', () => {
  it('does not merge case-distinct identities or trim account bytes', () => {
    const pepper = randomBytes(32).toString('hex');
    expect(normalizeAuthEmail(' Foo@example.test ') === ' Foo@example.test ').toBe(true);
    expect(hashCaptchaSubject(pepper, 'Foo@example.test') === hashCaptchaSubject(pepper, 'foo@example.test')).toBe(
      false,
    );
    expect(hashCaptchaSubject(pepper, 'foo@example.test') === hashCaptchaSubject(pepper, ' foo@example.test')).toBe(
      false,
    );
  });
  it('binds the subject to the configured pepper and hashes exact bearer bytes', () => {
    expect(hashCaptchaSubject('first', 'unit@example.test') === hashCaptchaSubject('second', 'unit@example.test')).toBe(
      false,
    );
    expect(digestAuthToken('unit') === digestAuthToken('unit ')).toBe(false);
    expect(/^[a-f0-9]{64}$/.test(digestAuthToken('unit'))).toBe(true);
  });
});
