import { Strategy } from 'passport-jwt';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import type { FastifyRequest } from 'fastify';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';
import { isAuthTokenClaims } from '@libs/auth/auth-token';
import type { ValidateJWT } from '@/interfaces/jwt.payload.interface';
import { AuthTokenVersionService } from '../services';
import { HttpAuthService } from '../adapters/http-auth.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    private readonly tokenVersionService: AuthTokenVersionService,
    httpAuth: HttpAuthService,
  ) {
    const configuration = resolveAuthConfiguration((key) => configService.get<unknown>(key));
    super({
      jwtFromRequest: (request: FastifyRequest) => httpAuth.accessToken(request) ?? null,
      ignoreExpiration: false,
      secretOrKey: configuration.access.secret,
      algorithms: [configuration.access.jwtAlgorithm],
    });
  }

  validate(payload: unknown): Promise<ValidateJWT> {
    if (!isAuthTokenClaims(payload, 'access')) throw new UnauthorizedException('user.auth.invalidJwtPayload');
    return this.tokenVersionService.assertCurrent(payload);
  }
}
