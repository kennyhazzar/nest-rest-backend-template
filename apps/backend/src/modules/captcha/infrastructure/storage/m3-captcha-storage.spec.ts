import { randomUUID, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@/common/drizzle/schema';
import { FileAdapter } from '@/modules/file/infrastructure/adapters/s3.adapter';
import { CaptchaSettings } from '../captcha-settings';
import { S3CaptchaAssetStorage } from './s3-captcha-asset-storage';

const owner = randomUUID(),
  keyId = randomUUID();
const hash = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const status = (n: number) => Object.assign(new Error('fixture'), { $metadata: { httpStatusCode: n } });
function fixture() {
  const settings = new CaptchaSettings(new ConfigService({ captcha: { pepperId: 'p1', storageNamespace: 'sandbox' } }));
  const body = Buffer.from('<svg/>');
  const db = { execute: jest.fn().mockResolvedValue({ rows: [{ ownerId: owner }] }) };
  const items = new Map<string, { body: Buffer; version: string }>();
  const files = {
    createObjectOnce: jest.fn(async (key: string, data: Buffer) => {
      if (items.has(key)) throw status(412);
      const version: string = randomUUID();
      items.set(key, { body: data, version });
      return { VersionId: version };
    }),
    download: jest.fn(async (key: string, version?: string) => {
      const item = items.get(key);
      if (!item || (version && version !== item.version)) throw status(404);
      return {
        Body: Readable.from(item.body),
        ContentLength: item.body.length,
        VersionId: item.version,
        ContentType: 'image/svg+xml',
      };
    }),
    bucketVersioning: jest.fn<Promise<string | undefined>, []>().mockResolvedValue('Enabled'),
    delete: jest.fn(async (key: string, version?: string) => {
      if (items.get(key)?.version === version) items.delete(key);
    }),
    listObjectVersions: jest.fn().mockResolvedValue({ Versions: [] }),
  };
  const storage = new S3CaptchaAssetStorage(
    files as unknown as FileAdapter,
    settings,
    db as unknown as NodePgDatabase<typeof schema>,
  );
  const key = storage.objectKey(keyId),
    put = () => storage.putObject({ key, body, contentType: 'image/svg+xml' });
  return { body, db, files, items, storage, key, put };
}
describe('CAPTCHA object namespace and immutable identity', () => {
  it('rechecks authority after storage preflight and leaves an object untouched after losing the lease', async () => {
    const f = fixture();
    const receipt = await f.put();
    const stillOwned = jest.fn().mockResolvedValue(false);
    await expect(f.storage.remove({ key: f.key, version: receipt.version }, stillOwned)).rejects.toThrow(
      'captcha.storage.lostOwnership',
    );
    expect(stillOwned).toHaveBeenCalledTimes(1);
    expect(f.files.delete).not.toHaveBeenCalled();
    expect(f.items.has(f.key)).toBe(true);
  });
  it('creates only once, verifies streamed bytes, and pins reads and deletion to the recovered version', async () => {
    const f = fixture(),
      receipt = await f.put();
    expect(await f.storage.inspect(f.key, hash(f.body), receipt.version)).toEqual(receipt);
    await expect(f.put()).rejects.toMatchObject({ $metadata: { httpStatusCode: 412 } });
    await expect(f.storage.inspect(f.key, hash(Buffer.from('different')))).rejects.toThrow('captcha.storage.integrity');
    const read = await f.storage.getObjectStream(f.key, receipt.version);
    expect(await FileAdapter.streamToBuffer(read.stream)).toEqual(f.body);
    await f.storage.remove({ key: f.key, version: receipt.version });
    expect(await f.storage.inspect(f.key, hash(f.body), receipt.version)).toBeNull();
    expect(f.files.delete.mock.calls[0].slice(0, 2)).toEqual([f.key, receipt.version]);
  });
  it('never mutates foreign keys, a mismatched namespace marker or an unbound nonempty prefix', async () => {
    const f = fixture();
    expect(() => f.storage.objectKey('../bad')).toThrow('captcha.storage.unowned');
    await expect(f.storage.remove({ key: 'outside/image', version: null })).rejects.toThrow('captcha.storage.unowned');
    await expect(
      f.storage.putObject({ key: 'other/captcha/v2/' + keyId + '.svg', body: f.body, contentType: 'svg' }),
    ).rejects.toThrow('captcha.storage.unowned');
    f.files.listObjectVersions.mockResolvedValue({ Versions: [{ Key: f.key }] });
    await expect(f.put()).rejects.toThrow('captcha.storage.unowned');
    f.items.set('sandbox/captcha/owner-v2', { body: Buffer.from(randomUUID()), version: randomUUID() });
    await expect(f.put()).rejects.toThrow('captcha.storage.unowned');
    expect(f.files.createObjectOnce).not.toHaveBeenCalled();
    expect(f.files.delete).not.toHaveBeenCalled();
  });
  it('fails closed under incompatible versioning, missing version IDs and oversized bodies', async () => {
    const f = fixture();
    await expect(
      f.storage.putObject({ key: f.key, body: Buffer.alloc(1024 * 1024 + 1), contentType: 'svg' }),
    ).rejects.toThrow('captcha.storage.oversized');
    f.files.bucketVersioning.mockResolvedValue('Suspended');
    await expect(f.put()).rejects.toThrow('captcha.storage.versioningSuspended');
    f.files.bucketVersioning.mockResolvedValue('Enabled');
    f.files.createObjectOnce.mockResolvedValueOnce({ VersionId: 'null' });
    await expect(f.put()).rejects.toThrow('captcha.storage.versionUnconfirmed');
    await expect(f.storage.remove({ key: f.key, version: null })).rejects.toThrow('captcha.storage.versionRequired');
    expect(f.files.delete).not.toHaveBeenCalled();
  });
  it('detects an ignored conditional and does not publish an adopted object with a conflicting body', async () => {
    const f = fixture();
    f.items.set('sandbox/captcha/owner-v2', { body: Buffer.from(owner), version: randomUUID() });
    f.files.createObjectOnce.mockResolvedValue({ VersionId: randomUUID() });
    await expect(f.put()).rejects.toThrow('captcha.storage.conditionalWriteUnsupported');
    f.items.set(f.key, { body: Buffer.alloc(1024 * 1024 + 1), version: randomUUID() });
    await expect(f.storage.inspect(f.key, hash(f.body))).rejects.toThrow('captcha.storage.oversized');
    f.items.set(f.key, { body: Buffer.from('different'), version: randomUUID() });
    await expect(f.storage.inspect(f.key, hash(f.body))).rejects.toThrow('captcha.storage.integrity');
  });
  it('lists only owned version identities with a bounded page cursor', async () => {
    const f = fixture();
    await f.put();
    const modified = new Date(),
      version = randomUUID(),
      nextVersion = randomUUID();
    f.files.listObjectVersions.mockResolvedValue({
      IsTruncated: true,
      NextKeyMarker: f.key,
      NextVersionIdMarker: nextVersion,
      Versions: [
        { Key: f.key, VersionId: version, LastModified: modified },
        { Key: 'another/captcha/v2/' + keyId + '.svg', LastModified: modified },
        { Key: 'sandbox/captcha/v2/not-a-uuid.svg', LastModified: modified },
      ],
      DeleteMarkers: [{ Key: f.key, VersionId: 'null', LastModified: modified }],
    });
    const page = await f.storage.list({ keyMarker: f.key, versionMarker: version });
    expect(page).toEqual({
      objects: [
        { key: f.key, version, modified },
        { key: f.key, version: null, modified },
      ],
      next: { keyMarker: f.key, versionMarker: nextVersion },
    });
  });
});
