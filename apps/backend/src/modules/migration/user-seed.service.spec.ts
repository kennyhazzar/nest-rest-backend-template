import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';

import { PasswordService } from '@libs/auth/password.service';
import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import { RoleType } from '@/enums';
import { UserRepository, UserRoleRepository } from '../users/domain/repositories';
import { RolesSeedService } from './roles-seed.service';
import { UserSeedService } from './user-seed.service';

describe('UserSeedService bootstrap safety', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it.each(['test', 'production'])('preserves existing data when NODE_ENV=%s', async (environment) => {
    process.env.NODE_ENV = environment;
    const execute = jest.fn();
    const clearCache = jest.fn();
    const seedRolesIfEmpty = jest.fn().mockResolvedValue(undefined);
    const seedRolePermissionsIfEmpty = jest.fn().mockResolvedValue(undefined);
    const findIdWithRoleType = jest.fn().mockResolvedValue('existing-admin-id');
    const create = jest.fn();
    const hashPassword = jest.fn();
    const module = await Test.createTestingModule({
      providers: [
        UserSeedService,
        { provide: ConfigService, useValue: new ConfigService() },
        { provide: UserRepository, useValue: { findIdWithRoleType, create } },
        { provide: UserRoleRepository, useValue: { clearCache } },
        { provide: RolesSeedService, useValue: { seedRolesIfEmpty, seedRolePermissionsIfEmpty } },
        { provide: PasswordService, useValue: { hashPassword } },
        { provide: DRIZZLE_CONNECTION, useValue: { execute } },
      ],
    }).compile();

    try {
      await expect(module.get(UserSeedService).seedIfEmpty()).resolves.toBe('existing-admin-id');
      expect(execute).not.toHaveBeenCalled();
      expect(clearCache).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(hashPassword).not.toHaveBeenCalled();
      expect(seedRolesIfEmpty).toHaveBeenCalledTimes(1);
      expect(seedRolePermissionsIfEmpty).toHaveBeenCalledTimes(1);
      expect(findIdWithRoleType).toHaveBeenCalledWith(RoleType.ADMIN);
    } finally {
      await module.close();
    }
  });
});
