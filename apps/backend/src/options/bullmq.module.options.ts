import { ConfigService } from '@nestjs/config';
import { BullRootModuleOptions } from '@nestjs/bullmq';
import { queueConnection } from './queue-redis';
import type { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { WorkerConnections } from '../modules/mail/infrastructure/worker-connections';

export type WorkerOptions = BullRootModuleOptions & { owner?: WorkerConnections };
export const BullmqModuleOptions = (configService: ConfigService, lifecycle?: RuntimeLifecycle): WorkerOptions => {
  const options = queueConnection(configService, 'worker');
  if (!lifecycle || configService.get('delivery.workersEnabled') === false || lifecycle.drainingSignal.aborted)
    return { connection: options };
  const owner = new WorkerConnections(options, lifecycle);
  return { connection: owner.connection, owner };
};
