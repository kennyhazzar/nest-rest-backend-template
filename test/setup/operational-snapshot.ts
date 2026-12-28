import type { Pool } from 'pg';
import { collectSnapshot } from '@/operations/snapshot';

/** Use only the pool already verified by the owning integration suite. */
export async function inspectWindow(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      return await collectSnapshot(client);
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    client.release();
  }
}
