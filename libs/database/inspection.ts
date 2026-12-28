import { Client } from 'pg';
import { pgOptions } from './pg-policy.cjs';

export type InspectionAction = 'snapshot' | 'verify-restore';
export type InspectionTransaction = <T>(read: (client: Client) => Promise<T>) => Promise<T>;

// Compare effective column permissions, including grants through PUBLIC, with what the
// selected query may read. Neither job can impersonate the other or an application.
export const inspectionColumns = {
  snapshot: {
    mail: 'id origin purpose cycle state createdAt expiresAt terminalAt deadlineAt deletedAt',
    delivery_outbox: 'mailId cycle state nextCheckAt publishedAt leaseUntil reasonCode',
    mail_attempt: 'id mailId cycle outcome finishedAt reasonCode',
    mail_operator_action: 'mailRef expectedCycle action decidedAt replacementMailRef',
  },
  'verify-restore': {
    'drizzle.__drizzle_migrations': 'id hash created_at',
    template_seed_state: 'id mode catalogVersion',
    mail_payload: 'keyId expiresAt',
    mail: 'requestKeyId',
    mail_operator_action: 'requestKeyId',
    captcha_gc_cursor: 'namespace ownerId keyMarker versionMarker',
    captcha_template: 'id status defaultDifficulty',
    captcha_config: 'id templateId state pepperId version',
    captcha_policy: 'enabled poolLowWatermark poolTargetSize',
    captcha_asset:
      'id configId templateId identityVersion storageKey objectVersionId contentSHA256 state difficulty usedCount maxUses expiresAt',
    captcha_challenge: 'assetId status expiresAt',
    captcha_build_slot: 'configId state winnerAssetId',
  },
} as const;

const permissions = `
  WITH relations AS (
    SELECT c.oid, n.nspname, c.relname, c.relkind
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%'
      AND c.relkind IN ('r','p','m','v','f','S')
  )
  SELECT current_database()=$1 AND session_user=$2 AND session_user=current_user
    AND current_setting('default_transaction_read_only')='on'
    AND current_setting('transaction_read_only')='on'
    AND NOT pg_is_in_recovery()
    AND (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid())
    AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles p WHERE p.oid<>r.oid AND pg_has_role(p.oid,'MEMBER'))
    AND NOT has_database_privilege(current_database(),'TEMP,CREATE')
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_namespace n WHERE has_schema_privilege(n.oid,'CREATE'))
    AND NOT EXISTS (SELECT FROM relations c WHERE
      CASE WHEN c.relkind='S' THEN has_sequence_privilege(c.oid,'USAGE,SELECT,UPDATE')
      ELSE has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
        OR has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES')
        OR has_table_privilege(c.oid,'SELECT WITH GRANT OPTION')
        OR has_any_column_privilege(c.oid,'SELECT WITH GRANT OPTION')
      END)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_proc p WHERE p.oid>=16384
      AND has_schema_privilege(p.pronamespace,'USAGE') AND has_function_privilege(p.oid,'EXECUTE'))
    AS safe,
    ARRAY(SELECT c.nspname || '.' || c.relname || '.' || a.attname
      FROM relations c JOIN pg_catalog.pg_attribute a ON c.oid=a.attrelid
      WHERE c.relkind<>'S' AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege(c.oid,a.attnum,'SELECT')) AS columns
  FROM pg_catalog.pg_roles r WHERE r.rolname=session_user`;

export async function verifyInspectionSession(
  client: Client,
  action: InspectionAction,
  login: { database: string; user: string },
) {
  const { rows } = await client.query<{ safe: boolean; columns: string[] }>(permissions, [login.database, login.user]);
  const expected = Object.entries(inspectionColumns[action])
    .flatMap(([table, columns]) =>
      columns.split(' ').map((column) => (table.includes('.') ? table : 'public.' + table) + '.' + column),
    )
    .sort();
  if (
    rows.length !== 1 ||
    rows[0].safe !== true ||
    JSON.stringify(rows[0].columns.sort()) !== JSON.stringify(expected)
  ) {
    throw new Error('INSPECTION_ROLE_INVALID');
  }
}

export async function withInspection<T>(
  database: unknown,
  action: InspectionAction,
  signal: AbortSignal,
  work: (transaction: InspectionTransaction) => Promise<T>,
): Promise<T> {
  const options = pgOptions(database, 'production', 'preflight');
  const short = action === 'snapshot';
  const client = new Client({
    ...options,
    statement_timeout: short ? 1000 : 5000,
    lock_timeout: 100,
    query_timeout: short ? 1900 : 6000,
  });
  const sqlBudget = new AbortController();
  const stopped = AbortSignal.any([signal, sqlBudget.signal]);
  const abort = () => client.connection.stream.destroy();
  let deadline: NodeJS.Timeout | undefined;
  const transaction: InspectionTransaction = async (read) => {
    stopped.throwIfAborted();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL row_security=off');
    try {
      await verifyInspectionSession(client, action, options);
      const result = await read(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  };
  stopped.throwIfAborted();
  stopped.addEventListener('abort', abort, { once: true });
  client.on('error', () => sqlBudget.abort());
  try {
    await client.connect();
    if (short) deadline = setTimeout(() => sqlBudget.abort(), 2000);
    const result = await work(transaction);
    stopped.throwIfAborted();
    return result;
  } finally {
    clearTimeout(deadline);
    await client.end();
    stopped.removeEventListener('abort', abort);
  }
}
