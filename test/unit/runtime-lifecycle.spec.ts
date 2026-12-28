import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { installAdmission } from '@/common/http-admission';

describe('service process ownership', () => {
  afterEach(() => {
    jest.useRealTimers();
  });
  it('uses one monotonic budget and never reopens a draining startup', async () => {
    const owner = new RuntimeLifecycle();
    expect(owner.accepting).toBe(false);
    expect(owner.budgetMs).toBe(25000);
    expect(() => owner.configure(NaN, 1000)).toThrow('RUNTIME_BUDGET_INVALID');
    owner.configure(120000, 5000);
    expect(owner.budgetMs).toBe(135000);
    const serve = jest.fn();
    const drain = jest.fn();
    const close = jest.fn();
    owner.onServing(serve);
    owner.onDrain(drain);
    const result = owner.stop(close);
    expect(owner.drainingSignal.aborted).toBe(true);
    owner.onDrain(drain);
    expect(owner.serve()).toBe(false);
    expect(owner.stop()).toBe(result);
    expect(drain).toHaveBeenCalledTimes(2);
    expect(serve).not.toHaveBeenCalled();
    await expect(result).resolves.toEqual({ failed: false, timedOut: false, activeCount: 0 });
    expect(close).toHaveBeenCalledTimes(1);
    await expect(owner.track('late', async () => 1)).rejects.toThrow('RUNTIME_CLOSING');
  });
  it('waits for detached work started by a live command and refuses a late root', async () => {
    const owner = new RuntimeLifecycle();
    const gate = Promise.withResolvers<void>();
    const child = Promise.withResolvers<void>();
    const close = jest.fn();
    owner.serve();
    const command = owner.track('rpc', async () => {
      await gate.promise;
      void owner.track('audit', () => child.promise);
    });
    const stopping = owner.stop(close);
    await expect(owner.track('new', async () => 1)).rejects.toThrow('RUNTIME_CLOSING');
    gate.resolve();
    await command;
    expect(owner.activeCount).toBe(1);
    expect(close).not.toHaveBeenCalled();
    child.resolve();
    await expect(stopping).resolves.toMatchObject({ failed: false });
    expect(close).toHaveBeenCalledTimes(1);
  });
  it('cancels the owned I/O at D, forces at S and never reports a forced command as success', async () => {
    jest.useFakeTimers();
    const owner = new RuntimeLifecycle();
    const gate = Promise.withResolvers<void>();
    owner.configure(10000, 5000);
    owner.serve();
    const onForce = jest.fn(() => gate.resolve());
    owner.onForce(onForce);
    const command = owner.track('mail', () => gate.promise);
    const stop = owner.stop();
    await jest.advanceTimersByTimeAsync(14999);
    expect(owner.remaining()).toBe(1);
    expect(owner.signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(owner.signal.aborted).toBe(true);
    expect(onForce).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(5000);
    await command;
    expect(onForce).toHaveBeenCalledTimes(1);
    await expect(stop).resolves.toMatchObject({ failed: true, timedOut: true });
  });
  it('preserves failed hooks and bounds a stuck close within the original deadline', async () => {
    jest.useFakeTimers();
    const owner = new RuntimeLifecycle();
    const force = jest.fn();
    owner.onDrain(() => {
      throw Error();
    });
    owner.onForce(force);
    owner.onClose(async () => {
      throw Error();
    });
    owner.onClose(() => new Promise<void>(() => undefined));
    const close = jest.fn(() => new Promise<void>(() => undefined));
    const result = owner.stop(close);
    await jest.advanceTimersByTimeAsync(24001);
    expect(close).toHaveBeenCalledTimes(1);
    expect(force).toHaveBeenCalledTimes(1);
    await expect(result).resolves.toMatchObject({ failed: true, timedOut: true });
  });
  it('tracks a Fastify handler separately from its early reply and gates exact routes', async () => {
    const owner = new RuntimeLifecycle();
    const adapter = new FastifyAdapter();
    installAdmission({ getHttpAdapter: () => adapter } as unknown as NestFastifyApplication, owner);
    const fastify = adapter.getInstance();
    const gate = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    const base = '/api/v1';
    const close = jest.fn();
    fastify.get(base + '/held', async function (_req, reply) {
      expect(this).toBe(fastify);
      reply.send({ done: true });
      running.resolve();
      await gate.promise;
    });
    fastify.get(base + '/health/live', async () => ({ ok: true }));
    fastify.get(base + '/health/ready', async () => ({ ok: true }));
    const request = (path: string, method: 'GET' | 'HEAD' | 'OPTIONS' = 'GET') =>
      fastify.inject({ url: base + path, method });
    try {
      expect((await request('/health/ready')).statusCode).toBe(503);
      owner.serve();
      const received = request('/held').then((response) => response.statusCode);
      await running.promise;
      expect(await received).toBe(200);
      const stopped = owner.stop(close);
      expect(owner.activeCount).toBe(1);
      expect((await request('/health/live', 'HEAD')).statusCode).toBe(200);
      for (const path of ['/health/ready', '/health', '/health/live/nested', '/held']) {
        const response = await request(path);
        expect(response.statusCode).toBe(503);
        expect(response.headers.connection).toBe('close');
      }
      expect((await request('/health/live', 'OPTIONS')).statusCode).toBe(503);
      expect(close).not.toHaveBeenCalled();
      gate.resolve();
      await expect(stopped).resolves.toMatchObject({ failed: false });
    } finally {
      gate.resolve();
      await adapter.close();
    }
  });
});
