import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { isEmail, isStrongPassword } from 'class-validator';
import { PasswordService } from '@libs/auth/password.service';
import { lockIncomingEmail } from '@libs/delivery/intent';
import { user, userRole } from '@libs/database/users.schema';
import { RoleType } from '@/enums/role-type.enum';
import type { SeedTransaction } from './seed-transaction';

/** The initial credentials must be accepted by both REST and the auth RPC. */
export function bootstrapCredentials(config: ConfigService) {
  const email = config.getOrThrow<string>('admin.email');
  const password = config.getOrThrow<string>('admin.password');
  if (typeof email !== 'string' || email.length > 100 || !isEmail(email)) throw new Error('admin.emailInvalid');
  if (
    typeof password !== 'string' ||
    password.length > 128 ||
    !isStrongPassword(password, { minLength: 8, minLowercase: 1, minUppercase: 1, minNumbers: 1, minSymbols: 1 })
  ) {
    throw new Error('admin.passwordWeak');
  }
  return { email, password };
}

@Injectable()
export class UserSeedService {
  constructor(
    private readonly config: ConfigService,
    @Inject(PasswordService) private readonly passwords: Pick<PasswordService, 'hashPassword'>,
  ) {}

  async prepare(fresh: boolean, installing = false): Promise<{ email: string; hash: string } | undefined> {
    if (!fresh) {
      if (installing && this.config.get('admin') !== undefined) throw new Error('BOOTSTRAP_ADMIN_UNEXPECTED');
      return undefined;
    }
    const { email, password } = bootstrapCredentials(this.config);
    return { email, hash: await this.passwords.hashPassword(password) };
  }

  async apply(tx: SeedTransaction, bootstrap?: { email: string; hash: string }): Promise<void> {
    const [existing] = await tx
      .select({ id: user.id })
      .from(user)
      .innerJoin(userRole, eq(userRole.id, user.roleId))
      .where(
        and(
          eq(userRole.type, RoleType.ADMIN),
          isNull(userRole.deletedAt),
          isNull(user.deletedAt),
          sql`${user.blocked} IS NOT TRUE`,
          eq(user.verified, true),
        ),
      )
      .limit(1);
    if (existing) return;
    if (!bootstrap) throw new Error('BOOTSTRAP_ADMIN_REVIEW');
    const [role] = await tx
      .select({ id: userRole.id })
      .from(userRole)
      .where(
        and(
          eq(userRole.name, 'Administrator'),
          eq(userRole.systemKey, 'role.admin'),
          eq(userRole.type, RoleType.ADMIN),
          isNull(userRole.deletedAt),
        ),
      )
      .limit(1);
    if (!role) throw new Error('BOOTSTRAP_ADMIN_ROLE_CONFLICT');
    await lockIncomingEmail(tx, bootstrap.email);
    const created = await tx
      .insert(user)
      .values({
        email: bootstrap.email,
        password: bootstrap.hash,
        roleId: role.id,
        name: 'Admin',
        surname: 'Super',
        middleName: 'User',
        verified: true,
      })
      .onConflictDoNothing()
      .returning({ id: user.id });
    if (created.length !== 1) throw new Error('BOOTSTRAP_ADMIN_EMAIL_CONFLICT');
  }
}
