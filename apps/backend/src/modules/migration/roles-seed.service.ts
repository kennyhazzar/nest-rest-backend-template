import { Injectable } from '@nestjs/common';
import { and, eq, or } from 'drizzle-orm';

import { rolePermission, userRole } from '@libs/database/users.schema';
import { rolePermissionsConfig, rolesConfig } from './configs/roles.config';
import type { SeedTransaction } from './seed-transaction';

@Injectable()
export class RolesSeedService {
  async apply(tx: SeedTransaction, fresh: boolean): Promise<void> {
    for (const role of rolesConfig) {
      const systemKey = 'role.' + role.type;
      await tx
        .insert(userRole)
        .values({ ...role, systemKey })
        .onConflictDoNothing();
      const matches = await tx
        .select({ type: userRole.type, systemKey: userRole.systemKey })
        .from(userRole)
        .where(or(eq(userRole.name, role.name), eq(userRole.systemKey, systemKey)));
      if (
        matches.length !== 1 ||
        matches[0].type !== String(role.type) ||
        (matches[0].systemKey !== null && matches[0].systemKey !== systemKey)
      ) {
        throw new Error('SEED_ROLE_IDENTITY_CONFLICT');
      }
    }

    for (const { roleType, permissions } of rolePermissionsConfig) {
      for (const item of permissions) {
        const { action, subject } = item;
        const systemKey = ['grant', roleType, action, subject].join('.');
        await tx
          .insert(rolePermission)
          .values({ ...item, roleType, systemKey, isActive: fresh })
          .onConflictDoNothing();
        const matches = await tx
          .select({
            roleType: rolePermission.roleType,
            action: rolePermission.action,
            subject: rolePermission.subject,
            systemKey: rolePermission.systemKey,
          })
          .from(rolePermission)
          .where(
            or(
              eq(rolePermission.systemKey, systemKey),
              and(
                eq(rolePermission.roleType, roleType),
                eq(rolePermission.action, action),
                eq(rolePermission.subject, subject),
              ),
            ),
          );
        const row = matches[0];
        if (
          matches.length !== 1 ||
          row.roleType !== String(roleType) ||
          row.action !== String(action) ||
          row.subject !== String(subject) ||
          (row.systemKey !== null && row.systemKey !== systemKey)
        ) {
          throw new Error('SEED_PERMISSION_IDENTITY_CONFLICT');
        }
      }
    }
  }
}
