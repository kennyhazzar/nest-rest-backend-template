import { Actions } from '@/enums/actions.enum';
import { Subjects } from '@/enums/subjects.enum';
import { RoleType } from '@/enums/role-type.enum';
import { CaslAbilityFactory } from '@/factories/casl-ability.factory';
import type { IRolePermission } from '../../domain/repositories/role-permission.repository';
import { RolePermissionRepository } from '../../domain/repositories/role-permission.repository';
import { PoliciesService } from './policies.service';

describe('Current permission decisions', () => {
  const findByRoleType = jest.fn();
  const service = new PoliciesService(new CaslAbilityFactory(), {
    findByRoleType,
  } as unknown as RolePermissionRepository);
  it('cannot restore permissions from a process cache after downgrade', async () => {
    findByRoleType
      .mockResolvedValueOnce([
        {
          roleType: RoleType.ADMIN,
          action: Actions.READ,
          subject: Subjects.USER_ADMIN,
          isActive: true,
        } as IRolePermission,
      ])
      .mockResolvedValueOnce([]);
    expect((await service.getAbilityForRole(RoleType.ADMIN)).can(Actions.READ, Subjects.USER_ADMIN)).toBe(true);
    expect((await service.getAbilityForRole(RoleType.ADMIN)).can(Actions.READ, Subjects.USER_ADMIN)).toBe(false);
    expect(findByRoleType).toHaveBeenCalledTimes(2);
  });
  it('propagates unavailable current permissions instead of granting cached privilege', async () => {
    findByRoleType.mockRejectedValueOnce(new Error('CONTROLLED_PERMISSION_DATABASE_FAILURE'));
    await expect(service.getAbilityForRole(RoleType.ADMIN)).rejects.toThrow('CONTROLLED_PERMISSION_DATABASE_FAILURE');
  });
});
