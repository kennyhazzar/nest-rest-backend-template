import type { AuthCallContext } from '../../domain/services/auth-gateway.port';
export class ForgotPasswordCommand {
  constructor(
    public readonly email: string,
    public readonly context: AuthCallContext,
  ) {}
}
