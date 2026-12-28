const { Client } = require('pg');
const { pgOptions, verifySession, environmentOf } = require('../../../libs/database/pg-policy.cjs');
const path = require('node:path');
const { loadConfig } = require('./load-config.cjs');
const { runMigrations } = require('./migration-executor.cjs');
const { loadMapping } = require('./migration-conversion.cjs');

function argumentsForMigration(args) {
  /** @type {{maintenance:boolean,through?:string,captchaMap?:ReturnType<typeof loadMapping>}} */
  const flags = { maintenance: false, through: undefined, captchaMap: undefined };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--maintenance' && !flags.maintenance) flags.maintenance = true;
    else if (args[i] === '--through' && !flags.through && args[i + 1]) flags.through = args[++i];
    else if (args[i] === '--captcha-map' && !flags.captchaMap && args[i + 1]) flags.captchaMap = loadMapping(args[++i]);
    else throw new Error('MIGRATION_ARGUMENT_INVALID');
  }
  if (flags.captchaMap && !flags.maintenance) throw new Error('MIGRATION_MAINTENANCE_REQUIRED');
  return flags;
}
async function main() {
  const root = process.cwd();
  const flags = argumentsForMigration(process.argv.slice(2));
  const config = loadConfig();
  let options;
  try {
    options = pgOptions(config.database, environmentOf(config), 'migrate');
  } catch {
    throw new Error('MIGRATION_DATABASE_CONFIG_INVALID');
  }
  const client = new Client(options);
  const stop = new AbortController();
  /** @type {Promise<void>|undefined} */
  let closing;
  const close = () => (closing ??= client.end().catch(() => undefined));
  const abort = () => {
    stop.abort();
    void close();
  };
  const disconnected = () => stop.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  client.on('error', disconnected);
  try {
    await client.connect();
    await verifySession(client, options, false);
    await runMigrations(client, {
      directory: path.join(root, 'drizzle/migrations'),
      database: options.database,
      signal: stop.signal,
      ...flags,
    });
    console.log('Database migration complete.');
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
    await close();
    client.removeListener('error', disconnected);
  }
}

if (require.main === module)
  main().catch((error) => {
    const message = error instanceof Error ? error.message : '';
    // Never emit PG/Drizzle messages, query parameters, connection strings or configuration values.
    const safe =
      /^(?:MIGRATION_|HISTORY_SCHEMA_MISMATCH|AUTH_MIGRATION_|M3_UPGRADE_)[A-Z0-9_]*(?: [A-Za-z0-9_.-]+)?$/.test(
        message,
      );
    console.error(safe ? message : 'MIGRATION_FAILED');
    process.exitCode = 1;
  });
