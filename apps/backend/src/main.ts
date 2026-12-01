import { NestApplication, NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';

import { AppModule } from './app.module';
import { configureBackendApplication, createBackendAdapter } from './bootstrap';
import { loadConfiguration } from '@libs/common/configuration';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';

void (async () => {
  const initialConfig = new ConfigService(loadConfiguration());
  const authConfiguration = resolveAuthConfiguration((key) => initialConfig.get<unknown>(key));
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    createBackendAdapter(authConfiguration.trustedProxies),
    {
      bufferLogs: false,
      autoFlushLogs: true,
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
})();
