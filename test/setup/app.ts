import { Test } from '@nestjs/testing';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import * as supertest from 'supertest';
import type { Pool } from 'pg';
import { ConfigService } from '@nestjs/config';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';

import { configureBackendApplication, createBackendAdapter } from '../../apps/backend/src/bootstrap';
import { DRIZZLE_CONNECTION } from '../../apps/backend/src/common/drizzle/drizzle.provider';
import { assertTestDatabaseOwned } from './database';

export interface TestApp {
  app: NestFastifyApplication;
  request: ReturnType<typeof supertest.agent>;
  close: () => Promise<void>;
}

let cached: TestApp | null = null;

/** Boot the production HTTP pipeline against runner-owned disposable infrastructure. */
export async function getTestApp(): Promise<TestApp> {
  if (cached) return cached;

  await assertTestDatabaseOwned();
  // Delay AppModule/config evaluation until the test infrastructure has been verified.
  const { AppModule } = await import('../../apps/backend/src/app.module');
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const configService = module.get(ConfigService);
  const authConfiguration = resolveAuthConfiguration((key) => configService.get<unknown>(key));
  const app = module.createNestApplication<NestFastifyApplication>(
    createBackendAdapter(authConfiguration.trustedProxies),
    {
      bufferLogs: false,
      autoFlushLogs: true,
    },
  );
  // The production pool has no lifecycle owner yet (M5). The disposable fixture
  // must explicitly release its own pool rather than forcing Jest to exit.
  const database = app.get<{ $client: Pool }>(DRIZZLE_CONNECTION);

  async function close(): Promise<void> {
    try {
      await app.close();
    } finally {
      await database.$client.end();
      cached = null;
    }
  }

  try {
    await configureBackendApplication(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  } catch (error) {
    await close();
    throw error;
  }

  const testApp: TestApp = {
    app,
    request: supertest.agent(app.getHttpServer()),
    close,
  };

  cached = testApp;
  return testApp;
}
