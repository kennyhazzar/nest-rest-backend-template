import type { AuthMailIntentInput } from '@libs/delivery/auth-mail';
export type { RecoveryMailIntent, LockMailIntent } from '@libs/delivery/auth-mail';

/** Implemented by the currently locked auth unit of work. */
export interface AuthMailPort {
  recordMailIntent(intent: AuthMailIntentInput): Promise<void>;
}
