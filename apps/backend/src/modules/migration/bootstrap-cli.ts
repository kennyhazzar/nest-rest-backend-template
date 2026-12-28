import type { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { hashArgon2Password } from '@libs/auth/argon2-hash';
import { isolatedConfig } from '@libs/common/configuration';
import { readProfile } from '@libs/common/runtime-profile.cjs';
import { bootstrapDatabase } from '@libs/database/connection';
import * as schema from '@/common/drizzle/schema';
import { MigrationService } from './migration.service';
import { bootstrapCredentials, UserSeedService } from './user-seed.service';
import { RolesSeedService } from './roles-seed.service';
import { NotificationTemplateSeedService } from './notification-template-seed.service';

function seedService(client: Client, snapshot: Record<string, unknown>) {
  return new MigrationService(
    drizzle(client, { schema }),
    new UserSeedService(isolatedConfig(snapshot), { hashPassword: hashArgon2Password }),
    new RolesSeedService(),
    new NotificationTemplateSeedService(),
  );
}

export async function reconcileInstalled(client: Client): Promise<void> {
  await seedService(client, {}).migrateAndSeed('restart');
}

async function main() {
  if (process.argv.length !== 2) throw new Error('BOOTSTRAP_USAGE');
  const snapshot = readProfile('bootstrap');
  if (snapshot.admin !== undefined) bootstrapCredentials(isolatedConfig(snapshot));
  await bootstrapDatabase(snapshot, (client) => seedService(client, snapshot).migrateAndSeed('install'));
}

if (require.main === module)
  main().catch(() => {
    process.stderr.write('BOOTSTRAP_FAILED\n');
    process.exitCode = 1;
  });
