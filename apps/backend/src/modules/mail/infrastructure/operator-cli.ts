import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { isolatedConfig } from '@libs/common/configuration';
import { readProfile } from '@libs/common/runtime-profile.cjs';
import { pgOptions, verifySession } from '@libs/database/pg-policy.cjs';
import { PayloadVault } from '@libs/delivery/payload-vault';
import { redisConnection } from '@/options/redis-connection';
import { applyOperatorRequest, operatorLogin, OperatorError, parseOperatorRequest } from './operator';
import { parsePurge, purgeLegacyQueues } from './legacy-queue-purge';
import { checkMailTemplates } from './templates/template-preflight';

function mismatch(): never {
  throw new OperatorError('delivery.operator_database_mismatch');
}

function decodeField(value: string) {
  try {
    const decoded = decodeURIComponent(value);
    if (!decoded || /\p{Cc}|%[0-9a-f]{2}/iu.test(decoded)) mismatch();
    return decoded;
  } catch {
    return mismatch();
  }
}

/** Parse only credentials and one explicit endpoint. Never hand a raw URI to pg. */
export function operatorConnection(config: ConfigService, dsn: string) {
  if (/[?&]user=/i.test(dsn)) throw new OperatorError('delivery.operator_forbidden');
  if (dsn.length > 4096 || /[\s\\?#]|\p{Cc}/u.test(dsn)) mismatch();
  const match = /^postgres(?:ql)?:\/\/([^:@/]+):([^:@/]+)@([a-zA-Z0-9_.-]+)(?::([1-9]\d{0,4}))?\/([^/]+)$/.exec(dsn);
  if (!match) mismatch();
  const user = decodeField(match[1]);
  const password = decodeField(match[2]);
  const host = match[3];
  const port = Number(match[4] ?? 5432);
  const db = decodeField(match[5]);
  if (
    db === '.' ||
    db === '..' ||
    /[/\\]/.test(db) ||
    host !== config.getOrThrow('database.host') ||
    port !== config.getOrThrow('database.port') ||
    db !== config.getOrThrow('database.db')
  )
    mismatch();
  const environment = config.getOrThrow<string>('host.environment');
  const serviceAccount = config.getOrThrow<string>('database.username');
  const logins = config.get<string[]>('operator.serviceLogins', []);
  if (
    !Array.isArray(logins) ||
    (environment === 'production' && !logins.includes(serviceAccount)) ||
    user === serviceAccount ||
    logins.includes(user)
  ) {
    throw new OperatorError('delivery.operator_forbidden');
  }
  const options = pgOptions(
    {
      host,
      port,
      db,
      username: user,
      password,
      ssl: config.get('database.ssl'),
      caFile: config.get('database.caFile'),
    },
    environment,
    'operator',
  );
  const client = new Client(options);
  if (client.host !== host || client.port !== port || client.database !== db) mismatch();
  if (client.user !== user) throw new OperatorError('delivery.operator_forbidden');
  return { client, serviceAccount, expectedActor: user, verify: () => verifySession(client, options, false) };
}

async function readRequest(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 48 * 1024) throw new OperatorError('delivery.invalid_operator_request');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== stat.size) throw new OperatorError('delivery.invalid_operator_request');
    return JSON.parse(bytes.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
}

async function main(): Promise<void> {
  const dsn = process.env.M3_OPERATOR_DSN;
  if (!dsn || process.argv.length !== 3) throw new OperatorError('delivery.operator_usage');
  const check = process.argv[2] === '--check-templates';
  const input = check ? undefined : await readRequest(process.argv[2]);
  const purge = !!input && typeof input === 'object' && 'action' in input && input.action === 'purge_legacy_queues';
  if (purge) parsePurge(input);
  else if (!check) parseOperatorRequest(input);

  const config = isolatedConfig(readProfile('operator', check ? 'check' : purge ? 'purge' : 'decision'));
  if (purge) redisConnection(config, 'purge');
  const vault = check || purge ? undefined : new PayloadVault(config);
  const { client, serviceAccount, expectedActor, verify } = operatorConnection(config, dsn);
  const stop = new AbortController();
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= client.end().catch(() => undefined));
  const abort = () => {
    stop.abort();
    void close();
  };
  client.on('error', abort);
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    await client.connect();
    const db = drizzle(client);
    await operatorLogin(db, serviceAccount, expectedActor);
    await verify();
    stop.signal.throwIfAborted();
    if (check) {
      const report = await checkMailTemplates(db, serviceAccount, expectedActor);
      process.stdout.write(JSON.stringify(report) + '\n');
      if (!report.ok) process.exitCode = 2;
      return;
    }
    const result = vault
      ? await applyOperatorRequest(db, serviceAccount, expectedActor, vault, input)
      : await purgeLegacyQueues(config, input, stop.signal);
    stop.signal.throwIfAborted();
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally {
    await close();
    client.off('error', abort);
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}
if (require.main === module) {
  main().catch((error: unknown) => {
    const reason = error instanceof OperatorError ? error.message : 'delivery.operator_failed';
    process.stderr.write(reason + '\n');
    process.exitCode = 1;
  });
}
