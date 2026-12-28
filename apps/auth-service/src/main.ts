import type { MicroserviceOptions } from '@nestjs/microservices';
import { runService } from '@libs/common/runtime-process';

void runService('auth-service', async (lifecycle, telemetry, own) => {
  const { NestFactory } = await import('@nestjs/core');
  const { Transport } = await import('@nestjs/microservices');
  const { loadConfiguration, isolatedConfig } = await import('../../../libs/common/configuration');
  const snapshot = loadConfiguration('auth-service');
  const environment = isolatedConfig(snapshot).getOrThrow<string>('host.environment');
  telemetry.configure(environment);
  const { authServerOptions } = await import('../../../libs/contracts/auth/grpc-credentials');
  const { preflightDatabase } = await import('../../../libs/database/connection');
  const options = authServerOptions(snapshot, lifecycle);
  await preflightDatabase(snapshot, 'auth-service', lifecycle.drainingSignal);
  const { AppModule } = await import('./app.module');
  lifecycle.drainingSignal.throwIfAborted();
  const app = await NestFactory.createMicroservice<MicroserviceOptions>(AppModule.register(snapshot, lifecycle), {
    transport: Transport.GRPC,
    options,
    abortOnError: false,
    ...(environment === 'production' ? { logger: telemetry } : { bufferLogs: true, autoFlushLogs: false }),
  });
  own(() => app.close());
  lifecycle.drainingSignal.throwIfAborted();
  await app.listen();
  if (environment !== 'production') app.flushLogs();
});
