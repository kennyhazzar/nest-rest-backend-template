import { Client, Pool } from 'pg';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../apps/backend/src/common/drizzle/schema';
import { assertOwnedDatabase, parseTestDsn, readProof } from '../infrastructure/ownership.cjs';
import { runOwnedMigrations } from '../infrastructure/migrations.cjs';

export async function assertTestDatabaseOwned(): Promise<void> {
  const config = parseTestDsn();
  readProof(process.env.TEST_PROOF_FILE, config);
  const client = new Client({ ...config, connectionTimeoutMillis: 5000, query_timeout: 15_000 });
  try {
    await client.connect();
    await assertOwnedDatabase(client, config);
  } finally {
    await client.end();
  }
}

export async function runMigrations(): Promise<void> {
  await runOwnedMigrations();
}

let pool: Pool | null = null;
let db: NodePgDatabase<typeof schema> | null = null;

export async function getTestDb(): Promise<NodePgDatabase<typeof schema>> {
  await assertTestDatabaseOwned();
  if (!db) {
    pool = new Pool({ ...parseTestDsn(), connectionTimeoutMillis: 5000, query_timeout: 15_000 });
    db = drizzle(pool, { schema });
  }
  return db;
}

// An explicit harness operation; application bootstrap never calls this function.
const TRUNCATE_SQL = `
  TRUNCATE access_log, notification, "file-version", file, mail,
    magic_link_token, password_reset_token, refresh, "user"
  RESTART IDENTITY CASCADE
`;

export async function truncateAll(): Promise<void> {
  const config = parseTestDsn();
  readProof(process.env.TEST_PROOF_FILE, config);
  const client = new Client({ ...config, connectionTimeoutMillis: 5000, query_timeout: 15_000 });
  try {
    await client.connect();
    await assertOwnedDatabase(client, config);
    await client.query(TRUNCATE_SQL);
  } finally {
    await client.end();
  }
}

export async function closeTestDb(): Promise<void> {
  if (pool) await pool.end();
  pool = null;
  db = null;
}
