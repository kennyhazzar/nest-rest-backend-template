import { elapsedMs } from '@libs/observability/events';
import { recordEvent } from '@libs/observability/logger';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { ServiceUnavailableException, type OnApplicationShutdown } from '@nestjs/common';
import { type ThrottlerOptions, type ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import Redis from 'ioredis';
import { closeRedis } from '@/options/redis-connection';

const limits = {
  login: { limit: 10, ttl: 60_000 },
  forgot: { limit: 3, ttl: 900_000 },
};
type Operation = keyof typeof limits;

function unavailable(): never {
  throw new ServiceUnavailableException('user.auth.dependencyUnavailable');
}

function canonicalIp(ip: string): string {
  if (typeof ip !== 'string' || ip.includes('%')) return unavailable();
  const version = isIP(ip);
  if (version === 4) return ip;
  if (version !== 6) return unavailable();
  const address = new URL('http://[' + ip + ']/').hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(address);
  if (!mapped) return address;
  const bytes = Buffer.alloc(4);
  bytes.writeUInt16BE(parseInt(mapped[1], 16), 0);
  bytes.writeUInt16BE(parseInt(mapped[2], 16), 2);
  return bytes.join('.');
}

export function authQuota(operation: Operation): ThrottlerOptions {
  const { limit, ttl } = limits[operation];
  return {
    ttl,
    limit,
    blockDuration: ttl,
    generateKey: (_context, ip) =>
      'quota:v1:' + operation + ':' + createHash('sha256').update(canonicalIp(ip)).digest('hex'),
  };
}

export function quotaNamespace(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(value)) throw new Error('quota.invalidNamespace');
  return value;
}

// A value is either a list of fixed-width admission timestamps (ties count) or one block deadline.
// Use Redis time and exactly one expiring write after validation. A rejected request never extends a block.
export const QUOTA_SCRIPT = `
local key, window, limit = KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2])
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local prior = redis.call('GET', key)
local active = {}
local function invalid() return redis.error_reply('INVALID_QUOTA_STATE') end
local function pack(ms) return string.format('%016.0f', ms) end
if prior then
  local ttl = redis.call('PTTL', key)
  local tag, data = string.sub(prior, 1, 3), string.sub(prior, 4)
  if ttl < 0 or ttl > window or #data == 0 or #data > 16 * limit or #data % 16 ~= 0 or not string.match(data, '^%d+$') then
    return invalid()
  end
  if tag == 'b1:' then
    if #data ~= 16 then return invalid() end
    local left = tonumber(data) - now
    if left > window or math.abs(left - ttl) > 100 then return invalid() end
    if left > 0 then return {limit+1, left} end
  elseif tag == 'h1:' then
    local last = 0
    for i = 1, #data, 16 do
      local ms = tonumber(string.sub(data, i, i+15))
      if ms < last or ms > now then return invalid() end
      last = ms
      if ms > now - window then active[#active+1] = ms end
    end
    if math.abs(last + window - now - ttl) > 100 then return invalid() end
  else
    return invalid()
  end
end
if #active == limit then
  redis.call('SET', key, 'b1:' .. pack(now + window), 'PX', window)
  return {limit+1, window}
end
active[#active+1] = now
local left = active[1] + window - now
for i = 1, #active do active[i] = pack(active[i]) end
redis.call('SET', key, 'h1:' .. table.concat(active), 'PX', window)
return {#active, left}
`;

type Counter = Pick<Redis, 'status' | 'eval' | 'disconnect'>;

/** ThrottlerModule exposes this instance as a Nest provider and calls its shutdown hook. */
export class AuthQuotaStorage implements ThrottlerStorage, OnApplicationShutdown {
  private readonly local = new ThrottlerStorageService();

  constructor(
    private readonly client: Counter,
    private readonly namespace: string,
  ) {
    quotaNamespace(namespace);
  }

  async increment(key: string, ttl: number, limit: number, blockDuration: number, name: string) {
    // All unmodified Nest keys are SHA-256 digests. A malformed reserved key must never fall back to local limits.
    if (/^[a-f0-9]{64}$/.test(key)) return this.local.increment(key, ttl, limit, blockDuration, name);
    const match = /^quota:v1:(login|forgot):([a-f0-9]{64})$/.exec(key);
    if (!match) return unavailable();
    const operation = match[1] as Operation;
    const start = performance.now();
    let outcome: 'quota_blocked' | 'quota_unavailable' | 'success' = 'quota_unavailable';
    try {
      if (this.client.status !== 'ready') return unavailable();
      const policy = limits[match[1] as Operation];
      if (name !== 'default' || limit !== policy.limit || ttl !== policy.ttl || blockDuration !== ttl)
        return unavailable();
      const fullKey = ['quota', 'v1', this.namespace, match[1], match[2]].join(':');
      let reply: unknown;
      try {
        reply = await this.client.eval(QUOTA_SCRIPT, 1, fullKey, ttl, limit);
      } catch {
        // The write might have succeeded. Neither replay it nor release this request to auth.
        return unavailable();
      }
      if (!Array.isArray(reply) || reply.length !== 2) return unavailable();
      const [totalHits, remaining] = reply as unknown[];
      if (
        typeof totalHits !== 'number' ||
        !Number.isInteger(totalHits) ||
        totalHits < 1 ||
        totalHits > limit + 1 ||
        typeof remaining !== 'number' ||
        !Number.isInteger(remaining) ||
        remaining < 1 ||
        remaining > ttl
      )
        return unavailable();
      const isBlocked = totalHits > limit;
      const timeToExpire = Math.ceil(remaining / 1000);
      outcome = isBlocked ? 'quota_blocked' : 'success';
      return { totalHits, isBlocked, timeToExpire, timeToBlockExpire: isBlocked ? timeToExpire : 0 };
    } finally {
      recordEvent({ event: 'quota', code: 'AUTH_QUOTA', operation, outcome, duration_ms: elapsedMs(start) });
    }
  }

  async onApplicationShutdown(): Promise<void> {
    this.local.onApplicationShutdown();
    if (this.client instanceof Redis) await closeRedis(this.client);
    else this.client.disconnect();
  }
}
