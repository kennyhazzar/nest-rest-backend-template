import { ConfigService } from '@nestjs/config';
import { BullRootModuleOptions } from '@nestjs/bullmq';
import { queueConnection } from './queue-redis';

export const BullmqModuleOptions = (configService: ConfigService): BullRootModuleOptions => {
  return { connection: queueConnection(configService, 'worker') };
};
