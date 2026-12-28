import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import * as profiles from '@libs/common/runtime-profile.cjs';
import { inspectionColumns, withInspection } from '@libs/database/inspection';
import { inspect } from '@/operations/inspect-cli';
import { difficulties, withManifest } from '@/operations/restore-manifest';
import { publishCases } from '@/operations/snapshot';

// Only the fixed Linux mount and its file descriptors are simulated. No host paths
// are written and neither CLI action connects to an operator-supplied database.
const mockFiles = {
  open: jest.fn(),
  realpath: jest.fn(),
  readFile: jest.fn(),
  statfs: jest.fn(),
  readdir: jest.fn(),
  lstat: jest.fn(),
};
jest.mock('node:fs/promises', () => ({
  ...jest.requireActual<object>('node:fs/promises'),
  open: (...args: unknown[]) => mockFiles.open(...args),
  realpath: (...args: unknown[]) => mockFiles.realpath(...args),
  readFile: (...args: unknown[]) => mockFiles.readFile(...args),
  statfs: (...args: unknown[]) => mockFiles.statfs(...args),
  readdir: (...args: unknown[]) => mockFiles.readdir(...args),
  lstat: (...args: unknown[]) => mockFiles.lstat(...args),
}));

const manifest = '/run/secrets/template/restore.ndjson';
const database = { host: 'postgres', port: 5432, username: 'reader', password: 'synthetic', db: 'restore', ssl: true };
const s3 = {
  endpoint: 'https://objects:9000',
  bucket: 'container',
  forcePathStyle: true,
  region: 'us-east-1',
  accessKey: 'reader',
  secretKey: 'synthetic',
};
const target = {
  host: database.host,
  port: database.port,
  database: database.db,
  endpoint: s3.endpoint,
  bucket: s3.bucket,
  forcePathStyle: true,
  region: s3.region,
};
const header = {
  v: 1,
  operationId: randomUUID(),
  cut: randomUUID(),
  target,
  namespace: 'demo',
  ownerId: randomUUID(),
  markerVersion: 'known',
  keyMarker: null,
  versionMarker: null,
  pepperId: 'fixture',
  pepperVersion: 'stable',
  challengeTtlSeconds: 180,
  activeKeyId: 'new',
  activeKeyVersion: 'fresh',
  historicalKeys: [],
  configurations: [{ id: randomUUID(), templateId: randomUUID(), version: 1, difficulties }],
};
const signal = new AbortController().signal;
const original = process.env;
beforeEach(() => {
  process.env = { APP_PROFILE: 'production', NODE_ENV: 'production' };
  mockFiles.realpath.mockImplementation(async (name: string) => name);
});
afterEach(() => {
  process.env = original;
  jest.restoreAllMocks();
  Object.values(mockFiles).forEach((fn) => fn.mockReset());
});

function input(row: unknown = header) {
  const stat = { isFile: () => true, nlink: 1n, size: 1000n, ctimeNs: 100n, mtimeNs: 200n };
  const source = {
    close: jest.fn(),
    stat: jest.fn().mockResolvedValue(stat),
    async *createReadStream() {
      yield Buffer.from(JSON.stringify(row) + '\n');
    },
  };
  mockFiles.open.mockResolvedValue(source);
  mockFiles.readFile.mockResolvedValue('13 1 4:6 / ' + manifest + ' ro,nosuid - tmpfs tmpfs ro\n');
  return { source, stat };
}
function output() {
  mockFiles.lstat.mockResolvedValue({ isDirectory: () => true, uid: 1000, mode: 0o700 });
  mockFiles.statfs.mockResolvedValue({ type: 0x01021994 });
  mockFiles.readdir.mockResolvedValue([]);
  const file = {
    stat: jest.fn().mockResolvedValue({ isFile: () => true, uid: 1000, mode: 0o600, nlink: 1 }),
    writeFile: jest.fn(),
    close: jest.fn(),
  };
  mockFiles.open.mockResolvedValue(file);
  return file;
}
function session() {
  const connected = jest.spyOn(Client.prototype, 'connect').mockImplementation(async () => undefined);
  const closed = jest.spyOn(Client.prototype, 'end').mockImplementation(async () => undefined);
  const sql: string[] = [];
  const observed = new Date();
  const columns = Object.entries(inspectionColumns.snapshot).flatMap(([table, names]) =>
    names.split(' ').map((column) => 'public.' + table + '.' + column),
  );
  const attempt = randomUUID();
  const identity = { safe: true, columns };
  jest.spyOn(Client.prototype, 'query').mockImplementation(async (statement: unknown) => {
    if (typeof statement !== 'string') throw new Error('UNEXPECTED_QUERY');
    sql.push(statement);
    if (statement.includes('pg_stat_ssl')) return { rows: [identity] };
    if (statement.includes('AS observed'))
      return {
        rows: [
          {
            observed,
            missing: 0,
            dueCount: 0,
            overdueMs: 0,
            publishedCount: 0,
            publishedAgeMs: 0,
            parkedCount: 0,
            expiredLeases: 0,
            expiredPreparing: 0,
            expiredDispatching: 0,
            oldestIntentMs: 0,
            invalidPublications: 0,
            lockouts5m: 0,
            unfinishedAttempts: 0,
          },
        ],
      };
    if (statement.includes('AS attempt_id'))
      return { rows: [{ attempt_id: attempt, kind: 'smtp_partial', finished_at: observed, resolved: false }] };
    if (/^(BEGIN|ROLLBACK|COMMIT)/.test(statement)) return { rows: [] };
    throw new Error('UNEXPECTED_QUERY');
  });
  return { sql, connected, closed, identity, attempt };
}

it('reserves private evidence only on an empty tmpfs with correct permissions', async () => {
  const file = output();
  const sample = { v: 1, sampleId: randomUUID(), cases: [] };
  mockFiles.statfs.mockResolvedValueOnce({ type: 0xdead });
  await expect(publishCases(sample, signal)).rejects.toThrow('SNAPSHOT_MOUNT_INVALID');
  mockFiles.readdir.mockResolvedValueOnce(['leftover']);
  await expect(publishCases(sample, signal)).rejects.toThrow('SNAPSHOT_MOUNT_INVALID');
  expect(mockFiles.open).not.toHaveBeenCalled();
  file.stat.mockResolvedValueOnce({ isFile: () => true, uid: 1000, mode: 0o644, nlink: 1 });
  await expect(publishCases(sample, signal)).rejects.toThrow('SNAPSHOT_OUTPUT_INVALID');
  expect(file.close).toHaveBeenCalledTimes(1);
  expect(file.writeFile).not.toHaveBeenCalled();
});
it('rolls back before reading any application rows with the wrong privileges', async () => {
  const db = session();
  db.identity.safe = false;
  const read = jest.fn();
  await expect(withInspection(database, 'snapshot', signal, (transaction) => transaction(read))).rejects.toThrow(
    'INSPECTION_ROLE_INVALID',
  );
  expect(db.sql[0]).toContain('REPEATABLE READ READ ONLY');
  expect(db.sql[0]).toContain('SET LOCAL row_security=off');
  expect(db.sql.at(-1)).toBe('ROLLBACK');
  expect(read).not.toHaveBeenCalled();
  expect(db.closed).toHaveBeenCalledTimes(1);
});
it('aborts the owned socket and closes even when a read is interrupted', async () => {
  const db = session();
  const cancellation = new AbortController();
  await expect(
    withInspection(database, 'snapshot', cancellation.signal, (transaction) =>
      transaction(async (client) => {
        const stream = client.connection.stream;
        cancellation.abort();
        expect(stream.destroyed).toBe(true);
        cancellation.signal.throwIfAborted();
      }),
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(db.sql.at(-1)).toBe('ROLLBACK');
  expect(db.closed).toHaveBeenCalledTimes(1);
});
it('publishes the same sample ID in both channels after committing the snapshot', async () => {
  const file = output(),
    db = session();
  jest.spyOn(profiles, 'readProfile').mockReturnValue({ database });
  const result = await inspect(['snapshot']);
  expect(result).toMatchObject({
    exit: 0,
    report: { v: 1, action: 'snapshot', code: 'OK', counters: { openPartial: 1, caseCount: 1 } },
  });
  expect(db.sql.at(-1)).toBe('COMMIT');
  expect(db.closed).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(result)).not.toContain(db.attempt);
  const privateData = JSON.parse(file.writeFile.mock.calls[0][0]);
  expect(privateData.cases[0].attempt_id).toBe(db.attempt);
  expect(result.report).toMatchObject({ sampleId: privateData.sampleId });
  expect(file.close).toHaveBeenCalledTimes(1);
});

it('refuses a writable mount and detects a file changed while consumed', async () => {
  const { source, stat } = input();
  const work = async (_: unknown, rows: AsyncIterable<unknown>) => {
    for await (const row of rows) throw new Error('UNEXPECTED_ROW:' + typeof row);
    return 42;
  };
  mockFiles.readFile.mockResolvedValueOnce('13 1 4:6 / ' + manifest + ' rw,nosuid - tmpfs tmpfs rw\n');
  await expect(withManifest(manifest, target, signal, work)).rejects.toThrow('INVALID_MANIFEST');
  expect(mockFiles.open).not.toHaveBeenCalled();
  await expect(withManifest(manifest, target, signal, work)).resolves.toBe(42);
  source.stat.mockResolvedValueOnce(stat).mockResolvedValueOnce({ ...stat, ctimeNs: 300n });
  await expect(withManifest(manifest, target, signal, work)).rejects.toThrow('INVENTORY_CHANGED');
  expect(source.close).toHaveBeenCalledTimes(2);
});
it('reports a destination mismatch without connecting or leaking identifiers', async () => {
  const { source } = input({ ...header, target: { ...target, host: 'other.invalid' } });
  const db = session();
  jest
    .spyOn(profiles, 'readProfile')
    .mockReturnValue({ host: { environment: 'production' }, database, s3, inspection: { manifestFile: manifest } });
  const report = await inspect(['verify-restore']);
  expect(report).toMatchObject({ exit: 2, report: { code: 'TARGET_MISMATCH', action: 'verify-restore' } });
  expect(JSON.stringify(report)).not.toContain('other.invalid');
  expect(db.connected).not.toHaveBeenCalled();
  expect(source.close).toHaveBeenCalledTimes(1);
});
