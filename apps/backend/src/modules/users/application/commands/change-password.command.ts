import type { AuthCallContext } from '../../domain/services/auth-gateway.port';
import { IdType } from '@/interfaces/id.type';

export class ChangePasswordCommand {
  constructor(
    public readonly userId: IdType,
    public readonly currentPassword: string,
    public readonly newPassword: string,
    public readonly accessToken: string,
    public readonly context: AuthCallContext,
  ) {}
}
