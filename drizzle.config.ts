import type { Config } from 'drizzle-kit';

// Only offline generation is supported. Database access goes through the guarded migration runner.
export default {
  schema: './apps/backend/src/common/drizzle/schema/index.ts',
  out: './drizzle/migrations',
  dialect: 'postgresql',
} satisfies Config;
