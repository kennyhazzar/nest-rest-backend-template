import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { Worker } from 'bullmq';
import { WorkerConnections } from '@/modules/mail/infrastructure/worker-connections';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { QueueRedis } from '@/options/queue-redis';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { BullmqModuleOptions } from '@/options/bullmq.module.options';
import { MailService } from '@/modules/mail/infrastructure/services/mail.service';
import { MailProcessor } from '@/modules/mail/infrastructure/processors/mail.processor';

function command(input: Buffer) {
  let at = input.indexOf('\r\n') + 2;
  if (at < 2) return;
  const count = Number(input.toString('ascii', 1, at - 2));
  const args: string[] = [];
  for (let i = 0; i < count; i++) {
    const end = input.indexOf('\r\n', at);
    if (end < 0) return;
    const length = Number(input.toString('ascii', at + 1, end));
    if (input.length < end + length + 4) return;
    args.push(input.toString('ascii', end + 2, end + length + 2));
    at = end + length + 4;
  }
  return { args, rest: input.subarray(at) };
}

it.each(['ready', 'select', 'info', 'command', 'reconnect', 'ordinary', 'blocking'] as const)(
  'closes both real worker sockets when Redis stalls at %s',
  async (mode) => {
    const phase = Promise.withResolvers<void>();
    const sockets = new Set<Socket>();
    const commands: string[] = [];
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      let pending: Buffer = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length) {
          const request = command(pending);
          if (!request) break;
          const { args, rest } = request;
          pending = rest;
          const cmd = args[0].toLowerCase();
          commands.push(cmd);
          if (
            cmd === mode ||
            (mode === 'command' && cmd === 'ping') ||
            (mode === 'blocking' && cmd === 'bzpopmin') ||
            (mode === 'ordinary' && cmd.startsWith('eval'))
          ) {
            phase.resolve();
            continue;
          }
          if (cmd.startsWith('eval')) {
            // Empty moveStalledJobsToWait or moveToActive without a job.
            socket.write(args[2] === '11' ? '*4\r\n$-1\r\n$-1\r\n:0\r\n:0\r\n' : '*0\r\n');
            continue;
          }
          if (cmd === 'info') {
            const info = 'loading:0\r\nredis_version:7.2.0\r\n';
            socket.write('$' + info.length + '\r\n' + info + '\r\n');
          } else if (cmd !== 'quit') socket.write('+OK\r\n');
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test.loopback_port');
    const lifecycle = new RuntimeLifecycle();
    lifecycle.serve();
    const duplicate = jest.spyOn(QueueRedis.prototype, 'duplicate');
    const owner = new WorkerConnections(
      { host: '127.0.0.1', port: address.port, db: 1, disableClientInfo: true },
      lifecycle,
    );
    const worker = new Worker('mail-v2', async () => undefined, {
      connection: owner.connection,
      autorun: false,
      runRetryDelay: 250,
      drainDelay: 0.5,
    });
    worker.on('error', () => undefined);
    owner.attach(worker);
    try {
      expect(duplicate).toHaveBeenCalledTimes(1);
      const redis = duplicate.mock.contexts[0] as QueueRedis;
      const copy = duplicate.mock.results[0].value as QueueRedis;
      const ends = [redis, copy].map((client) => new Promise<void>((resolve) => client.once('end', resolve)));
      let command: Promise<unknown> | undefined;
      if (mode === 'info' || mode === 'select' || mode === 'ordinary' || mode === 'blocking') {
        void worker.run();
        await phase.promise;
      } else {
        await worker.waitUntilReady();
        expect(commands.filter((c) => c === 'select')).toHaveLength(2);
        if (mode === 'command') {
          command = redis.ping().catch(() => 'cancelled');
          await phase.promise;
        }
        if (mode === 'reconnect') {
          const reconnecting = new Promise<void>((resolve) => redis.once('reconnecting', resolve));
          redis.stream.destroy();
          await reconnecting;
        }
      }
      const result = await lifecycle.stop();
      expect(result.failed).toBe(false);
      await Promise.all(ends);
      if (command) await expect(command).resolves.toBe('cancelled');
      expect(commands).not.toContain('quit');
      for (const raw of [redis, copy]) expect(raw.stream.destroyed).toBe(true);
      expect(worker.isRunning()).toBe(false);
    } finally {
      duplicate.mockRestore();
      await lifecycle.stop();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done())));
    }
  },
  10000,
);

it.each([false, true])('registers the Nest worker once only when enabled=%s', async (enabled) => {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test.loopback_port');
  const lifecycle = new RuntimeLifecycle();
  const config = new ConfigService({
    host: { environment: 'test' },
    delivery: { workersEnabled: enabled },
    redis: { host: '127.0.0.1', port: address.port },
  });
  const duplicate = jest.spyOn(QueueRedis.prototype, 'duplicate');
  const service = { watchConsumer: jest.fn() };
  const application = await Test.createTestingModule({
    imports: [
      BullModule.forRootAsync({
        extraOptions: { manualRegistration: true },
        useFactory: () => BullmqModuleOptions(config, lifecycle),
      }),
      BullModule.registerQueue(),
    ],
    providers: [
      MailProcessor,
      { provide: RuntimeLifecycle, useValue: lifecycle },
      { provide: ConfigService, useValue: config },
      { provide: MailService, useValue: service },
    ],
  }).compile();
  try {
    await application.init();
    lifecycle.serve();
    expect(duplicate).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(service.watchConsumer).toHaveBeenCalledTimes(enabled ? 1 : 0);
    if (!enabled) expect(sockets.size).toBe(0);
  } finally {
    duplicate.mockRestore();
    const result = await lifecycle.stop(() => application.close());
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done, fail) => server.close((e) => (e ? fail(e) : done())));
    expect(result.failed).toBe(false);
  }
});
