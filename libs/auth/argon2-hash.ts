import * as argon2 from 'argon2';

/** Shared by the application and the one-off installer, which has no legacy HMAC key. */
export const argon2Options = {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 4,
  hashLength: 32,
} as const;

export function hashArgon2Password(password: string): Promise<string> {
  return argon2.hash(password.normalize(), argon2Options);
}
