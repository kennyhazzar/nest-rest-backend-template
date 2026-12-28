import { ConfigService } from '@nestjs/config';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { createDrizzleConnection } from '@libs/database/connection';
import * as schema from '@libs/database/users.schema';

export const DRIZZLE_CONNECTION = 'DRIZZLE_CONNECTION';

export const DrizzleProvider = {
  provide: DRIZZLE_CONNECTION,
  inject: [ConfigService],
  useFactory: (configService: ConfigService): NodePgDatabase<typeof schema> => {
    return createDrizzleConnection(configService, 'auth-service', schema);
  },
};
