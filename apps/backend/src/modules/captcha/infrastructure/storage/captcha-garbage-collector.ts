import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import { sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import * as schema from '@/common/drizzle/schema';
import { resolveRetentionPolicy } from '@/modules/retention/retention-policy';
import { CaptchaAssetStoragePort } from '../../application/ports/captcha.ports';
import { CaptchaSettings } from '../captcha-settings';

type GarbageAsset = {
  id: string;
  storageKey: string;
  objectVersionId: string | null;
  contentSHA256: string;
  gcGeneration: number;
};
@Injectable()
export class CaptchaGarbageCollector implements OnModuleDestroy {
  private readonly grace: number;
  private running: Promise<void> | null = null;
  private stopped = false;
  private readonly logger = new Logger(CaptchaGarbageCollector.name);
  constructor(
    @Inject(DRIZZLE_CONNECTION) private readonly db: NodePgDatabase<typeof schema>,
    private readonly storage: CaptchaAssetStoragePort,
    private readonly settings: CaptchaSettings,
    config: ConfigService,
    @Optional() private readonly lifecycle?: RuntimeLifecycle,
  ) {
    lifecycle?.onDrain(() => {
      this.stopped = true;
    });
    this.grace = resolveRetentionPolicy(config.get<unknown>('retention')).assetGraceDays;
  }

  @Interval(60_000)
  async sweep(): Promise<void> {
    if (this.running || this.stopped || this.lifecycle?.accepting === false) return;
    this.running = this.lifecycle ? this.lifecycle.track('captcha.gc', () => this.collect()) : this.collect();
    try {
      await this.running;
    } catch {
      this.logger.warn('captcha.gc.deferred');
    } finally {
      this.running = null;
    }
  }
  async onModuleDestroy() {
    this.stopped = true;
    await this.running?.catch(() => undefined);
  }

  private async collect() {
    // Retiring a config fences any former builder. Cancel remaining work incrementally.
    await this.db
      .execute(sql`WITH due AS (SELECT b.id FROM captcha_build_slot b JOIN captcha_config c ON c.id=b."configId"
      WHERE c.state='retired' AND b.state IN ('claimed','pending') ORDER BY b.id LIMIT 100 FOR UPDATE OF b SKIP LOCKED)
      UPDATE captcha_build_slot b SET state='cancelled',generation=generation+1,owner=NULL,"leaseUntil"=NULL,"finishedAt"=CURRENT_TIMESTAMP
      FROM due WHERE b.id=due.id`);
    if (this.stopped) return;
    const grace = sql`CURRENT_TIMESTAMP-${this.grace}::integer*interval '1 day'`;
    const batch = await this.db
      .execute<GarbageAsset>(sql`WITH due AS (SELECT a.id FROM captcha_asset a JOIN captcha_config c ON c.id=a."configId"
      WHERE a."identityVersion"='v2'
      AND NOT EXISTS(SELECT 1 FROM captcha_challenge h WHERE h."assetId"=a.id)
      AND NOT EXISTS(SELECT 1 FROM captcha_build_slot b WHERE b.id=a."slotId" AND b.state IN ('pending','claimed'))
      AND ((a.state='gc_pending' AND a."gcDueAt"<=clock_timestamp())
        OR (a.state IN ('abandoned','used','expired','archived') AND coalesce(a."gcDueAt",a."expiresAt") < ${grace})
        OR (a.state='available' AND (a."expiresAt" < ${grace} OR (c.state='retired' AND c."retiredAt" < ${grace})))
        OR (a.state IN ('staging','reserved') AND a."expiresAt" < ${grace}))
      ORDER BY a."gcDueAt" NULLS LAST,a.id LIMIT 2 FOR UPDATE OF a SKIP LOCKED)
      UPDATE captcha_asset a SET state='gc_pending',"gcGeneration"="gcGeneration"+1,"gcDueAt"=clock_timestamp()+interval '60 seconds'
      FROM due WHERE a.id=due.id RETURNING a.id,a."storageKey",a."objectVersionId",a."contentSHA256",a."gcGeneration"`);
    if (this.stopped) return;
    const removed = await Promise.allSettled(batch.rows.map((row) => this.removeAsset(row)));
    if (removed.some((r) => r.status === 'rejected')) this.logger.warn('captcha.gc.assetDeferred');
    if (!this.stopped) await this.scanNamespace();
  }

  private async removeAsset(row: GarbageAsset) {
    if (this.storage.objectKey(row.id) !== row.storageKey) throw new Error('captcha.storage.unowned');
    const claim = sql`id=${row.id} AND state='gc_pending' AND "gcGeneration"=${row.gcGeneration}
      AND "gcDueAt" > clock_timestamp()
      AND NOT EXISTS(SELECT 1 FROM captcha_challenge h WHERE h."assetId"=${row.id})`;
    const owned = await this.db.execute(sql`SELECT id FROM captcha_asset WHERE ${claim}`);
    if (this.stopped || !owned.rowCount) return;
    // Unconfirmed PUTs have no recorded VersionId. Recover it from the exact digest before removal.
    const receipt = row.objectVersionId
      ? { version: row.objectVersionId }
      : await this.storage.inspect(row.storageKey, row.contentSHA256);
    if (this.stopped) return;
    if (receipt)
      await this.storage.remove({ key: row.storageKey, version: receipt.version }, async () => {
        const current = await this.db.execute(sql`SELECT id FROM captcha_asset WHERE ${claim}
        AND "gcDueAt" > clock_timestamp() + interval '12 seconds'`);
        return !this.stopped && current.rowCount === 1;
      });
    await this.db.execute(sql`DELETE FROM captcha_asset WHERE ${claim}`);
  }

  private async scanNamespace() {
    const n = this.settings.namespace;
    await this.db.execute(sql`INSERT INTO captcha_gc_cursor(namespace) VALUES(${n}) ON CONFLICT DO NOTHING`);
    if (this.stopped) return;
    const [{ keyMarker, versionMarker }] = (
      await this.db.execute<{ keyMarker: string | null; versionMarker: string | null }>(
        sql`SELECT "keyMarker","versionMarker" FROM captcha_gc_cursor WHERE namespace=${n}`,
      )
    ).rows;
    if (this.stopped) return;
    const start = await this.db.execute<{ cutoffMs: number }>(
      sql`SELECT (EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP-${this.grace}::integer*interval '1 day'))*1000)::float8 AS "cutoffMs"`,
    );
    if (this.stopped) return;
    const page = await this.storage.list({
      keyMarker: keyMarker ?? undefined,
      versionMarker: versionMarker ?? undefined,
    });
    for (const obj of page.objects) {
      if (this.stopped) return;
      const cutoff = start.rows[0].cutoffMs;
      if (!Number.isFinite(cutoff) || !(obj.modified.getTime() < cutoff)) continue;
      // Any recorded asset, including staging or a different version at the same key, protects the key.
      const unclaimed = async () => {
        const owner = await this.db.execute(sql`SELECT id FROM captcha_asset WHERE "storageKey"=${obj.key} LIMIT 1`);
        return !this.stopped && owner.rowCount === 0;
      };
      if (await unclaimed()) await this.storage.remove(obj, unclaimed);
    }
    if (this.stopped) return;
    await this.db
      .execute(sql`UPDATE captcha_gc_cursor SET "keyMarker"=${page.next.keyMarker ?? null},"versionMarker"=${page.next.versionMarker ?? null},"updatedAt"=CURRENT_TIMESTAMP
      WHERE namespace=${n} AND "keyMarker" IS NOT DISTINCT FROM ${keyMarker} AND "versionMarker" IS NOT DISTINCT FROM ${versionMarker}`);
  }
}
