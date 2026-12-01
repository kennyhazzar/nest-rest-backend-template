import { Injectable, CanActivate, ExecutionContext } from '@nestjs/common';
import { HttpAuthService } from '@/modules/users/infrastructure/adapters/http-auth.service';

@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(private readonly httpAuth: HttpAuthService) {}

  canActivate(context: ExecutionContext): boolean {
    this.httpAuth.assertUnsafeRequest(context.switchToHttp().getRequest());
    return true;
  }
}
