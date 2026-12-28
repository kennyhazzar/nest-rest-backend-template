import { readEvent, type WireEvent } from './events';

export const upperBoundsMs = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 15000, 30000, Infinity] as const;
export type Histogram = number[];
export const histogram = (): Histogram => upperBoundsMs.map(() => 0);

function observe(buckets: Histogram, ms: number) {
  buckets[upperBoundsMs.findIndex((bound) => ms <= bound)]++;
}

export function percentile99(buckets: Histogram) {
  if (buckets.length !== upperBoundsMs.length || buckets.some((n) => !Number.isSafeInteger(n) || n < 0))
    return undefined;
  const total = buckets.reduce((sum, n) => sum + n, 0);
  if (!total) return undefined;
  let rank = Math.ceil(total * 0.99);
  return upperBoundsMs.find((_, i) => (rank -= buckets[i]) <= 0);
}

export type Cursor = { seq: number; dropped: number; lastHeartbeat?: number };

/** Cursors belong to the registered service instances, and survive window boundaries.
 * A collector must retire a cursor only after confirming a managed replica removal.
 */
export function observationMissing(cursor: Cursor | undefined, registeredAt: number, now: number) {
  return now - (cursor?.lastHeartbeat ?? registeredAt) >= 45000;
}

/** One closed observation window. SQL snapshots are per deployment and never summed here. */
export class Measurements {
  readonly series = new Map<string, Histogram>();
  readonly auth = {
    calls: 0,
    technical: 0,
    rejected: 0,
    unknown: 0,
    lockedDenials: 0,
    blocked: 0,
    quotaUnavailable: 0,
    durations: histogram(),
  };
  readonly worker = { completed: 0, failed: 0, enqueueFailed: 0, keyUnavailable: 0 };
  gap = false;
  stopFailed = false;

  constructor(private readonly cursors: Map<string, Cursor>) {}

  accept(input: unknown, receivedAt: number) {
    const event = readEvent(input);
    if (!event) {
      this.gap = true;
      return;
    }
    const key = event.service + '/' + event.boot_id;
    const cursor = this.cursors.get(key) ?? { seq: 0, dropped: 0 };
    if (event.seq <= cursor.seq) return;
    if (event.seq !== cursor.seq + 1) this.gap = true;
    cursor.seq = event.seq;
    if ('dropped_count' in event) {
      if (event.dropped_count !== cursor.dropped) this.gap = true;
      cursor.dropped = event.dropped_count;
    }
    if (event.event === 'heartbeat') cursor.lastHeartbeat = receivedAt;
    this.cursors.set(key, cursor);
    this.measure(event);
  }

  private measure(event: WireEvent) {
    const metric = (key: string, ms: number) => {
      const buckets = this.series.get(key) ?? histogram();
      observe(buckets, ms);
      this.series.set(key, buckets);
    };
    switch (event.event) {
      case 'http_complete':
        metric(['http', event.method, event.route, event.status, event.outcome].join(' '), event.duration_ms);
        if (
          event.status === 429 &&
          event.method === 'POST' &&
          (event.route === '/api/v1/auth/login' || event.route === '/api/v1/auth/forgot-password')
        )
          this.auth.blocked++;
        break;
      case 'rpc_complete':
        metric(['rpc', event.side, event.rpc, event.outcome].join(' '), event.duration_ms);
        if (event.code === 'ACCOUNT_LOCKED') this.auth.lockedDenials++;
        if (event.outcome === 'peer_rejected') this.auth.rejected++;
        if (event.side === 'client') {
          this.auth.calls++;
          observe(this.auth.durations, event.duration_ms);
          if (event.outcome === 'refresh_unknown') this.auth.unknown++;
          if (['deadline', 'invalid_reply', 'transport_unavailable', 'internal'].includes(event.outcome))
            this.auth.technical++;
        }
        break;
      case 'quota':
        metric(['quota', event.operation, event.outcome].join(' '), event.duration_ms);
        if (event.outcome === 'quota_unavailable') this.auth.quotaUnavailable++;
        break;
      case 'worker':
        if (event.code === 'TICK_COMPLETED') this.worker.completed++;
        if (event.code === 'TICK_FAILED') this.worker.failed++;
        if (event.code === 'ENQUEUE_FAILED') this.worker.enqueueFailed++;
        if (event.code === 'KEY_UNAVAILABLE') this.worker.keyUnavailable++;
        break;
      case 'lifecycle':
        if (
          event.outcome === 'timeout' ||
          event.outcome === 'failed' ||
          (event.phase === 'exit' && (event.active_count > 0 || event.duration_ms > event.budget_ms))
        )
          this.stopFailed = true;
        break;
      case 'diagnostic':
        if (event.code === 'RUNTIME_FAILURE') this.stopFailed = true;
        if (event.code === 'INVALID_EVENT') this.gap = true;
    }
  }
}
