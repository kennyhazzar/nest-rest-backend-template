import { NestFactory } from '@nestjs/core';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import { Logger } from '@nestjs/common';
import { loadConfiguration } from '@libs/common/configuration';
import { authServerOptions } from '@libs/contracts/auth/grpc-credentials';
import { preflightDatabase } from '@libs/database/connection';
import { AppModule } from './app.module';

async function bootstrap() {
  const snapshot = loadConfiguration('auth-service');
  const options = authServerOptions(snapshot);
  await preflightDatabase(snapshot, 'auth-service');
  const app = await NestFactory.createMicroservice<MicroserviceOptions>(AppModule.register(snapshot), {
    transport: Transport.GRPC,
    options,
    abortOnError: false,
    bufferLogs: true,
    autoFlushLogs: false,
  });
  app.enableShutdownHooks(['SIGINT', 'SIGTERM']);
  await app.listen();
  app.flushLogs();
  new Logger('AuthServiceBootstrap').log('Auth-service gRPC listening');
}
bootstrap().catch(() => {
  process.stderr.write('AUTH_SERVICE_BOOTSTRAP_FAILED\n');
  process.exit(1);
});
