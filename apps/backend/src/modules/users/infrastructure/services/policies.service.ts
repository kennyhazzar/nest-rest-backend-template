import { Injectable } from '@nestjs/common';
import { RoleType } from '@/enums/role-type.enum';
import { Actions } from '@/enums/actions.enum';
import { Subjects } from '@/enums/subjects.enum';
import { AppAbility, CaslAbilityFactory } from '../../../../factories/casl-ability.factory';
import { RolePermissionRepository } from '../../domain/repositories/role-permission.repository';

@Injectable()
export class PoliciesService {
  constructor(
    private readonly caslAbilityFactory: CaslAbilityFactory,
    private readonly rolePermissionRepository: RolePermissionRepository,
  ) {}

  async getAbilityForRole(roleType: RoleType): Promise<AppAbility> {
    const permissions = await this.rolePermissionRepository.findByRoleType(roleType);
    return this.caslAbilityFactory.createForRolePermissions(permissions);
  }

  hasPermission = (roleType: RoleType, action: Actions, subject: Subjects[] | Subjects): Promise<boolean> =>
    this.rolePermissionRepository.hasPermission(roleType, action, subject);
}
