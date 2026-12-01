import {
  BadRequestException,
  Inject,
  Injectable,
  OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientGrpc } from '@nestjs/microservices';
import { firstValueFrom, Observable } from 'rxjs';
import { Metadata, status } from '@grpc/grpc-js';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';

import {
  AUTH_GRPC_CLIENT,
  AUTH_SERVICE_NAME,
  AUTH_RPC_METADATA_KEY,
  AuthServiceGrpcClient,
  ChangePasswordRequest,
  ForgotPasswordRequest,
  LoginRequest,
  LogoutRequest,
  LogoutAllRequest,
  RefreshTokensRequest,
  ResetPasswordRequest,
} from '@libs/contracts/auth';
import { AuthGatewayPort } from '../../domain/services/auth-gateway.port';

/**
 * The only class in apps/backend that touches ClientGrpc — everything else depends on the
 * abstract AuthGatewayPort. Mirrors UserRepository -> UserRepositoryDrizzle.
 */
@Injectable()
export class AuthGrpcGatewayAdapter extends AuthGatewayPort implements OnModuleInit {
  private authService!: AuthServiceGrpcClient;

  constructor(
    @Inject(AUTH_GRPC_CLIENT) private readonly client: ClientGrpc,
    private readonly configService: ConfigService,
  ) {
    super();
  }

  onModuleInit(): void {
    this.authService = this.client.getService<AuthServiceGrpcClient>(AUTH_SERVICE_NAME);
  }

  login(request: LoginRequest) {
    return this.invoke(() => this.authService.login(request, this.metadata()));
  }

  refreshTokens(request: RefreshTokensRequest) {
    return this.invoke(() => this.authService.refreshTokens(request, this.metadata()));
  }

  logout(request: LogoutRequest) {
    return this.invoke(() => this.authService.logout(request, this.metadata()));
  }

  logoutAll(request: LogoutAllRequest) {
    return this.invoke(() => this.authService.logoutAll(request, this.metadata()));
  }

  forgotPassword(request: ForgotPasswordRequest) {
    return this.invoke(() => this.authService.forgotPassword(request, this.metadata()));
  }

  resetPassword(request: ResetPasswordRequest) {
    return this.invoke(() => this.authService.resetPassword(request, this.metadata()));
  }

  changePassword(request: ChangePasswordRequest) {
    return this.invoke(() => this.authService.changePassword(request, this.metadata()));
  }

  private metadata(): Metadata {
    const metadata = new Metadata();
    metadata.set(
      AUTH_RPC_METADATA_KEY,
      resolveAuthConfiguration((key) => this.configService.get<unknown>(key)).rpcSharedSecret,
    );
    return metadata;
  }

  private async invoke<T>(operation: () => Observable<T>): Promise<T> {
    try {
      return await firstValueFrom(operation());
    } catch (error: unknown) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code === status.INVALID_ARGUMENT) throw new BadRequestException('user.auth.invalidInput');
      if (code === status.UNAUTHENTICATED || code === status.PERMISSION_DENIED)
        throw new UnauthorizedException('user.auth.rpcUnauthorized');
      throw new ServiceUnavailableException('user.auth.dependencyUnavailable');
    }
  }
}
