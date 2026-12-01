import { Injectable, ExecutionContext, CanActivate } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Reflector } from '@nestjs/core';
import type { FastifyReply } from 'fastify';
import { CLEAR_AUTH_COOKIES_ON_FAILURE } from '@/decorators/clear-auth-cookies-on-failure.decorator';
import { HttpAuthService } from '@/modules/users/infrastructure/adapters/http-auth.service';

import { IdType } from '@/interfaces/id.type';
import { RoleType } from '@/enums/role-type.enum';

declare module 'fastify' {
  export interface FastifyRequest {
    userId?: IdType | null;
    roleId?: IdType | null;
    roleType?: RoleType | null;
    language?: string | null;
    locale?: string | null;
  }
}

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly httpAuth: HttpAuthService,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    try {
      return (await super.canActivate(context)) as boolean;
    } catch (error) {
      // Global CSRF/origin guards run first. A rejected CSRF request cannot clear a victim's cookies.
      if (this.reflector.get<boolean>(CLEAR_AUTH_COOKIES_ON_FAILURE, context.getHandler())) {
        this.httpAuth.clear(context.switchToHttp().getResponse<FastifyReply>());
      }
      throw error;
    }
  }

  getRequest(context: ExecutionContext) {
    return context.switchToHttp().getRequest();
  }
}
