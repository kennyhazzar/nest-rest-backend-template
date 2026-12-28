const { tlsOptions } = require('../common/tls-material.cjs');

/** @typedef {'backend'|'auth-service'|'preflight'|'migrate'|'bootstrap'|'operator'} ClientPurpose */

/** @returns {never} */
function invalid() {
  throw new Error('DATABASE_CONFIG_INVALID');
}

/** @param {Record<string, unknown>} snapshot */
function environmentOf(snapshot) {
  const host = snapshot.host;
  if (!host || typeof host !== 'object' || !('environment' in host)) invalid();
  return host.environment;
}

/** @param {unknown} value */
function required(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error('DATABASE_CONFIG_INVALID');
  return value;
}

/**
 * Select driver fields explicitly. pg reparses connectionString after every other
 * option, and empty values can cause a second lookup in the PG* environment.
 * @param {unknown} section
 * @param {unknown} environment
 * @param {ClientPurpose} purpose
 */
function pgOptions(section, environment, purpose) {
  if (!section || typeof section !== 'object' || Array.isArray(section)) throw new Error('DATABASE_CONFIG_INVALID');
  if (environment !== 'production' && environment !== 'test' && environment !== 'development') invalid();
  const production = environment === 'production';
  const db = /** @type {Record<string, unknown>} */ (section);
  const host = required(db.host);
  const port = db.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('DATABASE_CONFIG_INVALID');
  if (db.ssl !== undefined && typeof db.ssl !== 'boolean') invalid();
  if (db.caFile !== undefined && (typeof db.caFile !== 'string' || !db.caFile || !db.ssl)) invalid();
  if (
    production &&
    (db.ssl !== true ||
      Object.keys(process.env).some((key) =>
        /^PG(?:OPTIONS|SSLMODE|SSLNEGOTIATION|REPLICATION|PASSFILE|PASSWORD|HOST|HOSTADDR|PORT|DATABASE|USER|SERVICE|SERVICEFILE|CLIENT_ENCODING)$/i.test(
          key,
        ),
      ))
  )
    invalid();
  const ssl = db.ssl === true ? tlsOptions(host, db.caFile === undefined ? undefined : required(db.caFile)) : false;
  const password = !production && typeof db.password === 'number' ? String(db.password) : required(db.password);
  const pool = purpose === 'auth-service' || purpose === 'backend';
  const max = db.poolMax ?? 10;
  if (pool && (typeof max !== 'number' || !Number.isSafeInteger(max) || max <= 0)) invalid();
  const limits = {
    migrate: { statement_timeout: 120000, query_timeout: 125000 },
    operator: { statement_timeout: 12000, query_timeout: 15000 },
    bootstrap: { statement_timeout: 15000, query_timeout: 20000 },
    preflight: { statement_timeout: 5000, query_timeout: 6000 },
    backend: { lock_timeout: 1000, statement_timeout: 5000, idle_in_transaction_session_timeout: 8000 },
    'auth-service': { lock_timeout: 1000, statement_timeout: 3000, idle_in_transaction_session_timeout: 5000 },
  };
  return {
    host,
    port,
    user: required(db.username),
    password,
    database: required(db.db),
    ssl,
    options: purpose === 'migrate' ? '-c search_path=public,pg_catalog,pg_temp' : '-c search_path=pg_catalog,public',
    connectionTimeoutMillis: production && purpose === 'auth-service' ? 1000 : 5000,
    ...(pool ? { max: Number(max) } : {}),
    ...limits[purpose],
  };
}

/**
 * Check the authenticated connection before using it. In particular a misrouted
 * deployment must not silently run an application under the schema owner's login.
 * @param {import('pg').Client} client
 * @param {{database:string,user:string,ssl:unknown}} expected
 * @param {boolean} restricted
 * @param {number} [remaining] Pool setup budget in ms, only for this query.
 * @param {number} [leaseMs] Runtime checkout budget. Jobs keep their separate policy.
 */
async function verifySession(client, expected, restricted, remaining, leaseMs) {
  const text = `
    SELECT current_database() AS database, session_user AS actor,
      current_user = session_user AND r.rolcanlogin AND NOT pg_is_in_recovery()
        AND current_setting('transaction_read_only') = 'off' AS writable,
      (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid = pg_backend_pid()) AS encrypted,
      r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication
        OR has_database_privilege(current_database(), 'CREATE')
        OR has_schema_privilege('public', 'CREATE')
        OR EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname = 'drizzle'
                    AND has_schema_privilege(oid, 'CREATE'))
        OR EXISTS (SELECT FROM pg_catalog.pg_class WHERE oid = to_regclass('public.template_seed_state')
                    AND pg_has_role(relowner, 'MEMBER'))
        OR EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'm3_delivery_operator'
                    AND pg_has_role(oid, 'MEMBER')) AS privileged
    FROM pg_catalog.pg_roles r WHERE r.rolname = session_user`;
  // transaction_timeout is a session termination policy introduced in PostgreSQL 17.
  // Applying it only after version detection also keeps the initial handshake portable.
  const sessionLimit = ` AND CASE WHEN current_setting('server_version_num')::integer >= 170000
    THEN set_config('transaction_timeout', $1::text, false) IS NOT NULL ELSE true END`;
  const { rows } = await client.query(
    remaining === undefined
      ? text
      : {
          text: leaseMs ? text + sessionLimit : text,
          values: leaseMs ? [String(leaseMs)] : [],
          query_timeout: remaining,
        },
  );
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    row.actor !== expected.user ||
    row.database !== expected.database ||
    row.writable !== true ||
    (expected.ssl && row.encrypted !== true) ||
    (restricted && row.privileged !== false)
  ) {
    throw new Error('DATABASE_SESSION_INVALID');
  }
}

module.exports = { pgOptions, verifySession, environmentOf };
