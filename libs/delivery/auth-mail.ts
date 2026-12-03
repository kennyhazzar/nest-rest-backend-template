interface AuthMailIntent {
  userId: string;
  to: string;
  expectedEpoch: number;
}
export interface RecoveryMailIntent extends AuthMailIntent {
  purpose: 'recovery_user' | 'recovery_admin';
  recoveryId: string;
  expiresAt: Date;
  token: string;
}
export interface LockMailIntent extends AuthMailIntent {
  purpose: 'lock_alert';
  lockedUntil: Date;
}
export type AuthMailIntentInput = RecoveryMailIntent | LockMailIntent;
