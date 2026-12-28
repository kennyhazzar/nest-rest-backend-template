import { createHash } from 'node:crypto';
import type { ExecutionContext } from '@nestjs/common';
import { ServiceUnavailableException } from '@nestjs/common';
import { authQuota, AuthQuotaStorage, QUOTA_SCRIPT, quotaNamespace } from '@/common/throttle/auth-quota';

function key(ip: string, operation: 'login' | 'forgot' = 'login') {
  return authQuota(operation).generateKey!({} as ExecutionContext, ip, 'default');
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

describe('Shared admission limits', () => {
  it('coalesces mapped IPv4 and equivalent IPv6 forms without storing a raw address', () => {
    const v4 = '192.0.2.86';
    expect(key(v4)).toBe('quota:v1:login:' + digest(v4));
    expect(key('::ffff:c000:256')).toBe(key(v4));
    expect(key('0:0:0:0:0:ffff:192.0.2.86')).toBe(key(v4));
    expect(key('2001:DB8:0000:000::1')).toBe(key('2001:db8::1'));
    expect(key('::1')).not.toBe(key('0.0.0.1'));
    expect(key(v4)).not.toBe(key(v4, 'forgot'));
    expect(key(v4)).not.toBe(key('192.0.2.87'));
    for (const ip of ['example.invalid', 'fe80::1%net0', '192.0.2.1, 198.51.100.1', '']) {
      expect(() => key(ip)).toThrow(ServiceUnavailableException);
    }
    for (const namespace of ['bad:*', 'prod.example', '', undefined, 'a'.repeat(64)]) {
      expect(() => quotaNamespace(namespace)).toThrow('quota.invalidNamespace');
    }
  });

  it('uses one EVAL per authenticated route admission and rounds Retry-After up to seconds', async () => {
    const client = {
      status: 'ready' as const,
      eval: jest.fn().mockResolvedValueOnce([1, 59999]).mockResolvedValueOnce([4, 1501]).mockResolvedValueOnce([4, 1]),
      disconnect: jest.fn(),
    };
    const storage = new AuthQuotaStorage(client, 'deployment-1');
    const ip = '192.0.2.100';
    await expect(storage.increment(key(ip), 60000, 10, 60000, 'default')).resolves.toEqual({
      totalHits: 1,
      timeToExpire: 60,
      timeToBlockExpire: 0,
      isBlocked: false,
    });
    expect(client.eval).toHaveBeenNthCalledWith(
      1,
      QUOTA_SCRIPT,
      1,
      'quota:v1:deployment-1:login:' + digest(ip),
      60000,
      10,
    );
    const forgot = () => storage.increment(key(ip, 'forgot'), 900000, 3, 900000, 'default');
    await expect(forgot()).resolves.toEqual({ totalHits: 4, timeToExpire: 2, timeToBlockExpire: 2, isBlocked: true });
    await expect(forgot()).resolves.toMatchObject({ timeToBlockExpire: 1, isBlocked: true });
    expect(client.eval).toHaveBeenNthCalledWith(
      2,
      QUOTA_SCRIPT,
      1,
      'quota:v1:deployment-1:forgot:' + digest(ip),
      900000,
      3,
    );
    expect(client.eval).toHaveBeenCalledTimes(3);
    await storage.onApplicationShutdown();
    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });

  it('keeps only normal Nest keys local even when the shared store is unavailable', async () => {
    const client = { status: 'connecting' as 'connecting' | 'ready', eval: jest.fn(), disconnect: jest.fn() };
    const storage = new AuthQuotaStorage(client, 'blue');
    const login = key('2001:db8::2');
    try {
      await expect(storage.increment(digest('normal-key'), 60000, 100, 60000, 'default')).resolves.toMatchObject({
        isBlocked: false,
        totalHits: 1,
      });
      await expect(storage.increment(login, 60000, 10, 60000, 'default')).rejects.toThrow(ServiceUnavailableException);
      client.status = 'ready';
      for (const invalid of ['quota:v1:unexpected:' + digest('x'), 'quota:v1:login:other', '']) {
        await expect(storage.increment(invalid, 60000, 10, 60000, 'default')).rejects.toThrow(
          ServiceUnavailableException,
        );
      }
      await expect(storage.increment(login, 60000, 11, 60000, 'default')).rejects.toThrow(ServiceUnavailableException);
      expect(client.eval).not.toHaveBeenCalled();
    } finally {
      await storage.onApplicationShutdown();
    }
  });

  it('does not retry or admit clients after a lost response or corrupt reply', async () => {
    const client = { status: 'ready' as const, eval: jest.fn(), disconnect: jest.fn() };
    const storage = new AuthQuotaStorage(client, 'green');
    const take = () => storage.increment(key('::1'), 60000, 10, 60000, 'default');
    client.eval.mockRejectedValueOnce(new Error('unavailable'));
    await expect(take()).rejects.toThrow(ServiceUnavailableException);
    expect(client.eval).toHaveBeenCalledTimes(1);
    for (const invalid of [null, [], [1], [1, 1, 1], ['2', 5], [12, 1], [0, 1], [1, 0], [1, 60001], [1, 1.1]]) {
      client.eval.mockResolvedValueOnce(invalid);
      await expect(take()).rejects.toThrow(ServiceUnavailableException);
    }
    await storage.onApplicationShutdown();
  });
});
