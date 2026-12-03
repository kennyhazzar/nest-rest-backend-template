import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '@/common/drizzle/schema';

export type SeedTransaction = Parameters<Parameters<NodePgDatabase<typeof schema>['transaction']>[0]>[0];
