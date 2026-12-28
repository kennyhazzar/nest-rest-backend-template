import { DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { ScheduleModule } from '@nestjs/schedule';

import { LoggerModuleOptions, BullmqModuleOptions, ThrottlerOptions } from './options';

import { DrizzleModule } from './common/drizzle';
import { CryptoModule } from './common/crypto/crypto.module';
import { UsersModule } from './modules/users/users.module';
import { MigrationModule } from './modules/migration/migration.module';
import { FileModule } from './modules/file/file.module';
import { NotificationModule } from './modules/notification/notification.module';
import { HealthModule } from './modules/health/health.module';
import { MailModule } from './modules/mail/mail.module';
import { AdminModule } from './modules/admin/admin.module';
import { RetentionModule } from './modules/retention/retention.module';
import { CaptchaModule } from './modules/captcha/captcha.module';
import { I18nModule } from './i18n';
import { CsrfGuard } from './guards/csrf.guard';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { RuntimeLifecycleModule } from '@libs/common/runtime-lifecycle.module';
import { isolatedConfig } from '@libs/common/configuration';

@Module({
  imports: [
    I18nModule,

    DrizzleModule,

    CryptoModule,

    BullModule.forRootAsync({
      extraOptions: { manualRegistration: true },
      useFactory: BullmqModuleOptions,
      inject: [ConfigService, RuntimeLifecycle],
    }),

    ScheduleModule.forRoot(),

    ThrottlerModule.forRootAsync({ useFactory: ThrottlerOptions, inject: [ConfigService, RuntimeLifecycle] }),

    UsersModule,

    FileModule,

    NotificationModule,

    HealthModule,

    MigrationModule,

    MailModule,

    AdminModule,

    CaptchaModule,
    RetentionModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: CsrfGuard,
    },
  ],
})
export class AppModule {
  static register(snapshot: Record<string, unknown>, lifecycle: RuntimeLifecycle): DynamicModule {
    return {
      module: AppModule,
      imports: [
        RuntimeLifecycleModule.register(lifecycle),
        ...(isolatedConfig(snapshot).get('host.environment') === 'production'
          ? []
          : [LoggerModule.forRootAsync({ useFactory: LoggerModuleOptions, inject: [ConfigService] })]),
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
