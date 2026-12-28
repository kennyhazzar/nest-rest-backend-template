import { createBackendAdapter } from '../../apps/backend/src/bootstrap';

describe('Fastify client IP at the trusted boundary', () => {
  it('stops at the first untrusted peer and ignores client-provided addresses beyond that hop', async () => {
    const server = createBackendAdapter(['192.0.2.10', '192.0.2.11']).getInstance();
    server.get('/client-ip', async (request) => ({ ip: request.ip }));
    const read = async (remoteAddress: string, chain: string) => {
      const response = await server.inject({
        method: 'GET',
        url: '/client-ip',
        remoteAddress,
        headers: { 'x-forwarded-for': chain, 'x-real-ip': '203.0.113.1', forwarded: 'for=203.0.113.1' },
      });
      expect(response.statusCode).toBe(200);
      return response.json<{ ip: string }>().ip;
    };
    try {
      expect(await read('198.51.100.15', '203.0.113.1, 192.0.2.11')).toBe('198.51.100.15');
      expect(await read('192.0.2.10', '203.0.113.1, 198.51.100.15, 192.0.2.11')).toBe('198.51.100.15');
      expect(await read('::ffff:192.0.2.10', '203.0.113.1, 198.51.100.12')).toBe('198.51.100.12');
    } finally {
      await server.close();
    }
  });
});
