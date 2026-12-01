import { Command } from '@nestjs/cqrs';
import type { AuthRequestMetadata, AuthTokenPair } from '../auth.contracts';

export class RefreshTokensCommand extends Command<AuthTokenPair> {
  constructor(
    public readonly refreshToken: string,
    public readonly metadata: AuthRequestMetadata,
  ) {
    super();
  }
}
