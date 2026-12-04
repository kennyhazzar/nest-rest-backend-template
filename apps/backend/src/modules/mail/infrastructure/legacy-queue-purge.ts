import { Queue, type JobType } from 'bullmq';
import Redis from 'ioredis';
import type { ConfigService } from '@nestjs/config';
import { uuidPattern } from '@libs/delivery/intent';
import { OperatorError } from './operator';
import { BullmqModuleOptions } from '@/options/bullmq.module.options';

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
): Promise<{ removed: number; queues: number }> {
  const request = parsePurge(input);
  requirePurge(config.get('delivery.workersEnabled') === false);
  const connection = BullmqModuleOptions(config).connection;
  requirePurge(connection && 'db' in connection && connection.db === request.database);
  const redisOptions = {
    host: config.getOrThrow<string>('redis.host'),
    port: config.getOrThrow<number>('redis.port'),
    password: config.get<string>('redis.password') || undefined,
    db: request.database,
    connectTimeout: 5000,
    commandTimeout: 5000,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  };
  const client = new Redis(redisOptions);
  const queues: Queue[] = [];
  let removed = 0;
  // The operator provisions this marker independently in the exclusive deployment DB.
  const checkOwner = async () => {
    requirePurge((await client.get(request.prefix + ':m3-cutover-owner')) === request.deploymentId);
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
    await checkOwner();
    for (const name of legacyQueues) {
      const queue = new Queue(name, { prefix: request.prefix, connection: redisOptions, skipMetasUpdate: true });
      queues.push(queue);
      // Closing while BullMQ's startup INFO is in flight can emit an error after close() resolves.
      await queue.waitUntilReady();
      await preflight(queue);
    }
    for (const queue of queues) {
      await queue.pause();
      for (let batch = 0; batch < 1000; batch++) {
        await preflight(queue);
        const ids = (await queue.getRanges(legacyStates, 0, 49)).slice(0, 50);
        if (!ids.length) break;
        for (const id of ids) {
          const key = queue.toKey(id);
          requirePurge(
            !(await client.hexists(key, 'parent')) &&
              !(await client.hexists(key, 'parentKey')) &&
              !(await client.exists(key + ':dependencies')),
          );
          requirePurge((await queue.remove(id, { removeChildren: false })) === 1);
          removed++;
        }
      }
      await preflight(queue);
      requirePurge((await queue.getRanges(legacyStates, 0, 0)).length === 0);
      await client.xtrim(queue.toKey('events'), 'MAXLEN', 0);
      requirePurge((await client.xlen(queue.toKey('events'))) === 0);
      // Detached legacy job hashes are unproven. Report an incomplete cutover; never delete arbitrary Redis keys.
      let cursor = '0';
      do {
        const reply = await client.scan(cursor, 'MATCH', queue.toKey('*'), 'COUNT', 100);
        cursor = reply[0];
        for (const key of reply[1]) {
          if ((await client.type(key)) === 'hash') requirePurge(!(await client.hexists(key, 'data')));
        }
      } while (cursor !== '0');
    }
    return { removed, queues: queues.length };
  } finally {
    await Promise.allSettled([...queues.map((queue) => queue.close()), client.quit()]);
  }
}
