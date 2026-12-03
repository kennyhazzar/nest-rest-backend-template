import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PayloadVault, canonicalJson } from '@libs/delivery/payload-vault';

describe('Ephemeral delivery payload envelope', () => {
  const make = (activeKeyId: string, keys: Record<string, string>) =>
    new PayloadVault(new ConfigService({ delivery: { payload: { activeKeyId, keys } } }));
  const previous = randomBytes(32).toString('base64'),
    current = randomBytes(32).toString('base64');
  const id = {
    mailId: randomUUID(),
    to: 'fixture@example.test',
    recipientUserId: randomUUID(),
    expectedEpoch: 2,
    recoveryId: randomUUID(),
    purpose: 'recovery_user',
    expiresAt: new Date(),
  };
  it('survives restart and overlap rotation, authenticating the complete intent binding', () => {
    const producer = make('previous', { previous }),
      worker = make('current', { previous, current });
    const plain = randomBytes(32);
    const sealed = producer.seal(id, plain, 11n);
    expect(worker.open(id, sealed).equals(plain)).toBe(true);
    expect(worker.seal(id, plain, 12n).nonce.equals(sealed.nonce)).toBe(false);
    for (const changed of [
      { mailId: randomUUID() },
      { purpose: 'direct' },
      { recipientUserId: null },
      { recoveryId: null },
      { expectedEpoch: 3 },
      { to: 'other@example.test' },
      { expiresAt: new Date(id.expiresAt.getTime() + 1) },
    ])
      expect(() => worker.open({ ...id, ...changed }, sealed)).toThrow('integrity_failure');
    for (const changed of [
      { format: 2 },
      { tag: randomBytes(16) },
      { nonce: randomBytes(12) },
      { ciphertext: randomBytes(32) },
    ])
      expect(() => worker.open(id, { ...sealed, ...changed })).toThrow('integrity_failure');
    expect(() => make('current', { current }).open(id, sealed)).toThrow('configuration_unavailable');
    expect(sealed.ciphertext.includes(plain)).toBe(false);
  });
  it('rejects invalid keyrings, exhausted nonces and non-JSON inputs', () => {
    for (const build of [
      () => make('', {}),
      () => make('x', { x: 'bad' }),
      () => make('x', { x: current, y: current }),
      () => make('missing', { current }),
    ])
      expect(build).toThrow('configuration_unavailable');
    const vault = make('current', { current });
    expect(() => vault.seal(id, Buffer.alloc(1), 0n)).toThrow('configuration_unavailable');
    expect(() => vault.seal(id, Buffer.alloc(0), 1n)).toThrow('invalid_payload');
    expect(canonicalJson({ z: [2, 1], a: true })).toBe('{"a":true,"z":[2,1]}');
    for (const value of [
      undefined,
      Infinity,
      Array(2),
      new Date(),
      {
        get field() {
          throw new Error('getter invoked');
        },
      },
      { constructor: 'invalid' },
      'x'.repeat(32769),
    ])
      expect(() => canonicalJson(value)).toThrow('invalid_payload');
    const first = vault.fingerprint('current', id.mailId, 'same'),
      second = vault.fingerprint('current', id.mailId, 'same', 'operator');
    expect(first).not.toBe(second);
    expect(vault.fingerprint('current', id.mailId, 'same')).toBe(first);
  });
});
