import { randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import type { JwtPayloadApp } from '@libs/auth/jwt-payload.interface';
import { RoleType } from '@/enums/role-type.enum';
import { User } from '../../domain/entities';
import { UserRepository } from '../../domain/repositories';
import { AuthTokenVersionService } from './auth-token-version.service';

describe('Authoritative backend access validation', () => {
  const user = Object.assign(new User(), { id: randomUUID(), roleId: randomUUID(), tokenVersion: 4, language: 'en' });
  user.role = { id: user.roleId, name: 'User', type: RoleType.USER };
  const claims: JwtPayloadApp = {
    sub: user.id,
    rid: user.roleId,
    rty: RoleType.USER,
    tv: 4,
    sid: randomUUID(),
    typ: 'access',
    lng: 'ru',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 600,
  };
  const findActiveSessionUser = jest.fn();
  const service = new AuthTokenVersionService({ findActiveSessionUser } as unknown as UserRepository);
  beforeEach(() => findActiveSessionUser.mockReset());

  it('reads current PG session/user/role and returns current profile metadata', async () => {
    findActiveSessionUser.mockResolvedValue(user);
    expect(await service.assertCurrent(claims)).toEqual({
      userId: user.id,
      roleId: user.roleId,
      roleType: RoleType.USER,
      tokenVersion: 4,
      sessionId: claims.sid,
      language: 'en',
    });
    expect(findActiveSessionUser).toHaveBeenCalledWith(user.id, claims.sid);
  });

  it.each([
    null,
    { ...user, tokenVersion: 5 },
    { ...user, roleId: randomUUID() },
    { ...user, role: { ...user.role, type: RoleType.ADMIN } },
    { ...user, role: undefined },
  ])('rejects missing/revoked/currently changed PG authority', async (current) => {
    findActiveSessionUser.mockResolvedValue(current);
    await expect(service.assertCurrent(claims)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('fails closed on database failure without a positive cache path', async () => {
    findActiveSessionUser.mockRejectedValue(new Error('CONTROLLED_DATABASE_UNAVAILABLE'));
    await expect(service.assertCurrent(claims)).rejects.toThrow('CONTROLLED_DATABASE_UNAVAILABLE');
  });
});
