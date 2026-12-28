import { Module, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UsersModule } from '../users/users.module';
import { MigrationService } from './migration.service';
import { UserSeedService } from './user-seed.service';
import { RolesSeedService } from './roles-seed.service';
import { NotificationTemplateSeedService } from './notification-template-seed.service';

@Module({
  imports: [UsersModule],
  providers: [MigrationService, UserSeedService, RolesSeedService, NotificationTemplateSeedService],
})
export class MigrationModule implements OnModuleInit {
  constructor(
    private readonly service: MigrationService,
    private readonly config: ConfigService,
  ) {}
  async onModuleInit(): Promise<void> {
    // Production reconciles the initialized catalog before Nest starts any workers.
    if (this.config.getOrThrow('host.environment') !== 'production') await this.service.migrateAndSeed();
  }
}
