import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { runService } from '@libs/common/runtime-process';

void runService('backend', async (lifecycle, telemetry, own) => {
  const { NestFactory } = await import('@nestjs/core');
  const { loadConfiguration, isolatedConfig } = await import('../../../libs/common/configuration');
  const snapshot = loadConfiguration('backend');
  const config = isolatedConfig(snapshot);
  const environment = config.getOrThrow<string>('host.environment');
  const production = environment === 'production';
  telemetry.configure(environment, config.get<string>('log.level'));
  const { prepareAuthClient, authDeadlineMs } = await import('../../../libs/contracts/auth/grpc-credentials');
  const { resolveAuthConfiguration } = await import('../../../libs/auth/auth-configuration');
  const { preflightDatabase } = await import('../../../libs/database/connection');
  const { reconcileInstalled } = await import('./modules/migration/bootstrap-cli');
  prepareAuthClient(snapshot);
  if (production) {
    const { validateBackendIO } = await import('./options/validate-backend-io');
    const { resolveRetentionPolicy } = await import('./modules/retention/retention-policy');
    const { EncryptionService } = await import('./common/crypto/encryption.service');
    validateBackendIO(config);
    resolveRetentionPolicy(snapshot.retention);
    new EncryptionService(config);
    if (config.getOrThrow<number>('host.port') > 65535) throw new Error('CONFIG_FORMAT_INVALID');
  }
  lifecycle.drainingSignal.throwIfAborted();
  lifecycle.configure(
    config.get<number>('mailer.sendTimeoutMs', 10000),
    authDeadlineMs(config.get('grpc.authService.deadlineMs')),
  );
  const auth = resolveAuthConfiguration((key) => config.get<unknown>(key));
  await preflightDatabase(snapshot, 'backend', reconcileInstalled, lifecycle.drainingSignal);
  const { AppModule } = await import('./app.module');
  const { configureBackendApplication, createBackendAdapter } = await import('./bootstrap');
  lifecycle.drainingSignal.throwIfAborted();
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.register(snapshot, lifecycle),
    createBackendAdapter(auth.trustedProxies),
    {
      abortOnError: false,
      ...(production ? { logger: telemetry } : { bufferLogs: true, autoFlushLogs: false }),
    },
  );
  own(() => app.close());
  lifecycle.drainingSignal.throwIfAborted();
  await configureBackendApplication(app);
  lifecycle.drainingSignal.throwIfAborted();
  await app.listen(config.get<number>('host.port', 3000), config.get<string>('host.hostname', 'localhost'));
});
