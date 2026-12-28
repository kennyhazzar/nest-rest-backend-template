import { DynamicModule, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { DrizzleModule } from './drizzle.module';
import { AuthModule } from './modules/auth/auth.module';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { RuntimeLifecycleModule } from '@libs/common/runtime-lifecycle.module';

@Module({
  imports: [DrizzleModule, AuthModule],
})
export class AppModule {
  static register(snapshot: Record<string, unknown>, lifecycle: RuntimeLifecycle): DynamicModule {
    return {
      module: AppModule,
      imports: [
        RuntimeLifecycleModule.register(lifecycle),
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
