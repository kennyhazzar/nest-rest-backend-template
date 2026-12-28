import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { GetBucketVersioningCommand, GetObjectCommand, ListObjectVersionsCommand, S3Client } from '@aws-sdk/client-s3';
import {
  maxBytes,
  maxObjects,
  requireMatch,
  RestoreMismatch,
  type InventoryObject,
  type RestoreHeader,
} from './restore-manifest';

const perRead = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(10000)]);

export async function* listVersions(client: S3Client, header: RestoreHeader, signal: AbortSignal) {
  const Bucket = header.target.bucket;
  const mode = await client.send(new GetBucketVersioningCommand({ Bucket }), { abortSignal: perRead(signal) });
  requireMatch(mode.Status === 'Enabled', 'STORAGE_VERSIONING_DISABLED');
  let KeyMarker: string | undefined, VersionIdMarker: string | undefined;
  let previous = '',
    count = 0,
    marker = false;
  do {
    const page = await client.send(
      new ListObjectVersionsCommand({
        Bucket,
        Prefix: header.namespace + '/captcha/',
        KeyMarker,
        VersionIdMarker,
        MaxKeys: 256,
      }),
      { abortSignal: perRead(signal) },
    );
    requireMatch(typeof page.IsTruncated === 'boolean', 'INVENTORY_MISMATCH');
    requireMatch(!page.DeleteMarkers?.length, 'STORAGE_DELETE_MARKER');
    for (const entry of page.Versions ?? []) {
      requireMatch(
        ++count <= maxObjects + 1 && entry.Key && entry.Key > previous && entry.IsLatest === true,
        'STORAGE_EXTRA_VERSION',
      );
      previous = entry.Key;
      if (entry.Key === header.namespace + '/captcha/owner-v2') {
        requireMatch(entry.VersionId === header.markerVersion && entry.Size === 36, 'STORAGE_OWNER_MISMATCH');
        marker = true;
      } else {
        requireMatch(marker, 'STORAGE_OWNER_MISMATCH');
        yield { key: entry.Key, version: entry.VersionId, size: entry.Size };
      }
    }
    if (!page.IsTruncated) break;
    requireMatch(
      page.Versions?.length &&
        page.NextKeyMarker &&
        page.NextVersionIdMarker &&
        (page.NextKeyMarker !== KeyMarker || page.NextVersionIdMarker !== VersionIdMarker),
      'INVENTORY_MISMATCH',
    );
    KeyMarker = page.NextKeyMarker;
    VersionIdMarker = page.NextVersionIdMarker;
  } while (true);
  requireMatch(marker, 'STORAGE_OWNER_MISMATCH');
}

export async function verifyObject(
  client: S3Client,
  header: RestoreHeader,
  signal: AbortSignal,
  object?: InventoryObject,
) {
  const abortSignal = perRead(signal);
  const marker = !object;
  const expected = object ?? {
    key: header.namespace + '/captcha/owner-v2',
    version: header.markerVersion,
    size: 36,
    sha256: createHash('sha256').update(header.ownerId, 'ascii').digest('hex'),
  };
  const error = marker ? 'STORAGE_OWNER_MISMATCH' : 'STORAGE_VERSION_MISMATCH';
  try {
    const response = await client.send(
      new GetObjectCommand({
        Bucket: header.target.bucket,
        Key: expected.key,
        ...(marker ? {} : { VersionId: expected.version }),
      }),
      { abortSignal },
    );
    const body = response.Body as Readable | undefined;
    requireMatch(body, error);
    const stop = () => body.destroy(new Error('READ_TIMEOUT'));
    abortSignal.addEventListener('abort', stop, { once: true });
    try {
      abortSignal.throwIfAborted();
      requireMatch(response.VersionId === expected.version && !response.DeleteMarker, error);
      requireMatch(response.ContentLength === expected.size, marker ? error : 'STORAGE_SIZE_MISMATCH');
      const hash = createHash('sha256');
      let length = 0;
      for await (const part of body) {
        abortSignal.throwIfAborted();
        if (!Buffer.isBuffer(part)) throw new Error('INVALID_STREAM');
        length += part.length;
        requireMatch(length <= expected.size && length <= maxBytes, marker ? error : 'STORAGE_SIZE_MISMATCH');
        hash.update(part);
      }
      requireMatch(length === expected.size, marker ? error : 'STORAGE_SIZE_MISMATCH');
      requireMatch(hash.digest('hex') === expected.sha256, marker ? error : 'STORAGE_DIGEST_MISMATCH');
    } finally {
      abortSignal.removeEventListener('abort', stop);
      body.destroy();
    }
  } catch (cause) {
    if (
      cause instanceof Error &&
      '$metadata' in cause &&
      (cause.$metadata as { httpStatusCode?: number })?.httpStatusCode === 404
    )
      throw new RestoreMismatch(error);
    throw cause;
  }
}
