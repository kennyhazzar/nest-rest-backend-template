import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import type { S3Client } from '@aws-sdk/client-s3';
import type { InspectionTransaction } from '@libs/database/inspection';
import { readPrefix } from '@libs/database/migration-history.cjs';
import { catalogVersion, programs } from '@libs/database/schema-head.cjs';
import {
  difficulties,
  maxObjects,
  requireMatch,
  RestoreMismatch,
  type RestoreHeader,
  type InventoryObject,
} from './restore-manifest';
import { listVersions, verifyObject } from './restore-storage';

async function verifyControl(client: Client, header: RestoreHeader) {
  try {
    requireMatch((await readPrefix(client, programs)) === programs.length, 'HISTORY_MISMATCH');
  } catch (error) {
    if (
      error instanceof Error &&
      ['MIGRATION_HISTORY_INVALID', 'MIGRATION_TRACKING_SHAPE_INVALID'].includes(error.message)
    )
      throw new RestoreMismatch('HISTORY_MISMATCH');
    throw error;
  }
  const seed = await client.query<{ id: boolean; mode: string; catalogVersion: number }>(
    'SELECT id,mode,"catalogVersion" FROM public.template_seed_state',
  );
  requireMatch(
    seed.rows.length === 1 &&
      seed.rows[0].id === true &&
      seed.rows[0].mode === 'initialized' &&
      seed.rows[0].catalogVersion === catalogVersion,
    'SEED_MISMATCH',
  );
  const keys = await client.query<{ id: string }>(`
    SELECT "keyId" AS id FROM public.mail_payload WHERE "expiresAt">transaction_timestamp()
    UNION SELECT "requestKeyId" FROM public.mail WHERE "requestKeyId" IS NOT NULL
    UNION SELECT "requestKeyId" FROM public.mail_operator_action ORDER BY id LIMIT 4097`);
  for (const { id } of keys.rows) {
    requireMatch(id !== header.activeKeyId, 'WRITE_KEY_REUSED');
    requireMatch(
      header.historicalKeys.some((k) => k.id === id),
      'KEY_SET_INCOMPLETE',
    );
  }
  const cursor = await client.query<Pick<RestoreHeader, 'namespace' | 'ownerId' | 'keyMarker' | 'versionMarker'>>(
    'SELECT namespace,"ownerId","keyMarker","versionMarker" FROM public.captcha_gc_cursor LIMIT 2',
  );
  const entry = cursor.rows[0];
  requireMatch(
    cursor.rows.length === 1 &&
      entry.namespace === header.namespace &&
      entry.ownerId === header.ownerId &&
      entry.keyMarker === header.keyMarker &&
      entry.versionMarker === header.versionMarker,
    'STORAGE_OWNER_MISMATCH',
  );
  const configs = await client.query<{
    id: string;
    templateId: string;
    version: number;
    pepperId: string;
    status: string;
    defaultDifficulty: string;
  }>(`
    SELECT c.id,c."templateId",c.version,c."pepperId",t.status,t."defaultDifficulty"
    FROM public.captcha_template t FULL JOIN public.captcha_config c ON t.id=c."templateId" AND c.state='active'
    WHERE c.state='active' OR t.status='active' ORDER BY c.id LIMIT 4097`);
  requireMatch(configs.rows.length === header.configurations.length, 'CONFIGURATION_MISMATCH');
  for (const c of configs.rows) {
    const config = header.configurations.find((d) => d.id === c.id);
    requireMatch(
      c.status === 'active' &&
        config &&
        config.templateId === c.templateId &&
        config.version === c.version &&
        config.difficulties.includes(c.defaultDifficulty),
      'CONFIGURATION_MISMATCH',
    );
    requireMatch(c.pepperId === header.pepperId, 'PEPPER_MISMATCH');
  }
  const policy = await client.query<{
    low: number;
    target: number;
    valid: boolean;
    incomplete: boolean;
    legacy: boolean;
  }>(`
    SELECT coalesce(max("poolLowWatermark"),20) AS low,coalesce(max("poolTargetSize"),100) AS target,
      coalesce(bool_and("poolLowWatermark">=1 AND "poolLowWatermark"<="poolTargetSize" AND "poolTargetSize"<=500),true) AS valid,
      EXISTS(SELECT FROM public.captcha_build_slot WHERE state IN ('pending','claimed')) AS incomplete,
      EXISTS(SELECT FROM public.captcha_asset WHERE "identityVersion" IS DISTINCT FROM 'v2' OR coalesce("storageKey",'')='') AS legacy
    FROM public.captcha_policy WHERE enabled`);
  const limits = policy.rows[0];
  requireMatch(limits.valid, 'CONFIGURATION_MISMATCH');
  requireMatch(!limits.incomplete, 'INCOMPLETE_GENERATION');
  requireMatch(!limits.legacy, 'INVENTORY_MISMATCH');
  return { keys: keys.rows, configurations: configs.rows, limits };
}

type Asset = {
  id: string;
  templateId: string;
  configId: string;
  storageKey: string;
  objectVersionId: string;
  contentSHA256: string;
  difficulty: string;
  state: string;
  usedCount: number;
  maxUses: number;
  expiresAt: string;
  pending: boolean;
  pepperId: string;
};

async function* assets(read: InspectionTransaction, header: RestoreHeader) {
  let last = '',
    count = 0;
  for (;;) {
    const page = await read(async (client) =>
      client.query<Asset>(
        `
      SELECT a.id,a."templateId",a."configId",a."storageKey",a."objectVersionId",a."contentSHA256",
        a.difficulty,a.state,a."usedCount",a."maxUses",a."expiresAt"::text,c."pepperId",
        EXISTS(SELECT FROM public.captcha_challenge h WHERE h."assetId"=a.id AND h.status='pending'
          AND h."expiresAt">transaction_timestamp()) AS pending
      FROM public.captcha_asset a
      LEFT JOIN public.captcha_config c ON c.id=a."configId" AND c."templateId"=a."templateId"
      WHERE a."storageKey" COLLATE "C">$1 ORDER BY a."storageKey" COLLATE "C" LIMIT 256`,
        [last],
      ),
    );
    for (const asset of page.rows) {
      requireMatch(
        ++count <= maxObjects &&
          asset.storageKey === header.namespace + '/captcha/v2/' + asset.id + '.svg' &&
          asset.storageKey > last &&
          asset.pepperId,
        'INVENTORY_MISMATCH',
      );
      requireMatch(asset.state !== 'staging', 'INCOMPLETE_GENERATION');
      requireMatch(asset.objectVersionId && asset.objectVersionId !== 'null', 'STORAGE_VERSION_MISMATCH');
      if (asset.pending || asset.state === 'reserved')
        requireMatch(asset.pepperId === header.pepperId, 'PEPPER_MISMATCH');
      last = asset.storageKey;
      yield asset;
    }
    if (page.rows.length < 256) break;
  }
}

async function stock(client: Client, header: RestoreHeader) {
  const result = await verifyControl(client, header);
  const { rows } = await client.query<{ id: string; difficulty: string; size: number }>(
    `
    SELECT a."configId" AS id,a.difficulty,count(*)::int AS size FROM public.captcha_asset a
    JOIN public.captcha_config c ON c.id=a."configId" AND c."templateId"=a."templateId"
    WHERE c.state='active' AND a.state='available' AND a."identityVersion"='v2'
      AND a."usedCount"=0 AND a."maxUses"=1 AND a."expiresAt">transaction_timestamp()+$1::int*interval '1 second'
    GROUP BY a."configId",a.difficulty`,
    [header.challengeTtlSeconds],
  );
  const quantities = header.configurations.flatMap((c) =>
    difficulties.map((d) => rows.find((r) => r.id === c.id && r.difficulty === d)?.size ?? 0),
  );
  return { result, quantities };
}

async function verifyBatch(client: S3Client, header: RestoreHeader, signal: AbortSignal, batch: InventoryObject[]) {
  const results = await Promise.allSettled(batch.map((item) => verifyObject(client, header, signal, item)));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

// No SQL transaction remains open while waiting for storage. Validate the entire ordered
// inventory a second time before reporting success. The release owner must keep writers fenced.
export async function verifyRestore(
  read: InspectionTransaction,
  client: S3Client,
  header: RestoreHeader,
  inventory: AsyncIterable<InventoryObject>,
  signal: AbortSignal,
) {
  const before = await read((db) => verifyControl(db, header));
  const listing = listVersions(client, header, signal);
  const sql = assets(read, header);
  const fingerprint = createHash('sha256');
  let checkedObjects = 0;
  const batch: InventoryObject[] = [];
  try {
    let listed = await listing.next();
    await verifyObject(client, header, signal);
    for await (const expected of inventory) {
      signal.throwIfAborted();
      const row = await sql.next();
      requireMatch(!row.done && row.value.storageKey === expected.key, 'INVENTORY_MISMATCH');
      requireMatch(
        !listed.done &&
          listed.value.key === expected.key &&
          listed.value.version === expected.version &&
          row.value.objectVersionId === expected.version,
        'STORAGE_VERSION_MISMATCH',
      );
      requireMatch(listed.value.size === expected.size, 'STORAGE_SIZE_MISMATCH');
      requireMatch(row.value.contentSHA256 === expected.sha256, 'STORAGE_DIGEST_MISMATCH');
      fingerprint.update(JSON.stringify([row.value, listed.value]));
      batch.push(expected);
      if (batch.length === 4) {
        await verifyBatch(client, header, signal, batch);
        batch.length = 0;
      }
      checkedObjects++;
      listed = await listing.next();
    }
    await verifyBatch(client, header, signal, batch);
    requireMatch(listed.done, 'STORAGE_EXTRA_VERSION');
    requireMatch((await sql.next()).done, 'INVENTORY_MISMATCH');
  } finally {
    await listing.return(undefined);
    await sql.return(undefined);
  }
  const refreshed = createHash('sha256');
  const second = assets(read, header);
  try {
    for await (const item of listVersions(client, header, signal)) {
      const row = await second.next();
      requireMatch(!row.done, 'INVENTORY_CHANGED');
      refreshed.update(JSON.stringify([row.value, item]));
    }
    requireMatch(
      (await second.next()).done && refreshed.digest('hex') === fingerprint.digest('hex'),
      'INVENTORY_CHANGED',
    );
  } finally {
    await second.return(undefined);
  }
  await verifyObject(client, header, signal);
  const { result, quantities } = await read((db) => stock(db, header));
  requireMatch(JSON.stringify(before) === JSON.stringify(result), 'INVENTORY_CHANGED');
  requireMatch(
    quantities.every((n) => n >= result.limits.low),
    'STOCK_LOW',
  );
  return {
    checkedObjects,
    checkedKeys: before.keys.length,
    checkedConfigurations: before.configurations.length,
    readyAssets: quantities.reduce((a, b) => a + b, 0),
    belowTarget: quantities.filter((n) => n < result.limits.target).length,
  };
}
