import type { AuthCallContext } from '../../domain/services/auth-gateway.port';
export class ResetPasswordCommand {
  constructor(
    public readonly token: string,
    public readonly newPassword: string,
    public readonly context: AuthCallContext,
  ) {}
}
