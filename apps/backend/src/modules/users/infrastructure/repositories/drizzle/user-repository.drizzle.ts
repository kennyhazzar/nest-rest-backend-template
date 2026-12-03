import { lockIncomingEmail, purgeRecoveryPayloads, recordNotification } from '@libs/delivery/intent';
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, eq, inArray, isNull, sql, SQL } from 'drizzle-orm';

import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import * as schema from '@/common/drizzle/schema';
import { user as userTable, userRole as userRoleTable } from '@/common/drizzle/schema';
import { Gender } from '@/enums/gender.enum';
import { Theme } from '@/enums/theme.enum';
import { RoleType } from '@/enums/role-type.enum';
import { IdType } from '@/interfaces/id.type';
import { NotificationChannel } from '@/modules/notification/domain/enums';
import { UserRepository } from '../../../domain/repositories/user.repository';
import {
  UserFilter,
  UserFindOneOptions,
  UserUpdatePayload,
  UpdateAffected,
} from '../../../domain/repositories/user.filter';
import { User, Users } from '../../../domain/entities';
import { IUserRole } from '../../../domain/interfaces';

type UserRow = typeof userTable.$inferSelect;
type UserRoleRow = typeof userRoleTable.$inferSelect;
type Transaction = Parameters<Parameters<NodePgDatabase<typeof schema>['transaction']>[0]>[0];

@Injectable()
export class UserRepositoryDrizzle extends UserRepository {
  constructor(
    @Inject(DRIZZLE_CONNECTION)
    private readonly db: NodePgDatabase<typeof schema>,
  ) {
    super();
  }

  private toRole(row: UserRoleRow): IUserRole {
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? undefined,
      type: row.type as RoleType,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      deletedAt: row.deletedAt,
    };
  }

  private toUser(row: UserRow, roleRow?: UserRoleRow | null): User {
    const u = new User();
    u.id = row.id;
    u.email = row.email;
    u.forgotConfirmKey = row.forgotConfirmKey ?? null;
    u.emailConfirmKey = row.emailConfirmKey ?? null;
    u.verified = row.verified ?? false;
    u.password = row.password ?? undefined;
    u.name = row.name;
    u.surname = row.surname;
    u.middleName = row.middleName ?? undefined;
    u.phone = row.phone ?? undefined;
    u.roleId = row.roleId;
    u.gender = (row.gender ?? 'male') as Gender;
    u.birthday = row.birthday ?? undefined;
    u.blocked = row.blocked ?? false;
    u.failedLoginAttempts = row.failedLoginAttempts ?? 0;
    u.failedLoginWindowStartedAt = row.failedLoginWindowStartedAt ?? null;
    u.lockedUntil = row.lockedUntil ?? null;
    u.tokenVersion = row.tokenVersion ?? 1;
    u.country = row.country ?? 'RU';
    u.language = row.language ?? 'ru';
    u.locale = row.locale ?? 'ru_RU';
    u.theme = (row.theme ?? 'light') as Theme;
    u.notificationChannels = (row.notificationChannels as NotificationChannel[] | null) ?? null;
    u.createdAt = row.createdAt;
    u.updatedAt = row.updatedAt;
    u.deletedAt = row.deletedAt;
    if (roleRow) u.role = this.toRole(roleRow);
    return u;
  }

  private buildWhere(filter?: UserFilter): SQL | undefined {
    const conditions: SQL[] = [];
    if (!filter?.includeDeleted) conditions.push(isNull(userTable.deletedAt));
    if (filter?.email) conditions.push(eq(userTable.email, filter.email));
    if (filter?.roleId) conditions.push(eq(userTable.roleId, filter.roleId));
    if (filter?.ids?.length) conditions.push(inArray(userTable.id, filter.ids));
    if (filter?.blocked !== undefined) conditions.push(eq(userTable.blocked, filter.blocked));
    if (filter?.verified !== undefined) conditions.push(eq(userTable.verified, filter.verified));
    return conditions.length ? and(...conditions) : undefined;
  }

  async find(filter?: UserFilter): Promise<Users> {
    const where = this.buildWhere(filter);

    const baseQuery = this.db
      .select({ user: userTable, role: userRoleTable })
      .from(userTable)
      .leftJoin(userRoleTable, eq(userTable.roleId, userRoleTable.id))
      .where(where);

    const rows = await (filter?.limit !== undefined
      ? baseQuery.limit(filter.limit).offset(filter.offset ?? 0)
      : baseQuery);

    const [{ count }] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(userTable)
      .where(where);

    const users = new Users();
    users.push(...rows.map((r) => this.toUser(r.user, r.role)));
    users.totalCount = count;
    return users;
  }

  async findOne(filter: UserFilter, options?: UserFindOneOptions): Promise<User | null> {
    const conditions: SQL[] = [];
    if (!options?.includeDeleted) conditions.push(isNull(userTable.deletedAt));
    if (filter.email) conditions.push(eq(userTable.email, filter.email));
    if (filter.roleId) conditions.push(eq(userTable.roleId, filter.roleId));

    const rows = await this.db
      .select({ user: userTable, role: userRoleTable })
      .from(userTable)
      .leftJoin(userRoleTable, eq(userTable.roleId, userRoleTable.id))
      .where(and(...conditions))
      .limit(1);

    return rows[0] ? this.toUser(rows[0].user, rows[0].role) : null;
  }

  async findById(id: string, options?: UserFindOneOptions): Promise<User | null> {
    const conditions: SQL[] = [eq(userTable.id, id)];
    if (!options?.includeDeleted) conditions.push(isNull(userTable.deletedAt));

    const rows = await this.db
      .select({ user: userTable, role: userRoleTable })
      .from(userTable)
      .leftJoin(userRoleTable, eq(userTable.roleId, userRoleTable.id))
      .where(and(...conditions))
      .limit(1);

    return rows[0] ? this.toUser(rows[0].user, rows[0].role) : null;
  }

  async findByIds(ids: string[]): Promise<Users> {
    const rows = await this.db
      .select({ user: userTable, role: userRoleTable })
      .from(userTable)
      .leftJoin(userRoleTable, eq(userTable.roleId, userRoleTable.id))
      .where(and(inArray(userTable.id, ids), isNull(userTable.deletedAt)));

    const users = new Users();
    users.push(...rows.map((r) => this.toUser(r.user, r.role)));
    users.totalCount = users.length;
    return users;
  }

  async findByEmail(email: string, options?: UserFindOneOptions): Promise<User | null> {
    const conditions: SQL[] = [eq(userTable.email, email)];
    if (!options?.includeDeleted) conditions.push(isNull(userTable.deletedAt));
    const where = and(...conditions);

    if (options?.includePassword) {
      const rows = await this.db
        .select({ user: userTable, role: userRoleTable })
        .from(userTable)
        .leftJoin(userRoleTable, eq(userTable.roleId, userRoleTable.id))
        .where(where)
        .limit(1);
      return rows[0] ? this.toUser(rows[0].user, rows[0].role) : null;
    }

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password: _pw, ...userWithoutPassword } = userTable;
    const rows = await this.db
      .select({ user: userWithoutPassword, role: userRoleTable })
      .from(userTable)
      .leftJoin(userRoleTable, eq(userTable.roleId, userRoleTable.id))
      .where(where)
      .limit(1);

    return rows[0] ? this.toUser(rows[0].user, rows[0].role) : null;
  }

  async create(domainUser: User, options?: { welcome: true }): Promise<User> {
    return this.db.transaction(async (tx) => {
      await lockIncomingEmail(tx, domainUser.email);
      const [inserted] = await tx
        .insert(userTable)
        .values({
          id: domainUser.id,
          email: domainUser.email,
          forgotConfirmKey: domainUser.forgotConfirmKey,
          emailConfirmKey: domainUser.emailConfirmKey,
          verified: domainUser.verified,
          password: domainUser.password,
          name: domainUser.name,
          surname: domainUser.surname,
          middleName: domainUser.middleName,
          phone: domainUser.phone,
          roleId: domainUser.roleId,
          gender: domainUser.gender as UserRow['gender'],
          birthday: domainUser.birthday,
          blocked: domainUser.blocked,
          failedLoginAttempts: domainUser.failedLoginAttempts,
          failedLoginWindowStartedAt: domainUser.failedLoginWindowStartedAt,
          lockedUntil: domainUser.lockedUntil,
          tokenVersion: domainUser.tokenVersion,
          country: domainUser.country,
          language: domainUser.language,
          locale: domainUser.locale,
          notificationChannels: domainUser.notificationChannels,
          theme: domainUser.theme as UserRow['theme'],
        })
        .returning();

      if (!inserted) throw new BadRequestException('user.failedToSave');

      if (options?.welcome)
        await recordNotification(
          tx,
          {
            userId: inserted.id,
            operationId: inserted.id,
            title: 'Welcome!',
            content: 'Your account has been created.',
            type: 'SUCCESS',
          },
          'welcome',
        );
      const [role] = inserted.roleId
        ? await tx.select().from(userRoleTable).where(eq(userRoleTable.id, inserted.roleId))
        : [];
      return this.toUser(inserted, role);
    });
  }

  async findActiveSessionUser(userId: IdType, sessionId: string): Promise<User | null> {
    const [row] = await this.db
      .select({ user: userTable, role: userRoleTable })
      .from(userTable)
      .innerJoin(userRoleTable, eq(userTable.roleId, userRoleTable.id))
      .innerJoin(
        schema.authSession,
        and(eq(schema.authSession.userId, userTable.id), eq(schema.authSession.id, sessionId)),
      )
      .where(
        and(
          eq(userTable.id, userId),
          isNull(userTable.deletedAt),
          eq(userTable.blocked, false),
          eq(userTable.verified, true),
          isNull(userRoleTable.deletedAt),
          isNull(schema.authSession.revokedAt),
          eq(schema.authSession.tokenVersion, userTable.tokenVersion),
          sql`${schema.authSession.expiresAt} > now()`,
        ),
      )
      .limit(1);
    return row ? this.toUser(row.user, row.role) : null;
  }

  async update(userId: IdType, update: UserUpdatePayload): Promise<UpdateAffected> {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { role: _role, ...scalarUpdate } = update as UserUpdatePayload & { role?: unknown };

    if (scalarUpdate.tokenVersion !== undefined) throw new BadRequestException('user.auth.credentialStateImmutable');
    return this.db.transaction(async (tx) => {
      if (scalarUpdate.email !== undefined) await lockIncomingEmail(tx, scalarUpdate.email);
      const [current] = await tx
        .select()
        .from(userTable)
        .where(and(eq(userTable.id, userId), isNull(userTable.deletedAt)))
        .for('update');
      if (!current) throw new NotFoundException('user.notFound');
      const securityChanged = (['roleId', 'blocked', 'verified', 'password', 'email'] as const).some(
        (key) => scalarUpdate[key] !== undefined && scalarUpdate[key] !== current[key],
      );
      await tx
        .update(userTable)
        .set({
          ...(scalarUpdate as Partial<typeof userTable.$inferInsert>),
          ...(securityChanged ? { tokenVersion: sql`${userTable.tokenVersion} + 1` } : {}),
          updatedAt: new Date(),
        })
        .where(eq(userTable.id, userId));
      if (securityChanged) await this.revokeSecurityState(tx, userId);
      return { affected: 1 };
    });
  }

  async incrementTokenVersion(userId: IdType): Promise<number> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(userTable)
        .set({ tokenVersion: sql`${userTable.tokenVersion} + 1` })
        .where(and(eq(userTable.id, userId), isNull(userTable.deletedAt)))
        .returning({ tokenVersion: userTable.tokenVersion });
      if (!row) throw new NotFoundException('user.notFound');
      await this.revokeSecurityState(tx, userId);
      return row.tokenVersion;
    });
  }

  async delete(id: IdType): Promise<UpdateAffected> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .update(userTable)
        .set({ deletedAt: new Date(), tokenVersion: sql`${userTable.tokenVersion} + 1` })
        .where(and(eq(userTable.id, id), isNull(userTable.deletedAt)))
        .returning({ id: userTable.id });
      if (rows.length) await this.revokeSecurityState(tx, id);
      return { affected: rows.length };
    });
  }

  private async revokeSecurityState(tx: Transaction, userId: string): Promise<void> {
    const now = new Date();
    await tx
      .update(schema.authSession)
      .set({ revokedAt: now })
      .where(and(eq(schema.authSession.userId, userId), isNull(schema.authSession.revokedAt)));
    await tx.update(schema.refresh).set({ isRevoked: true }).where(eq(schema.refresh.userId, userId));
    await tx
      .update(schema.passwordResetToken)
      .set({ revokedAt: now })
      .where(and(eq(schema.passwordResetToken.userId, userId), isNull(schema.passwordResetToken.revokedAt)));
    await purgeRecoveryPayloads(tx, userId);
  }

  async existsByEmail(email: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: userTable.id })
      .from(userTable)
      .where(and(eq(userTable.email, email), isNull(userTable.deletedAt)))
      .limit(1);

    return rows.length > 0;
  }

  async countByRoleAccess(roleType: RoleType = RoleType.ADMIN): Promise<number> {
    const [{ count }] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(userTable)
      .leftJoin(userRoleTable, eq(userTable.roleId, userRoleTable.id))
      .where(and(eq(userRoleTable.type, roleType as UserRoleRow['type']), isNull(userTable.deletedAt)));

    return count ?? 0;
  }

  async findIdWithRoleType(roleType: RoleType = RoleType.ADMIN): Promise<IdType | null> {
    const rows = await this.db
      .select({ id: userTable.id })
      .from(userTable)
      .leftJoin(userRoleTable, eq(userTable.roleId, userRoleTable.id))
      .where(and(eq(userRoleTable.type, roleType as UserRoleRow['type']), isNull(userTable.deletedAt)))
      .limit(1);

    return rows[0]?.id ?? null;
  }
}
