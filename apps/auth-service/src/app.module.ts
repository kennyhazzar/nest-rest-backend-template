import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { loadConfiguration } from '@libs/common/configuration';
import { DrizzleModule } from './drizzle.module';
import { AuthModule } from './modules/auth/auth.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env', 'docker/.env'],
      load: [loadConfiguration],
    }),
    DrizzleModule,
    AuthModule,
  ],
})
export class AppModule {}
