import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import * as schema from '@/common/drizzle/schema';
import { FileAdapter } from '@/modules/file/infrastructure/adapters/s3.adapter';
import {
  CaptchaAssetStoragePort,
  CaptchaObject,
  ObjectCursor,
  PutCaptchaObjectInput,
} from '../../application/ports/captcha.ports';
import { CaptchaSettings } from '../captcha-settings';

const UUID_KEY = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.svg$/;
const MAX_IMAGE_BYTES = 1024 * 1024;
function status(e: unknown): number | undefined {
  return typeof e === 'object' && e !== null && '$metadata' in e
    ? (e.$metadata as { httpStatusCode?: number })?.httpStatusCode
    : undefined;
}

@Injectable()
export class S3CaptchaAssetStorage extends CaptchaAssetStoragePort {
  private readonly prefix: string;
  private checkedConditional = false;
  private ownership: Promise<void> | null = null;
  constructor(
    private readonly files: FileAdapter,
    private readonly settings: CaptchaSettings,
    @Inject(DRIZZLE_CONNECTION) private readonly db: NodePgDatabase<typeof schema>,
    @Optional() private readonly lifecycle?: RuntimeLifecycle,
  ) {
    super();
    this.prefix = settings.namespace + '/captcha/v2/';
  }
  private async requireOwnership(): Promise<void> {
    this.lifecycle?.signal.throwIfAborted();
    const pending = (this.ownership ??= this.bindNamespace());
    try {
      await pending;
    } finally {
      if (this.ownership === pending) this.ownership = null;
    }
  }
  private async bindNamespace() {
    const n = this.settings.namespace;
    await this.db.execute(sql`INSERT INTO captcha_gc_cursor(namespace) VALUES(${n}) ON CONFLICT DO NOTHING`);
    const record = await this.db.execute<{ ownerId: string }>(
      sql`SELECT "ownerId" FROM captcha_gc_cursor WHERE namespace=${n}`,
    );
    const owner = record.rows[0].ownerId;
    const key = n + '/captcha/owner-v2';
    const read = async () => {
      try {
        const marker = await this.files.download(key, undefined, AbortSignal.timeout(10_000));
        const stream = marker.Body as Readable | undefined;
        if (!stream) throw new Error('captcha.storage.unowned');
        try {
          if (marker.ContentLength !== 36) throw new Error('captcha.storage.unowned');
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const piece of stream) {
            const bytes = Buffer.from(piece);
            size += bytes.length;
            if (size > 36) throw new Error('captcha.storage.unowned');
            chunks.push(bytes);
          }
          if (Buffer.concat(chunks).toString('ascii') !== owner) throw new Error('captcha.storage.unowned');
        } finally {
          stream.destroy();
        }
        return true;
      } catch (e) {
        if (status(e) === 404) return false;
        throw e;
      }
    };
    if (await read()) return;
    const existing = await this.files.listObjectVersions(this.prefix);
    if (existing.Versions?.length || existing.DeleteMarkers?.length) {
      if (await read()) return;
      throw new Error('captcha.storage.unowned');
    }
    try {
      await this.files.createObjectOnce(key, Buffer.from(owner, 'ascii'), 'text/plain');
    } catch (e) {
      if (status(e) !== 412 && status(e) !== 409) throw e;
    }
    if (!(await read())) throw new Error('captcha.storage.unowned');
  }
  private async checkConditional(input: PutCaptchaObjectInput) {
    if (this.checkedConditional) return;
    try {
      await this.files.createObjectOnce(input.key, input.body, input.contentType);
    } catch (e) {
      if (status(e) !== 412) throw e;
      this.checkedConditional = true;
      return;
    }
    throw new Error('captcha.storage.conditionalWriteUnsupported');
  }
  objectKey(id: string): string {
    const key = this.prefix + id + '.svg';
    this.requireOwnedKey(key);
    return key;
  }
  private requireOwnedKey(key: string): void {
    if (!key.startsWith(this.prefix) || !UUID_KEY.test(key.slice(this.prefix.length)))
      throw new Error('captcha.storage.unowned');
  }
  private async versioning() {
    const state = await this.files.bucketVersioning();
    if (state === 'Suspended') throw new Error('captcha.storage.versioningSuspended');
    return state === 'Enabled';
  }
  async putObject(input: PutCaptchaObjectInput): Promise<{ version: string | null }> {
    this.requireOwnedKey(input.key);
    if (input.body.length > MAX_IMAGE_BYTES) throw new Error('captcha.storage.oversized');
    await this.requireOwnership();
    const versioned = await this.versioning();
    this.lifecycle?.drainingSignal.throwIfAborted();
    const response = await this.files.createObjectOnce(input.key, input.body, input.contentType);
    if (versioned && (!response.VersionId || response.VersionId === 'null'))
      throw new Error('captcha.storage.versionUnconfirmed');
    await this.checkConditional(input);
    return { version: response.VersionId ?? null };
  }
  async inspect(key: string, digest: string, version?: string | null): Promise<{ version: string | null } | null> {
    this.requireOwnedKey(key);
    await this.requireOwnership();
    try {
      const o = await this.files.download(key, version ?? undefined, AbortSignal.timeout(10_000));
      if (!o.Body) throw new Error('captcha.storage.empty');
      const stream = o.Body as Readable;
      const hash = createHash('sha256');
      let size = 0;
      const chunks: Buffer[] = [];
      const needProof = !this.checkedConditional;
      try {
        if ((o.ContentLength ?? 0) > MAX_IMAGE_BYTES) throw new Error('captcha.storage.oversized');
        for await (const part of stream) {
          const chunk: Buffer = Buffer.isBuffer(part) ? part : Buffer.from(part);
          size += chunk.length;
          if (size > MAX_IMAGE_BYTES) throw new Error('captcha.storage.oversized');
          hash.update(chunk);
          if (needProof) chunks.push(chunk);
        }
      } finally {
        stream.destroy();
      }
      if (!size || hash.digest('hex') !== digest) throw new Error('captcha.storage.integrity');
      if (needProof)
        await this.checkConditional({
          key,
          contentType: o.ContentType ?? 'image/svg+xml',
          body: Buffer.concat(chunks),
        });
      if ((await this.versioning()) && (!o.VersionId || o.VersionId === 'null'))
        throw new Error('captcha.storage.versionUnconfirmed');
      return { version: o.VersionId ?? null };
    } catch (e) {
      if (status(e) === 404) return null;
      throw e;
    }
  }
  async getObjectStream(key: string, version?: string | null): Promise<{ stream: Readable; contentType?: string }> {
    // Existing pending legacy challenges may still read their original key during a coordinated drain.
    const o = await this.files.download(key, version ?? undefined, AbortSignal.timeout(10_000));
    if (!o.Body) throw new Error('captcha.storage.empty');
    return { stream: o.Body as Readable, contentType: o.ContentType };
  }
  async remove(object: CaptchaObject, stillOwned?: () => Promise<boolean>): Promise<void> {
    this.requireOwnedKey(object.key);
    await this.requireOwnership();
    if (!object.version && (await this.versioning())) throw new Error('captcha.storage.versionRequired');
    // Namespace binding and version checks involve I/O. Recheck the lease immediately before deletion.
    if (stillOwned && !(await stillOwned())) throw new Error('captcha.storage.lostOwnership');
    this.lifecycle?.drainingSignal.throwIfAborted();
    await this.files.delete(object.key, object.version ?? undefined, AbortSignal.timeout(10_000));
  }
  async list(cursor: ObjectCursor) {
    await this.requireOwnership();
    const response = await this.files.listObjectVersions(this.prefix, cursor.keyMarker, cursor.versionMarker);
    const objects: Array<CaptchaObject & { modified: Date }> = [];
    for (const obj of [...(response.Versions ?? []), ...(response.DeleteMarkers ?? [])]) {
      if (!obj.Key?.startsWith(this.prefix) || !UUID_KEY.test(obj.Key.slice(this.prefix.length)) || !obj.LastModified)
        continue;
      objects.push({
        key: obj.Key,
        version: obj.VersionId && obj.VersionId !== 'null' ? obj.VersionId : null,
        modified: obj.LastModified,
      });
    }
    return {
      objects,
      next: response.IsTruncated
        ? { keyMarker: response.NextKeyMarker, versionMarker: response.NextVersionIdMarker }
        : {},
    };
  }
}
