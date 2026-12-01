import { randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { RoleType } from '@libs/contracts/users/role-type.enum';
import { isAuthTokenClaims } from '@libs/auth/auth-token';
import { JwtPayloadApp } from '@libs/auth/jwt-payload.interface';
import { authTestConfiguration } from '../../../../../../../test/unit/auth-core.fixture';
import { TokenIssuerService } from './token-issuer.service';

describe('Auth token signing and purpose validation', () => {
  function fixture() {
    const config = authTestConfiguration();
    const jwt = new JwtService();
    const issuer = new TokenIssuerService(config, jwt);
    const credentials = {
      userId: randomUUID(),
      roleId: randomUUID(),
      roleType: RoleType.USER,
      sessionId: randomUUID(),
      tokenVersion: 4,
      language: 'ru',
    };
    return { config, jwt, issuer, credentials };
  }

  it('aligns integer JWT/DB expirations and caps both token types at the absolute deadline', () => {
    const f = fixture();
    const now = new Date();
    const deadline = new Date((Math.floor(now.getTime() / 1000) + 60) * 1000);
    const tokens = f.issuer.issueTokens(f.credentials, deadline, now);
    const access = f.issuer.validateAccessToken(tokens.accessToken)!;
    const refresh = f.issuer.validateRefreshToken(tokens.refreshToken)!;
    expect(access.exp * 1000).toBe(deadline.getTime());
    expect(refresh.exp * 1000).toBe(tokens.refreshExpiresAt.getTime());
    expect(refresh.sid === access.sid && access.sid === f.credentials.sessionId).toBe(true);
    expect(access.tv).toBe(4);
    expect(access.typ).toBe('access');
    expect(refresh.typ).toBe('refresh');
    expect(f.issuer.validateAccessToken(tokens.refreshToken) === null).toBe(true);
    expect(f.issuer.validateRefreshToken(tokens.accessToken) === null).toBe(true);
  });

  it('derives a fresh session deadline from configured integer refresh seconds', () => {
    const f = fixture();
    const now = new Date();
    expect(f.issuer.sessionDeadline(now).getTime() - Math.floor(now.getTime() / 1000) * 1000).toBe(604800000);
  });

  it('does not extend the family deadline on later rotation', () => {
    const f = fixture();
    const now = new Date();
    const deadline = f.issuer.sessionDeadline(now);
    const later = new Date(now.getTime() + 60_000);
    const tokens = f.issuer.issueTokens(f.credentials, deadline, later);
    expect(f.jwt.decode<JwtPayloadApp>(tokens.refreshToken).exp * 1000).toBe(deadline.getTime());
  });

  it('rejects expired sessions and malformed issuance snapshots', () => {
    const f = fixture();
    const now = new Date();
    expect(() => f.issuer.issueTokens(f.credentials, new Date(0), now)).toThrow('AUTH_SESSION_EXPIRED');
    expect(() =>
      f.issuer.issueTokens({ ...f.credentials, tokenVersion: 0 }, f.issuer.sessionDeadline(now), now),
    ).toThrow('AUTH_INVALID_ISSUANCE_CLAIMS');
  });

  it('pins verification algorithm and purpose despite a valid alternate signature', () => {
    const f = fixture();
    const now = new Date();
    const tokens = f.issuer.issueTokens(f.credentials, f.issuer.sessionDeadline(now), now);
    const claims = f.jwt.decode<JwtPayloadApp>(tokens.accessToken);
    const secret = f.config.getOrThrow<string>('jwt.access.token');
    const wrongAlgorithm = f.jwt.sign(claims, { secret, algorithm: 'HS512' });
    const wrongPurpose = f.jwt.sign({ ...claims, typ: 'refresh' }, { secret, algorithm: 'HS256' });
    expect(f.issuer.validateAccessToken(wrongAlgorithm) === null).toBe(true);
    expect(f.issuer.validateAccessToken(wrongPurpose) === null).toBe(true);
    expect(f.issuer.validateRefreshToken('invalid') === null).toBe(true);
  });

  it('rejects expired signed tokens', () => {
    const f = fixture();
    const old = new Date(Date.now() - 3_600_000);
    const tokens = f.issuer.issueTokens(f.credentials, new Date(old.getTime() + 60_000), old);
    expect(f.issuer.validateAccessToken(tokens.accessToken) === null).toBe(true);
  });

  it('generates independent opaque recovery secrets', () => {
    const f = fixture();
    const first = f.issuer.generateRecoveryToken();
    const second = f.issuer.generateRecoveryToken();
    expect(/^[a-f0-9]{64}$/.test(first)).toBe(true);
    expect(first === second).toBe(false);
  });

  it.each([
    ['sid', 'invalid'],
    ['sub', 10],
    ['rid', null],
    ['rty', 'invented'],
    ['tv', 0],
    ['tv', 1.5],
    ['lng', ''],
    ['exp', 'later'],
    ['iat', 0],
    ['typ', 'refresh'],
  ])('rejects malformed %s claims after verification', (field, value) => {
    const f = fixture();
    const now = new Date();
    const tokens = f.issuer.issueTokens(f.credentials, f.issuer.sessionDeadline(now), now);
    const claims = f.jwt.decode<JwtPayloadApp>(tokens.accessToken);
    expect(isAuthTokenClaims({ ...claims, [field]: value }, 'access')).toBe(false);
  });
});
