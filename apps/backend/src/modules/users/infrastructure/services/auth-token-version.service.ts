import { Injectable, UnauthorizedException } from '@nestjs/common';
import type { JwtPayloadApp, ValidateJWT } from '@libs/auth/jwt-payload.interface';
import { UserRepository } from '../../domain/repositories';

/** PostgreSQL is the authority for every access decision; Redis never supplies positive authority. */
@Injectable()
export class AuthTokenVersionService {
  constructor(private readonly userRepository: UserRepository) {}

  async assertCurrent(claims: JwtPayloadApp): Promise<ValidateJWT> {
    const user = await this.userRepository.findActiveSessionUser(claims.sub, claims.sid);
    if (
      !user ||
      !user.role ||
      user.tokenVersion !== claims.tv ||
      user.roleId !== claims.rid ||
      user.role.type !== claims.rty
    ) {
      throw new UnauthorizedException('user.auth.tokenStale');
    }
    return {
      userId: user.id,
      roleId: user.roleId,
      roleType: user.role.type,
      language: user.language,
      tokenVersion: user.tokenVersion,
      sessionId: claims.sid,
    };
  }
}
