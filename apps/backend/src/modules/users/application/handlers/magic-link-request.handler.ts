import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { digestAuthToken } from '@libs/auth/auth-token';

import { MagicLinkRequestCommand } from '../commands/magic-link-request.command';
import { MagicLinkTokenRepository } from '../../domain/repositories/magic-link-token.repository';
import { MagicLinkToken } from '../../domain/entities/magic-link-token.entity';

/**
 * Handler for requesting a magic link
 * Generates a token and sends it via email
 */
@CommandHandler(MagicLinkRequestCommand)
export class MagicLinkRequestHandler implements ICommandHandler<MagicLinkRequestCommand> {
  constructor(
    private readonly magicLinkTokenRepository: MagicLinkTokenRepository,
    private readonly configService: ConfigService,
  ) {}

  async execute(command: MagicLinkRequestCommand): Promise<{ success: boolean }> {
    const { email, fingerprint, userAgent } = command;

    // Generate unique token
    const token = randomBytes(32).toString('hex');

    // Get TTL from config (default: 10 minutes = 600000ms)
    const ttl = this.configService.get<number>('magicLink.ttl', 600000);
    const expiresAt = new Date(Date.now() + ttl);

    // Create token record
    const tokenData = MagicLinkToken.create({
      email,
      tokenDigest: digestAuthToken(token),
      expiresAt,
      fingerprint,
      userAgent,
    });

    await this.magicLinkTokenRepository.create(tokenData, token);

    // Always return success (don't reveal if email exists or not for security)
    return { success: true };
  }
}
