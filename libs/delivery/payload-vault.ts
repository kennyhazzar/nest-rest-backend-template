import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface PayloadIdentity {
  mailId: string;
  purpose: string;
  recipientUserId: string | null;
  recoveryId: string | null;
  expectedEpoch: number | null;
  to: string;
  expiresAt: Date;
}

export interface SealedPayload {
  format: number;
  keyId: string;
  nonce: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}

export class PayloadError extends Error {
  constructor(readonly code: 'configuration_unavailable' | 'integrity_failure' | 'invalid_payload') {
    super(code);
  }
}

const KEY_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_PAYLOAD_BYTES = 32 * 1024;

function encodeFields(fields: readonly string[]): Buffer {
  return Buffer.concat(
    fields.map((value) => {
      const bytes = Buffer.from(value);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      return Buffer.concat([length, bytes]);
    }),
  );
}

function associatedData(id: PayloadIdentity): Buffer {
  return encodeFields([
    '1',
    id.purpose,
    id.mailId,
    id.recipientUserId ?? '',
    id.recoveryId ?? '',
    id.expectedEpoch?.toString() ?? '',
    id.to,
    String(id.expiresAt.getTime()),
  ]);
}

@Injectable()
export class PayloadVault {
  readonly activeKeyId: string;
  readonly #keys = new Map<string, Buffer>();

  constructor(config: ConfigService) {
    const active: unknown = config.get('delivery.payload.activeKeyId');
    const keys: unknown = config.get('delivery.payload.keys');
    if (
      typeof active !== 'string' ||
      !KEY_ID.test(active) ||
      keys === null ||
      typeof keys !== 'object' ||
      Array.isArray(keys) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(keys))
    )
      throw new PayloadError('configuration_unavailable');
    const seen = new Set<string>();
    for (const [id, value] of Object.entries(keys)) {
      if (!KEY_ID.test(id) || typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value) || seen.has(value)) {
        throw new PayloadError('configuration_unavailable');
      }
      const bytes = Buffer.from(value, 'base64');
      if (bytes.length !== 32 || bytes.toString('base64') !== value)
        throw new PayloadError('configuration_unavailable');
      this.#keys.set(id, bytes);
      seen.add(value);
    }
    if (!this.#keys.has(active)) throw new PayloadError('configuration_unavailable');
    this.activeKeyId = active;
  }

  hasKey(id: string): boolean {
    return this.#keys.has(id);
  }

  private key(id: string): Buffer {
    const value = this.#keys.get(id);
    if (!value) throw new PayloadError('configuration_unavailable');
    return value;
  }

  fingerprint(
    keyId: string,
    operationId: string,
    normalized: string,
    domain: 'direct' | 'operator' = 'direct',
  ): string {
    const hmacKey = createHmac('sha256', this.key(keyId))
      .update('delivery/idempotency-key/v1/' + domain)
      .digest();
    try {
      return createHmac('sha256', hmacKey)
        .update(encodeFields([operationId, normalized]))
        .digest('hex');
    } finally {
      hmacKey.fill(0);
    }
  }

  seal(id: PayloadIdentity, content: Buffer, sequence: bigint): SealedPayload {
    if (!content.length || content.length > MAX_PAYLOAD_BYTES) throw new PayloadError('invalid_payload');
    if (sequence < 1n || sequence > 0x7fffffffffffffffn) throw new PayloadError('configuration_unavailable');
    // nextval is global, non-cycling and is not rolled back with the business transaction.
    const nonce = Buffer.concat([randomBytes(4), Buffer.alloc(8)]);
    nonce.writeBigUInt64BE(sequence, 4);
    const cipher = createCipheriv('aes-256-gcm', this.key(this.activeKeyId), nonce, { authTagLength: 16 });
    cipher.setAAD(associatedData(id));
    const ciphertext = Buffer.concat([cipher.update(content), cipher.final()]);
    return { format: 1, keyId: this.activeKeyId, nonce, tag: cipher.getAuthTag(), ciphertext };
  }

  open(id: PayloadIdentity, row: SealedPayload): Buffer {
    if (
      row.format !== 1 ||
      row.nonce.length !== 12 ||
      row.tag.length !== 16 ||
      !row.ciphertext.length ||
      row.ciphertext.length > MAX_PAYLOAD_BYTES
    )
      throw new PayloadError('integrity_failure');
    const key = this.key(row.keyId);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, row.nonce, { authTagLength: 16 });
      decipher.setAAD(associatedData(id));
      decipher.setAuthTag(row.tag);
      return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]);
    } catch {
      throw new PayloadError('integrity_failure');
    }
  }
}

/** JSON-only deterministic encoding, including nested objects and arrays. No getter/toJSON execution. */
export function canonicalJson(value: unknown): string {
  let nodes = 0;
  let bytes = 0;
  function encode(item: unknown, depth: number): string {
    const invalid = () => {
      throw new PayloadError('invalid_payload');
    };
    if (++nodes > 2048 || depth > 16) return invalid();
    if (typeof item === 'string') {
      bytes += Buffer.byteLength(item);
      if (bytes > MAX_PAYLOAD_BYTES) return invalid();
      return JSON.stringify(item);
    }
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item)))
      return JSON.stringify(item);
    if (typeof item !== 'object') return invalid();
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (Object.getOwnPropertySymbols(item).length) return invalid();
    if (Array.isArray(item)) {
      if (item.length > 2048 || Object.keys(descriptors).length !== item.length + 1) return invalid();
      const parts: string[] = [];
      for (let i = 0; i < item.length; i++) {
        const d = descriptors[String(i)];
        if (!d || !('value' in d)) return invalid();
        parts.push(encode(d.value, depth + 1));
      }
      return '[' + parts.join(',') + ']';
    }
    if (![Object.prototype, null].includes(Object.getPrototypeOf(item))) return invalid();
    const parts: string[] = [];
    for (const key of Object.keys(descriptors).sort()) {
      const d = descriptors[key];
      if (!d.enumerable || !('value' in d) || ['__proto__', 'constructor', 'prototype'].includes(key)) return invalid();
      parts.push(encode(key, depth + 1) + ':' + encode(d.value, depth + 1));
    }
    return '{' + parts.join(',') + '}';
  }
  const normalized = encode(value, 0);
  if (Buffer.byteLength(normalized) > MAX_PAYLOAD_BYTES) throw new PayloadError('invalid_payload');
  return normalized;
}
