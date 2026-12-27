import { open } from 'node:fs/promises';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readConfiguration } from '@libs/common/configuration';
import { PayloadVault } from '@libs/delivery/payload-vault';
import { applyOperatorRequest, operatorLogin, OperatorError } from './operator';
import { purgeLegacyQueues } from './legacy-queue-purge';
import { checkMailTemplates } from './templates/template-preflight';

/** Validate the same client that will connect. node-postgres also accepts endpoint overrides in a DSN query. */
export function operatorConnection(config: ConfigService, dsn: string): { client: Client; serviceAccount: string } {
  const endpoint = new URL(dsn);
  const serviceAccount = config.getOrThrow<string>('database.username');
  const host = config.get<string>('database.host', 'localhost');
  const port = Number(config.get<number>('database.port', 5432));
  const database = config.getOrThrow<string>('database.db');
  if (
    !['postgres:', 'postgresql:'].includes(endpoint.protocol) ||
    !endpoint.username ||
    endpoint.hostname !== host ||
    Number(endpoint.port || 5432) !== port ||
    decodeURIComponent(endpoint.pathname.slice(1)) !== database
  )
    throw new OperatorError('delivery.operator_database_mismatch');
  const client = new Client({ connectionString: dsn, connectionTimeoutMillis: 5000, query_timeout: 15000 });
  if (client.host !== host || client.port !== port || client.database !== database)
    throw new OperatorError('delivery.operator_database_mismatch');
  if (client.user !== decodeURIComponent(endpoint.username) || client.user === serviceAccount)
    throw new OperatorError('delivery.operator_forbidden');
  return { client, serviceAccount };
}

async function readRequest(path: string): Promise<unknown> {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 48 * 1024) throw new OperatorError('delivery.invalid_operator_request');
    return JSON.parse(await file.readFile({ encoding: 'utf8' }));
  } finally {
    await file.close();
  }
}

async function main(): Promise<void> {
  const dsn = process.env.M3_OPERATOR_DSN;
  if (!dsn || process.argv.length !== 3) throw new OperatorError('delivery.operator_usage');
  const checkTemplates = process.argv[2] === '--check-templates';
  const input = checkTemplates ? undefined : await readRequest(process.argv[2]);
  const config = new ConfigService(readConfiguration());
  const { client, serviceAccount } = operatorConnection(config, dsn);
  try {
    await client.connect();
    const db = drizzle(client);
    if (checkTemplates) {
      const report = await checkMailTemplates(db, serviceAccount);
      process.stdout.write(JSON.stringify(report) + '\n');
      if (!report.ok) process.exitCode = 2;
      return;
    }
    let result: unknown;
    if (input && typeof input === 'object' && 'action' in input && input.action === 'purge_legacy_queues') {
      await operatorLogin(db, serviceAccount);
      result = await purgeLegacyQueues(config, input);
    } else result = await applyOperatorRequest(db, serviceAccount, new PayloadVault(config), input);
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally {
    await client.end();
  }
}
if (require.main === module) {
  main().catch((error: unknown) => {
    const reason = error instanceof OperatorError ? error.message : 'delivery.operator_failed';
    process.stderr.write(reason + '\n');
    process.exitCode = 1;
  });
}
