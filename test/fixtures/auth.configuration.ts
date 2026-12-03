import { randomBytes } from 'node:crypto';

/** Synthetic secrets stay in memory; no production configuration or credentials are loaded. */
export function createAuthTestConfiguration(): Record<string, unknown> {
  return {
    host: { environment: 'test', origin: 'http://localhost:3000' },
    jwt: {
      access: { token: randomBytes(32).toString('hex'), jwtAlgorithm: 'HS256', expires: '15m' },
      refresh: { token: randomBytes(32).toString('hex'), jwtAlgorithm: 'HS512', expires: '7d' },
    },
    grpc: { authService: { sharedSecret: randomBytes(32).toString('hex') } },
    captcha: { hashPepper: randomBytes(32).toString('hex'), pepperId: 'fixture', storageNamespace: 'unit' },
    delivery: {
      workersEnabled: true,
      payload: { activeKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } },
    },
  };
}
