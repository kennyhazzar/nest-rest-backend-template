import { Test } from '@nestjs/testing';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import * as supertest from 'supertest';
import { loadConfiguration } from '@libs/common/configuration';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { ConfigService } from '@nestjs/config';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';

import { configureBackendApplication, createBackendAdapter } from '../../apps/backend/src/bootstrap';
import { assertTestDatabaseOwned } from './database';

export interface TestApp {
  app: NestFastifyApplication;
  routes: ReadonlySet<string>;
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
  const lifecycle = new RuntimeLifecycle();
  const module = await Test.createTestingModule({
    imports: [AppModule.register(loadConfiguration('backend'), lifecycle)],
  }).compile();
  const configService = module.get(ConfigService);
  const authConfiguration = resolveAuthConfiguration((key) => configService.get<unknown>(key));
  const app = module.createNestApplication<NestFastifyApplication>(
    createBackendAdapter(authConfiguration.trustedProxies),
    {
      bufferLogs: false,
      autoFlushLogs: true,
    },
  );
  async function close(): Promise<void> {
    try {
      const result = await lifecycle.stop(() => app.close());
      if (result.failed) throw new Error('E2E_SHUTDOWN_FAILED');
    } finally {
      cached = null;
    }
  }

  const routes = new Set<string>();
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRoute', ({ method, url }) => {
      for (const verb of Array.isArray(method) ? method : [method]) routes.add(verb + ' ' + url);
    });
  try {
    await configureBackendApplication(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    lifecycle.serve();
  } catch (error) {
    await close();
    throw error;
  }

  const testApp: TestApp = {
    app,
    routes,
    request: supertest.agent(app.getHttpServer()),
    close,
  };

  cached = testApp;
  return testApp;
}
