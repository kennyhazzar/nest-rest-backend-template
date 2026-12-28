import { Queue, type JobType } from 'bullmq';
import type { ConfigService } from '@nestjs/config';
import { uuidPattern } from '@libs/delivery/intent';
import { OperatorError } from './operator';
import { QueueRedis, queueConnection } from '@/options/queue-redis';

const legacyQueues = ['mail', 'notifications', 'captcha-generation'] as const;
const legacyStates: JobType[] = ['wait', 'paused', 'delayed', 'prioritized', 'completed', 'failed', 'waiting-children'];
function requirePurge(condition: unknown): asserts condition {
  if (!condition) throw new OperatorError('delivery.legacy_purge_guard');
}
interface PurgeRequest {
  action: 'purge_legacy_queues';
  prefix: string;
  database: number;
  deploymentId: string;
  exclusiveNamespaceConfirmed: true;
  allLegacyProcessesStopped: true;
}
export function parsePurge(input: unknown): PurgeRequest {
  requirePurge(input && typeof input === 'object' && Object.getPrototypeOf(input) === Object.prototype);
  const q = input as Record<string, unknown>;
  const keys = [
    'action',
    'prefix',
    'database',
    'deploymentId',
    'exclusiveNamespaceConfirmed',
    'allLegacyProcessesStopped',
  ];
  requirePurge(
    Object.keys(q).length === keys.length &&
      keys.every((k) => Object.hasOwn(q, k)) &&
      q.action === 'purge_legacy_queues' &&
      q.prefix === 'bull' &&
      Number.isInteger(q.database) &&
      typeof q.deploymentId === 'string' &&
      uuidPattern.test(q.deploymentId) &&
      q.exclusiveNamespaceConfirmed === true &&
      q.allLegacyProcessesStopped === true,
  );
  return input as PurgeRequest;
}
export async function purgeLegacyQueues(
  config: ConfigService,
  input: unknown,
  signal?: AbortSignal,
): Promise<{ removed: number; queues: number }> {
  signal?.throwIfAborted();
  const request = parsePurge(input);
  requirePurge(config.get('delivery.workersEnabled') === false);
  const connection = queueConnection(config, 'purge');
  requirePurge(connection.db === request.database);
  const redisOptions = {
    ...connection,
    connectTimeout: 5000,
    commandTimeout: 5000,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  };
  const client = new QueueRedis(redisOptions);
  client.on('error', () => undefined);
  const queues: Queue[] = [];
  let removed = 0;
  // The operator provisions this marker independently in the exclusive deployment DB.
  const checkOwner = async () => {
    signal?.throwIfAborted();
    requirePurge((await client.get(request.prefix + ':m3-cutover-owner')) === request.deploymentId);
    signal?.throwIfAborted();
  };
  const preflight = async (queue: Queue) => {
    await checkOwner();
    // BullMQ can return an empty list when CLIENT LIST is unsupported. Require real Redis client inspection explicitly.
    requirePurge(typeof (await client.client('LIST')) === 'string');
    requirePurge(
      (await queue.getWorkers()).length === 0 &&
        (await queue.getActiveCount()) === 0 &&
        (await queue.getJobSchedulersCount()) === 0,
    );
  };
  try {
    // ioredis can emit a SELECT error without rejecting the connection. Require the exact database explicitly.
    requirePurge((await client.select(request.database)) === 'OK');
    await checkOwner();
    for (const name of legacyQueues) {
      signal?.throwIfAborted();
      const queue = new Queue(name, { prefix: request.prefix, connection: redisOptions, skipMetasUpdate: true });
      queue.on('error', () => undefined);
      queues.push(queue);
      // Closing while BullMQ's startup INFO is in flight can emit an error after close() resolves.
      const broker = await queue.waitUntilReady();
      signal?.throwIfAborted();
      requirePurge((await broker.get(request.prefix + ':m3-cutover-owner')) === request.deploymentId);
      await preflight(queue);
    }
    for (const queue of queues) {
      signal?.throwIfAborted();
      await queue.pause();
      for (let batch = 0; batch < 1000; batch++) {
        await preflight(queue);
        signal?.throwIfAborted();
        const ids = (await queue.getRanges(legacyStates, 0, 49)).slice(0, 50);
        if (!ids.length) break;
        for (const id of ids) {
          signal?.throwIfAborted();
          const key = queue.toKey(id);
          requirePurge(
            !(await client.hexists(key, 'parent')) &&
              !(await client.hexists(key, 'parentKey')) &&
              !(await client.exists(key + ':dependencies')),
          );
          signal?.throwIfAborted();
          requirePurge((await queue.remove(id, { removeChildren: false })) === 1);
          removed++;
        }
      }
      await preflight(queue);
      requirePurge((await queue.getRanges(legacyStates, 0, 0)).length === 0);
      signal?.throwIfAborted();
      await client.xtrim(queue.toKey('events'), 'MAXLEN', 0);
      requirePurge((await client.xlen(queue.toKey('events'))) === 0);
      // Detached legacy job hashes are unproven. Report an incomplete cutover; never delete arbitrary Redis keys.
      let cursor = '0';
      do {
        signal?.throwIfAborted();
        const reply = await client.scan(cursor, 'MATCH', queue.toKey('*'), 'COUNT', 100);
        cursor = reply[0];
        for (const key of reply[1]) {
          signal?.throwIfAborted();
          if ((await client.type(key)) === 'hash') requirePurge(!(await client.hexists(key, 'data')));
        }
      } while (cursor !== '0');
    }
    signal?.throwIfAborted();
    return { removed, queues: queues.length };
  } finally {
    await Promise.allSettled([...queues.map((queue) => queue.close()), client.quit()]);
  }
}
