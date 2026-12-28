import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTestApp, TestApp } from '../setup/app';

describe('Health endpoints (E2E)', () => {
  let testApp: TestApp;

  beforeAll(async () => {
    testApp = await getTestApp();
  });

  afterAll(async () => {
    await testApp?.close();
  });

  it('GET /api/v1/health/live → 200', async () => {
    const res = await testApp.request.get('/api/v1/health/live').expect(200);
    expect(res.body).toMatchObject({
      data: { status: 'ok', timestamp: expect.any(String), uptime: expect.any(Number) },
    });
  });

  it('GET /api/v1/health/ready → 200 (database reachable)', async () => {
    const res = await testApp.request.get('/api/v1/health/ready').expect(200);
    expect(res.body).toMatchObject({ data: { status: 'ok', details: { database: { status: 'up' } } } });
  });

  it('GET /api/v1/health → 200 full check', async () => {
    const res = await testApp.request.get('/api/v1/health').expect(200);
    expect(res.body).toMatchObject({ data: { status: 'ok' } });
  });

  it('responds with JSON content-type', async () => {
    const res = await testApp.request.get('/api/v1/health/live');
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });

  it('protected route without token → 401', async () => {
    await testApp.request.get('/api/v1/users').expect(401);
  });

  it('classifies each registered operation in the ingress allowlist', () => {
    const policy = readFileSync(join(process.cwd(), 'docs/ingress.md'), 'utf8');
    const expected = [...policy.matchAll(/^\| +(client|management|probe) +\| +([A-Z]+) +\| +`([^`]+)` +\|$/gm)].map(
      ([, zone, verb, path]) => {
        const group = path.split('/')[3];
        if (group === 'health') expect(zone).toBe('probe');
        else if (
          ['admin', 'user-roles'].includes(group) ||
          (group === 'users' && !path.startsWith('/api/v1/users/me/'))
        )
          expect(zone).toBe('management');
        else expect(zone).toBe('client');
        return verb + ' ' + path;
      },
    );
    expect(expected).toHaveLength(53);
    // The local profile adds two wildcard plugins and Swagger. Account for them explicitly to catch unversioned routes.
    const local = [
      'OPTIONS *',
      'GET /*',
      ...[
        '',
        '/',
        '/*',
        '/index.html',
        '/LICENSE',
        '/swagger-ui-init.js',
        '/docs/swagger-ui-init.js',
        '/docs/*',
        '-json',
        '-yaml',
      ].map((suffix) => 'GET /api/docs' + suffix),
    ];
    const routes = [...testApp.routes];
    expect(routes.filter((route) => !route.startsWith('HEAD ')).sort()).toEqual([...expected, ...local].sort());
    for (const route of routes.filter((item) => item.startsWith('HEAD ')))
      expect(testApp.routes.has(route.replace(/^HEAD /, 'GET '))).toBe(true);
  });
});
