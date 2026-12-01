import { IdType } from '@/interfaces/id.type';

export class PasswordResetToken {
  id!: IdType;
  userId!: IdType;
  tokenDigest!: string;
  tokenVersion!: number;
  revokedAt!: Date | null;
  expiresAt!: Date;
  isUsed!: boolean;
  createdAt!: Date;

  static create(payload: {
    userId: IdType;
    tokenDigest: string;
    tokenVersion: number;
    expiresAt: Date;
  }): Omit<PasswordResetToken, 'id' | 'createdAt'> {
    return {
      userId: payload.userId,
      tokenDigest: payload.tokenDigest,
      tokenVersion: payload.tokenVersion,
      revokedAt: null,
      expiresAt: payload.expiresAt,
      isUsed: false,
    } as Omit<PasswordResetToken, 'id' | 'createdAt'>;
  }

  isExpired(): boolean {
    return new Date() >= this.expiresAt;
  }

  isValid(): boolean {
    return !this.isUsed && !this.revokedAt && !this.isExpired();
  }
}
