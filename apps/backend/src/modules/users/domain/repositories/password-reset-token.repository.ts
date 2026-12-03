import { PasswordResetToken } from '../entities/password-reset-token.entity';

export abstract class PasswordResetTokenRepository {
  abstract create(
    token: Omit<PasswordResetToken, 'id' | 'createdAt'>,
    delivery: { recipient: string; secret: string },
  ): Promise<PasswordResetToken>;
  abstract findByToken(token: string): Promise<PasswordResetToken | null>;
}
