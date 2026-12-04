import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { ConfigService } from '@nestjs/config';
import { purgeLegacyQueues } from '@/modules/mail/infrastructure/legacy-queue-purge';

const mockOwner = jest.fn<Promise<string | null>, [string]>();
const mockQuit = jest.fn(() => Promise.resolve('OK'));
const mockReady = jest.fn<Promise<void>, []>();
const mockClose = jest.fn(() => Promise.resolve());
const mockPause = jest.fn(() => Promise.reject(new Error('purge started before all queues passed preflight')));
const mockOpenQueue = jest.fn(() => ({
  waitUntilReady: mockReady,
  getWorkers: () => Promise.resolve([]),
  getActiveCount: () => Promise.resolve(0),
  getJobSchedulersCount: () => Promise.resolve(0),
  pause: mockPause,
  close: mockClose,
}));
jest.mock('bullmq', () => ({ Queue: jest.fn(() => mockOpenQueue()) }));
jest.mock('ioredis', () => ({
  default: jest.fn(() => ({ get: mockOwner, client: () => Promise.resolve(''), quit: mockQuit })),
}));

describe('Legacy queue purge connection lifecycle', () => {
  const config = new ConfigService({
    host: { environment: 'test' },
    delivery: { workersEnabled: false },
    redis: { host: '127.0.0.1', port: 6379 },
  });
  const request = {
    action: 'purge_legacy_queues',
    prefix: 'bull',
    database: 2,
    deploymentId: randomUUID(),
    exclusiveNamespaceConfirmed: true,
    allLegacyProcessesStopped: true,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockOwner.mockReset();
    mockReady.mockReset().mockResolvedValue(undefined);
  });

  it.each([
    { state: 'absent', marker: null },
    { state: 'mismatched', marker: randomUUID() },
  ])('opens no queue when the ownership marker is $state', async ({ marker }) => {
    mockOwner.mockResolvedValue(marker);
    await expect(purgeLegacyQueues(config, request)).rejects.toThrow('delivery.legacy_purge_guard');
    expect(mockOpenQueue).not.toHaveBeenCalled();
    expect(mockQuit).toHaveBeenCalledTimes(1);
  });

  it('lets a pending queue finish initialization before cleanup when ownership is lost', async () => {
    mockOwner.mockResolvedValueOnce(request.deploymentId).mockResolvedValue(null);
    const startup = Promise.withResolvers<void>();
    mockReady.mockReturnValue(startup.promise);
    const outcome = purgeLegacyQueues(config, request).catch((error: unknown) => error);
    await setImmediate();
    const opened = mockOpenQueue.mock.calls.length;
    const earlyCloses = mockClose.mock.calls.length;
    startup.resolve();
    expect(await outcome).toEqual(new Error('delivery.legacy_purge_guard'));
    expect(opened).toBeGreaterThan(0);
    expect(earlyCloses).toBe(0);
    expect(mockClose).toHaveBeenCalledTimes(mockOpenQueue.mock.calls.length);
    expect(mockQuit).toHaveBeenCalledTimes(1);
  });

  it('propagates a startup failure and closes every queue already opened', async () => {
    mockOwner.mockResolvedValue(request.deploymentId);
    const failure = new Error('queue startup failed');
    mockReady.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
    await expect(purgeLegacyQueues(config, request)).rejects.toBe(failure);
    expect(mockOpenQueue).toHaveBeenCalledTimes(2);
    expect(mockClose).toHaveBeenCalledTimes(2);
    expect(new Set(mockClose.mock.contexts).size).toBe(2);
    expect(mockPause).not.toHaveBeenCalled();
    expect(mockQuit).toHaveBeenCalledTimes(1);
  });
});
