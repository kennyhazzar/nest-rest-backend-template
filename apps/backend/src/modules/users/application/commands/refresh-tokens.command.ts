import type { AuthCallContext } from '../../domain/services/auth-gateway.port';
import { Command } from '@nestjs/cqrs';
import type { AuthRequestMetadata, AuthTokenPair } from '../auth.contracts';

export class RefreshTokensCommand extends Command<AuthTokenPair> {
  constructor(
    public readonly refreshToken: string,
    public readonly metadata: AuthRequestMetadata,
    public readonly context: AuthCallContext,
  ) {
    super();
  }
}
