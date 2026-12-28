import { randomUUID, randomBytes, createHash } from 'node:crypto';
import * as assert from 'node:assert/strict';
import { assertFreshMaterial } from '../infrastructure/secure-inspection.cjs';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { Client } from 'pg';
import { S3Client, GetBucketVersioningCommand, GetObjectCommand, ListObjectVersionsCommand } from '@aws-sdk/client-s3';
import { readProfile } from '@libs/common/runtime-profile.cjs';
import { inspectionColumns, verifyInspectionSession, type InspectionTransaction } from '@libs/database/inspection';
import { programs, catalogVersion } from '@libs/database/schema-head.cjs';
import { collectSnapshot, publishCases } from '@/operations/snapshot';
import { inspect } from '@/operations/inspect-cli';
import {
  parseHeader,
  records,
  objectRecords,
  withManifest,
  type RestoreHeader,
  type InventoryObject,
  difficulties,
} from '@/operations/restore-manifest';
import { verifyRestore } from '@/operations/verify-restore';
import { verifyObject } from '@/operations/restore-storage';

const signal = new AbortController().signal;

const bytes = () => randomBytes(32).toString('base64');

test('Custodian requires all historical bytes and an unused writing key, including after rollback', () => {
  const keys = { oldest: bytes(), current: bytes() };
  const old = { activeKeyId: 'current', keys };
  const next = { activeKeyId: 'fresh', keys: { ...keys, fresh: bytes() } };
  assertFreshMaterial(old, next);
  assert.throws(() => assertFreshMaterial(old, old), { message: 'WRITE_KEY_REUSED' });
  assert.throws(() => assertFreshMaterial(old, { ...next, keys: { ...next.keys, oldest: bytes() } }), {
    message: 'MATERIAL_CHANGED',
  });
  assert.throws(() => assertFreshMaterial(old, { ...next, keys: { ...next.keys, fresh: keys.oldest } }), {
    message: 'MATERIAL_REUSED',
  });
  assert.throws(() => assertFreshMaterial(old, { ...next, keys: { fresh: bytes() } }), { message: 'MATERIAL_MISSING' });
  assert.throws(() => assertFreshMaterial(old, { ...next, keys }), { message: 'MATERIAL_MISSING' });
  assert.throws(() => assertFreshMaterial(old, { ...next, keys: { ...next.keys, fresh: 'invalid' } }), {
    message: 'MATERIAL_INVALID',
  });
  assert.throws(() => assertFreshMaterial(old, { ...next, keys: { ...next.keys, unknown: bytes() } }), {
    message: 'MATERIAL_INVALID',
  });
  assert.throws(
    () => assertFreshMaterial(next, { activeKeyId: 'retry', keys: { ...next.keys, retry: next.keys.fresh } }),
    { message: 'MATERIAL_REUSED' },
  );
  assertFreshMaterial(next, { activeKeyId: 'retry', keys: { ...next.keys, retry: bytes() } });
});

const target = {
  host: 'postgres',
  port: 5432,
  database: 'fixture',
  endpoint: 'https://objects:9000',
  bucket: 'fixture',
  region: 'us-east-1',
  forcePathStyle: true,
};
const header: RestoreHeader = {
  v: 1,
  operationId: randomUUID(),
  cut: randomUUID(),
  target,
  namespace: 'demo',
  ownerId: randomUUID(),
  markerVersion: randomUUID(),
  keyMarker: null,
  versionMarker: null,
  pepperId: 'p1',
  pepperVersion: 'a',
  challengeTtlSeconds: 180,
  activeKeyId: 'current.2',
  activeKeyVersion: 'v2',
  historicalKeys: [{ id: 'prev', version: 'v1' }],
  configurations: [{ id: randomUUID(), templateId: randomUUID(), version: 1, difficulties }],
};
const item: InventoryObject = {
  key: 'demo/captcha/v2/' + randomUUID() + '.svg',
  version: randomUUID(),
  size: 3,
  sha256: createHash('sha256').update('abc').digest('hex'),
};

describe('inspection launch policy', () => {
  const original = process.env;
  afterEach(() => {
    process.env = original;
  });
  it.each([
    ['snapshot', 'snapshot'],
    ['recovery', 'verify-restore'],
  ] as const)('loads only the %s reader', (name, action) => {
    const file = resolve('config.production.inspect-' + name + '.yaml.example');
    process.env = { APP_PROFILE: 'production', NODE_ENV: 'production', CONFIG_FILE: file };
    for (const [, key] of readFileSync(file, 'utf8').matchAll(/\$\{([A-Z_]+):\?/g)) process.env[key] = 'synthetic';
    const result = readProfile('inspect', action);
    expect(result.inspection).toMatchObject({ action });
    expect(Object.hasOwn(result, 's3')).toBe(name === 'recovery');
    expect(() => readProfile('inspect', action === 'snapshot' ? 'verify-restore' : 'snapshot')).toThrow();
    process.env.M3_OPERATOR_DSN = 'blocked';
    expect(() => readProfile('inspect', action)).toThrow('CONFIG_ENV_CONFLICT');
    delete process.env.M3_OPERATOR_DSN;
    process.env[name === 'snapshot' ? 'INSPECT_RECOVERY_STORAGE_ID' : 'INSPECT_SNAPSHOT_PASSWORD'] = 'blocked';
    expect(() => readProfile('inspect', action)).toThrow('CONFIG_ENV_CONFLICT');
  });
  it('refuses development, variable injection and extra arguments without echoing input', async () => {
    process.env = { APP_PROFILE: 'development', NODE_ENV: 'development' };
    expect(() => readProfile('inspect', 'snapshot')).toThrow();
    for (const args of [[], ['snapshot', 'secret'], ['secret'], ['snapshot']]) {
      const failure = await inspect(args);
      expect(failure.exit).toBe(1);
      expect(JSON.stringify(failure)).not.toContain('secret');
      expect(failure.report).not.toHaveProperty('counters');
    }
    await expect(withManifest('/run/secrets/template/../secret', target, signal, async () => true)).rejects.toThrow();
    await expect(publishCases({ v: 1, sampleId: randomUUID(), cases: [] }, AbortSignal.abort())).rejects.toThrow();
  });
  it.each(['snapshot', 'verify-restore'] as const)('requires the exact %s grant projection', async (action) => {
    const columns = Object.entries(inspectionColumns[action]).flatMap(([table, names]) =>
      names.split(' ').map((column) => (table.includes('.') ? table : 'public.' + table) + '.' + column),
    );
    const role = { safe: true, columns };
    const query = jest.fn().mockResolvedValue({ rows: [role] });
    const client = Object.assign(new Client(), { query });
    const run = () => verifyInspectionSession(client, action, { database: 'fixture', user: 'reader' });
    await expect(run()).resolves.toBeUndefined();
    role.safe = false;
    await expect(run()).rejects.toThrow('INSPECTION_ROLE_INVALID');
    role.safe = true;
    role.columns.push('public.mail.to');
    await expect(run()).rejects.toThrow('INSPECTION_ROLE_INVALID');
  });
});

async function* chunks(data: string) {
  const bytes = Buffer.from(data);
  yield bytes.subarray(0, 5);
  yield bytes.subarray(5);
}
async function* inventory(items: InventoryObject[]) {
  yield* items;
}
async function collect<T>(input: AsyncIterable<T>) {
  const rows: T[] = [];
  for await (const row of input) rows.push(row);
  return rows;
}

describe('immutable inventory format', () => {
  it('reads compact JSON lines across byte boundaries', async () => {
    const lines = records(chunks(JSON.stringify(header) + '\n' + JSON.stringify(item) + '\n'), signal);
    expect(parseHeader((await lines.next()).value, target)).toEqual(header);
    expect(await collect(objectRecords(lines, header.namespace))).toEqual([item]);
  });
  it.each(['{"v":1,"v":1}\n', '{}', ' '.repeat(4097) + '\n', '\n'])(
    'rejects malformed or oversized entries',
    async (value) => {
      await expect(collect(records(chunks(value), signal))).rejects.toThrow();
    },
  );
  it('rejects additional fields, wrong destinations and key reuse under an alias', () => {
    expect(() => parseHeader({ ...header, sql: 'SELECT' }, target)).toThrow();
    expect(() => parseHeader(header, { ...target, bucket: 'different' })).toThrow('TARGET_MISMATCH');
    expect(() => parseHeader({ ...header, activeKeyId: 'prev' }, target)).toThrow('WRITE_KEY_REUSED');
    expect(() => parseHeader({ ...header, activeKeyVersion: 'v1' }, target)).toThrow('WRITE_KEY_REUSED');
    expect(() => parseHeader({ ...header, configurations: [] }, target)).toThrow();
  });
  it('rejects duplicate keys, wrong prefixes and null versions', async () => {
    for (const rows of [[item, item], [{ ...item, key: 'other' }], [{ ...item, version: 'null' }]]) {
      await expect(collect(objectRecords(inventory(rows), header.namespace))).rejects.toThrow();
    }
  });
});

function fixture() {
  const cfg = header.configurations[0];
  const control = {
    versioning: 'Enabled' as string | undefined,
    truncated: false as boolean | undefined,
    paginate: false,
    deleted: false,
    missing: false,
    missingMarker: false,
    data: 'abc',
    lateChange: false,
    badHash: false,
    low: false,
    incomplete: false,
    legacy: false,
    marker: header.ownerId,
    state: 'available',
    id: 'prev',
    pepperId: header.pepperId,
    partial: false,
    extra: false,
    transaction: false,
    sqlReads: 0,
  };
  const query = jest.fn(async (sql: string) => {
    const rows = () => {
      if (sql.includes('to_regclass')) return [{ present: true }];
      if (sql.includes('array_agg'))
        return [{ mandatory: true, pk: true, cols: ['id:integer', 'hash:text', 'created_at:bigint'] }];
      if (sql.includes('FROM drizzle.__drizzle_migrations'))
        return programs.map((p) => ({ created_at: p.when, hash: control.badHash ? 'wrong' : p.hash }));
      if (sql.includes('template_seed_state')) return [{ id: true, mode: 'initialized', catalogVersion }];
      if (sql.includes('FROM public.mail_payload')) return [{ id: control.id }];
      if (sql.includes('captcha_gc_cursor')) return [header];
      if (sql.includes('t."defaultDifficulty"'))
        return [{ ...cfg, status: 'active', defaultDifficulty: 'easy', pepperId: control.pepperId }];
      if (sql.includes('captcha_policy'))
        return [{ target: 2, low: 1, valid: true, incomplete: control.incomplete, legacy: control.legacy }];
      if (sql.includes('COLLATE "C"')) {
        control.sqlReads++;
        return [
          {
            id: item.key.split('/').pop()!.slice(0, -4),
            templateId: cfg.templateId,
            configId: cfg.id,
            storageKey: item.key,
            state: control.lateChange && control.sqlReads === 2 ? 'archived' : control.state,
            pepperId: header.pepperId,
            contentSHA256: item.sha256,
            objectVersionId: item.version,
          },
        ];
      }
      if (sql.includes('GROUP BY'))
        return difficulties.map((difficulty) => ({ difficulty, size: control.low ? 0 : 1, id: cfg.id }));
      throw new Error('UNEXPECTED_SQL');
    };
    return { rows: rows() };
  });
  const sqlClient = Object.assign(new Client(), { query });
  const read: InspectionTransaction = async (work) => {
    control.transaction = true;
    try {
      return await work(sqlClient);
    } finally {
      control.transaction = false;
    }
  };
  const streams: Readable[] = [];
  const send = jest.fn(async (command: GetBucketVersioningCommand | GetObjectCommand | ListObjectVersionsCommand) => {
    expect(control.transaction).toBe(false);
    if (command instanceof GetBucketVersioningCommand) return { Status: control.versioning };
    if (command instanceof ListObjectVersionsCommand) {
      const marker = { Key: 'demo/captcha/owner-v2', IsLatest: true, VersionId: header.markerVersion, Size: 36 };
      const listed = { Key: item.key, IsLatest: true, VersionId: item.version, Size: item.size };
      if (control.paginate) {
        if (!command.input.KeyMarker)
          return {
            Versions: [marker],
            IsTruncated: true,
            NextKeyMarker: marker.Key,
            NextVersionIdMarker: marker.VersionId,
          };
        expect(command.input.KeyMarker).toBe(marker.Key);
        expect(command.input.VersionIdMarker).toBe(marker.VersionId);
        return { Versions: [listed], IsTruncated: false };
      }
      return {
        IsTruncated: control.truncated,
        Versions: [
          ...(control.missingMarker ? [] : [marker]),
          ...(control.missing ? [] : [listed]),
          ...(control.extra ? [listed] : []),
        ],
        DeleteMarkers: control.deleted ? [{ Key: item.key }] : [],
      };
    }
    if (!(command instanceof GetObjectCommand)) throw new Error('UNEXPECTED_WRITE');
    const marker = command.input.Key === 'demo/captcha/owner-v2';
    if (!marker) expect(command.input.VersionId).toBe(item.version);
    if (marker && control.missingMarker)
      throw Object.assign(new Error('missing'), { $metadata: { httpStatusCode: 404 } });
    const content = Buffer.from(marker ? control.marker : control.data);
    const Body = Readable.from([control.partial ? content.subarray(0, 1) : content]);
    streams.push(Body);
    return { Body, ContentLength: content.length, VersionId: marker ? header.markerVersion : item.version };
  });
  const client = Object.assign(
    new S3Client({ region: 'us-east-1', credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } }),
    { send },
  );
  return {
    control,
    streams,
    client,
    send,
    run: (rows = [item]) => verifyRestore(read, client, header, inventory(rows), signal),
  };
}

describe('restore verifier', () => {
  it('requires an explicit last page and follows both markers', async () => {
    const f = fixture();
    try {
      f.control.paginate = true;
      await expect(f.run()).resolves.toMatchObject({ checkedObjects: 1 });
    } finally {
      f.client.destroy();
    }
  });
  it('verifies both directions, no write, no open SQL transaction over S3 and a fresh stock check', async () => {
    const f = fixture();
    try {
      await expect(f.run()).resolves.toEqual({
        checkedObjects: 1,
        checkedConfigurations: 1,
        checkedKeys: 1,
        readyAssets: 3,
        belowTarget: 3,
      });
      expect(f.streams.every((s) => s.destroyed)).toBe(true);
      expect(f.control.sqlReads).toBe(2);
      await expect(f.run([])).rejects.toThrow('STORAGE_EXTRA_VERSION');
      await expect(f.run([{ ...item, size: 9 }])).rejects.toThrow('STORAGE_SIZE_MISMATCH');
      await expect(f.run([{ ...item, version: 'wrong' }])).rejects.toThrow('STORAGE_VERSION_MISMATCH');
    } finally {
      f.client.destroy();
    }
  });
  it.each([
    [{ versioning: undefined }, 'STORAGE_VERSIONING_DISABLED'],
    [{ versioning: 'Suspended' }, 'STORAGE_VERSIONING_DISABLED'],
    [{ truncated: undefined }, 'INVENTORY_MISMATCH'],
    [{ truncated: true }, 'INVENTORY_MISMATCH'],
    [{ lateChange: true }, 'INVENTORY_CHANGED'],
    [{ legacy: true }, 'INVENTORY_MISMATCH'],
    [{ missingMarker: true }, 'STORAGE_OWNER_MISMATCH'],
    [{ id: 'retired' }, 'KEY_SET_INCOMPLETE'],
    [{ id: 'current.2' }, 'WRITE_KEY_REUSED'],
    [{ pepperId: 'other' }, 'PEPPER_MISMATCH'],
    [{ badHash: true }, 'HISTORY_MISMATCH'],
    [{ state: 'staging' }, 'INCOMPLETE_GENERATION'],
    [{ incomplete: true }, 'INCOMPLETE_GENERATION'],
    [{ low: true }, 'STOCK_LOW'],
    [{ deleted: true }, 'STORAGE_DELETE_MARKER'],
    [{ missing: true }, 'STORAGE_VERSION_MISMATCH'],
    [{ extra: true }, 'STORAGE_EXTRA_VERSION'],
    [{ data: 'xyz' }, 'STORAGE_DIGEST_MISMATCH'],
    [{ marker: randomUUID() }, 'STORAGE_OWNER_MISMATCH'],
  ] as const)('rejects %j', async (change, code) => {
    const f = fixture();
    try {
      Object.assign(f.control, change);
      await expect(f.run()).rejects.toThrow(code);
      expect(f.streams.every((s) => s.destroyed)).toBe(true);
    } finally {
      f.client.destroy();
    }
  });
  it('refuses a short body despite a matching Content-Length', async () => {
    const f = fixture();
    try {
      f.control.partial = true;
      await expect(verifyObject(f.client, header, signal, item)).rejects.toThrow('STORAGE_SIZE_MISMATCH');
      expect(f.streams[0].destroyed).toBe(true);
    } finally {
      f.client.destroy();
    }
  });
});

describe('private case aggregation', () => {
  it('only emits counts publicly and refuses incomplete snapshots', async () => {
    const observed = new Date();
    const row = { observed, missing: 0, dueCount: 1 };
    const unknown = {
      attempt_id: randomUUID(),
      kind: 'outcome_unknown',
      finished_at: new Date(observed.getTime() - 1500),
      resolved: false,
    };
    const partial = { ...unknown, attempt_id: randomUUID(), kind: 'smtp_partial', resolved: true };
    const query = jest
      .fn()
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [unknown, partial] });
    const client = Object.assign(new Client(), { query });
    const { report, privateSample } = await collectSnapshot(client);
    expect(report.counters).toMatchObject({
      caseCount: 2,
      unknown5m: 1,
      partial5m: 1,
      openUnknown: 1,
      openPartial: 0,
      oldestCaseMs: 1500,
    });
    expect(privateSample.sampleId).toBe(report.sampleId);
    expect(JSON.stringify(report)).not.toContain(unknown.attempt_id);
    query.mockResolvedValueOnce({ rows: [{ ...row, missing: 1 }] });
    await expect(collectSnapshot(client)).rejects.toThrow('SNAPSHOT_INCOMPLETE');
    query.mockResolvedValueOnce({ rows: [row] }).mockResolvedValueOnce({ rows: Array<unknown>(10001) });
    await expect(collectSnapshot(client)).rejects.toThrow('SNAPSHOT_OVERFLOW');
  });
});
