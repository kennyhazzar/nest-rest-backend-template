import { NestApplication, NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';

import { AppModule } from './app.module';
import { configureBackendApplication, createBackendAdapter } from './bootstrap';
import { preflightDatabase } from '@libs/database/connection';
import { prepareAuthClient } from '@libs/contracts/auth/grpc-credentials';
import { reconcileInstalled } from './modules/migration/bootstrap-cli';
import { EncryptionService } from './common/crypto/encryption.service';
import { resolveRetentionPolicy } from './modules/retention/retention-policy';
import { validateBackendIO } from './options/validate-backend-io';
import { loadConfiguration, isolatedConfig } from '@libs/common/configuration';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';

async function bootstrap() {
  const snapshot = loadConfiguration('backend');
  const initialConfig = isolatedConfig(snapshot);
  prepareAuthClient(snapshot);
  if (initialConfig.get('host.environment') === 'production') {
    validateBackendIO(initialConfig);
    resolveRetentionPolicy(snapshot.retention);
    new EncryptionService(initialConfig);
    if (initialConfig.getOrThrow<number>('host.port') > 65535) throw new Error('CONFIG_FORMAT_INVALID');
  }
  const authConfiguration = resolveAuthConfiguration((key) => initialConfig.get<unknown>(key));
  await preflightDatabase(snapshot, 'backend', reconcileInstalled);
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.register(snapshot),
    createBackendAdapter(authConfiguration.trustedProxies),
    {
      abortOnError: false,
      bufferLogs: true,
      autoFlushLogs: false,
    },
  );
  await configureBackendApplication(app);

  const configService = app.get(ConfigService);
  const logger = app.get(Logger);
  const port = configService.get<number>('host.port', 3000);
  const hostname = configService.get<string>('host.hostname', 'localhost');
  const environment = configService.getOrThrow<string>('host.environment');

  await app.listen(port, hostname);
  logger.log(
    `Application is running on: "http://${hostname}:${port}/" on environment: "${environment}"`,
    NestApplication.name,
  );

  if (!configService.get<boolean>('observability.zabbix.enabled', false)) {
    logger.warn(
      'Zabbix monitoring is disabled. Backend will continue to run and write local service logs only.',
      NestApplication.name,
    );
  }
}

bootstrap().catch(() => {
  process.stderr.write('BACKEND_BOOTSTRAP_FAILED\n');
  process.exit(1);
});
