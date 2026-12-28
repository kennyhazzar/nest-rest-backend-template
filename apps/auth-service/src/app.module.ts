import { DynamicModule, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { DrizzleModule } from './drizzle.module';
import { AuthModule } from './modules/auth/auth.module';

@Module({
  imports: [DrizzleModule, AuthModule],
})
export class AppModule {
  static register(snapshot: Record<string, unknown>): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          skipProcessEnv: true,
          load: [() => snapshot],
        }),
      ],
    };
  }
}
