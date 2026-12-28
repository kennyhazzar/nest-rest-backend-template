import { constants } from 'node:fs';
import { open, readFile, realpath } from 'node:fs/promises';
import { TextDecoder } from 'node:util';

export const maxObjects = 100000;
export const maxBytes = 1024 * 1024;
export const difficulties = ['easy', 'hard', 'medium'];

type Failure =
  | 'TARGET_MISMATCH'
  | 'HISTORY_MISMATCH'
  | 'SEED_MISMATCH'
  | 'KEY_SET_INCOMPLETE'
  | 'WRITE_KEY_REUSED'
  | 'PEPPER_MISMATCH'
  | 'CONFIGURATION_MISMATCH'
  | 'STOCK_LOW'
  | 'INVENTORY_MISMATCH'
  | 'INVENTORY_CHANGED'
  | 'INCOMPLETE_GENERATION'
  | 'STORAGE_OWNER_MISMATCH'
  | 'STORAGE_VERSIONING_DISABLED'
  | 'STORAGE_VERSION_MISMATCH'
  | 'STORAGE_SIZE_MISMATCH'
  | 'STORAGE_DIGEST_MISMATCH'
  | 'STORAGE_EXTRA_VERSION'
  | 'STORAGE_DELETE_MARKER';

export class RestoreMismatch extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

export function requireMatch(value: unknown, code: Failure): asserts value {
  if (!value) throw new RestoreMismatch(code);
}

export type InventoryObject = { key: string; version: string; size: number; sha256: string };
export type RestoreTarget = {
  host: string;
  port: number;
  database: string;
  endpoint: string;
  bucket: string;
  region: string;
  forcePathStyle: boolean;
};
export type RestoreHeader = {
  v: 1;
  operationId: string;
  cut: string;
  target: RestoreTarget;
  namespace: string;
  ownerId: string;
  markerVersion: string;
  keyMarker: string | null;
  versionMarker: string | null;
  pepperId: string;
  pepperVersion: string;
  challengeTtlSeconds: number;
  activeKeyId: string;
  activeKeyVersion: string;
  historicalKeys: { id: string; version: string }[];
  configurations: { id: string; templateId: string; version: number; difficulties: string[] }[];
};

function valid(value: unknown): asserts value {
  if (!value) throw new Error('INVALID_MANIFEST');
}
function exact(row: unknown, names: string): asserts row is Record<string, unknown> {
  const keys = names.split(' ');
  valid(
    row &&
      typeof row === 'object' &&
      !Array.isArray(row) &&
      keys.length === Object.keys(row).length &&
      keys.every((k) => Object.hasOwn(row, k)),
  );
}
function text(value: unknown): value is string {
  return typeof value === 'string' && /^[!-~]{1,1024}$/.test(value) && value !== 'null';
}
function uuid(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}
function keyId(value: unknown) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}

export function parseHeader(row: unknown, target: RestoreTarget): RestoreHeader {
  exact(
    row,
    'v operationId cut target namespace ownerId markerVersion keyMarker versionMarker pepperId pepperVersion challengeTtlSeconds activeKeyId activeKeyVersion historicalKeys configurations',
  );
  valid(row.v === 1 && uuid(row.operationId) && uuid(row.cut) && uuid(row.ownerId) && text(row.markerVersion));
  const destination = row.target;
  exact(destination, 'host port database endpoint bucket region forcePathStyle');
  requireMatch(
    Object.entries(target).every(([name, value]) => value === destination[name]),
    'TARGET_MISMATCH',
  );
  valid(
    text(row.namespace) &&
      /^[a-z0-9][a-z0-9-]{0,62}$/.test(row.namespace) &&
      typeof row.pepperId === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(row.pepperId) &&
      text(row.pepperVersion) &&
      keyId(row.activeKeyId) &&
      text(row.activeKeyVersion) &&
      typeof row.challengeTtlSeconds === 'number' &&
      Number.isInteger(row.challengeTtlSeconds) &&
      row.challengeTtlSeconds > 0 &&
      row.challengeTtlSeconds <= 3600 &&
      (row.keyMarker === null || text(row.keyMarker)) &&
      (row.versionMarker === null || text(row.versionMarker)),
  );
  valid(Array.isArray(row.historicalKeys) && Array.isArray(row.configurations) && row.configurations.length);
  const keys = new Set<string>(),
    versions = new Set<string>();
  for (const key of row.historicalKeys as unknown[]) {
    exact(key, 'id version');
    valid(text(key.id) && keyId(key.id) && text(key.version) && !keys.has(key.id) && !versions.has(key.version));
    requireMatch(key.id !== row.activeKeyId && key.version !== row.activeKeyVersion, 'WRITE_KEY_REUSED');
    keys.add(key.id);
    versions.add(key.version);
  }
  const ids = new Set<unknown>();
  for (const config of row.configurations as unknown[]) {
    exact(config, 'id templateId version difficulties');
    valid(
      uuid(config.id) &&
        uuid(config.templateId) &&
        !ids.has(config.id) &&
        typeof config.version === 'number' &&
        Number.isSafeInteger(config.version) &&
        config.version > 0 &&
        JSON.stringify(config.difficulties) === JSON.stringify(difficulties),
    );
    ids.add(config.id);
  }
  return row as RestoreHeader;
}

// The compact JSON representation disallows ambiguous duplicate member names.
export async function* records(chunks: AsyncIterable<Buffer>, signal: AbortSignal) {
  let pending = Buffer.alloc(0);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let count = 0;
  for await (const chunk of chunks) {
    signal.throwIfAborted();
    let start = 0;
    for (;;) {
      const next = chunk.indexOf(10, start);
      const part = chunk.subarray(start, next < 0 ? chunk.length : next);
      valid(pending.length + part.length <= 4096);
      pending = Buffer.concat([pending, part]);
      if (next < 0) break;
      valid(++count <= maxObjects + 1);
      const line = decoder.decode(pending);
      const value: unknown = JSON.parse(line);
      valid(JSON.stringify(value) === line);
      yield value;
      start = next + 1;
      pending = Buffer.alloc(0);
    }
  }
  valid(count > 0 && !pending.length);
}

export async function* objectRecords(input: AsyncIterable<unknown>, namespace: string) {
  let previous = '';
  const prefix = namespace + '/captcha/v2/';
  for await (const row of input) {
    exact(row, 'key version size sha256');
    valid(
      text(row.key) &&
        row.key.startsWith(prefix) &&
        row.key.endsWith('.svg') &&
        uuid(row.key.slice(prefix.length, -4)) &&
        row.key > previous &&
        text(row.version) &&
        typeof row.size === 'number' &&
        Number.isInteger(row.size) &&
        row.size > 0 &&
        row.size <= maxBytes &&
        text(row.sha256) &&
        /^[a-f0-9]{64}$/.test(row.sha256),
    );
    previous = row.key;
    yield row as InventoryObject;
  }
}

// A fixed Linux mount and a single filename exclude parent traversal and symlink aliases.
export async function withManifest<T>(
  path: string,
  target: RestoreTarget,
  signal: AbortSignal,
  work: (header: RestoreHeader, inventory: AsyncIterable<InventoryObject>) => Promise<T>,
) {
  valid(/^\/run\/secrets\/template\/[A-Za-z0-9_-]{1,100}\.ndjson$/.test(path) && (await realpath(path)) === path);
  const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n').map((line) => line.split(' '));
  const mount = mounts
    .filter((fields) => fields[4] === path || fields[4] === '/run/secrets/template')
    .sort((a, b) => b[4].length - a[4].length)[0];
  valid(mount?.[5]?.split(',').includes('ro'));
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = await file.stat({ bigint: true });
    valid(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= BigInt((maxObjects + 1) * 4097));
    const input = records(file.createReadStream({ autoClose: false, signal }), signal);
    try {
      const header = parseHeader((await input.next()).value, target);
      const result = await work(header, objectRecords(input, header.namespace));
      const after = await file.stat({ bigint: true });
      requireMatch(
        before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs && before.size === after.size,
        'INVENTORY_CHANGED',
      );
      return result;
    } finally {
      await input.return(undefined);
    }
  } finally {
    await file.close();
  }
}
