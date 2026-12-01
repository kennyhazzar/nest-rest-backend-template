import { Command } from '@nestjs/cqrs';
import type { AuthRequestMetadata, LoginInput, LoginResult } from '../auth.contracts';

export class UserLoginCommand extends Command<LoginResult> {
  constructor(
    public readonly payload: LoginInput,
    public readonly metadata: AuthRequestMetadata,
  ) {
    super();
  }
}
