import { createServer, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { MailQueuePublisher } from '@/modules/mail/infrastructure/mail-queue-publisher';

describe('Redis publisher ownership', () => {
  it('interrupts a stalled Redis handshake and closes concurrent pending commands within the lease', async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise<void>((ok, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', ok);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test.loopback_port');
    const q = new MailQueuePublisher(
      new ConfigService({ host: { environment: 'test' }, redis: { host: '127.0.0.1', port: address.port } }),
    );
    try {
      const result = await Promise.allSettled([
        q.add('submit', { v: 1, eventId: randomUUID(), generation: 1 }, {}),
        q.getJobState('missing'),
      ]);
      expect(result.map((item) => item.status)).toEqual(['rejected', 'rejected']);
      await q.onApplicationShutdown();
      await expect(q.getJobState('missing')).rejects.toThrow('delivery.publisher_stopped');
    } finally {
      await q.onApplicationShutdown();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((ok, fail) => server.close((e) => (e ? fail(e) : ok())));
    }
  }, 15000);
});
