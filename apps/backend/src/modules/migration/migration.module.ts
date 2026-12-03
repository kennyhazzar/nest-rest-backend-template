import { Module, OnModuleInit } from '@nestjs/common';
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
  constructor(private readonly service: MigrationService) {}
  async onModuleInit(): Promise<void> {
    await this.service.migrateAndSeed();
  }
}
