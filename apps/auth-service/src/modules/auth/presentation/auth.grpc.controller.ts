import { timingSafeEqual } from 'node:crypto';
import { Metadata, status, type ServerUnaryCall } from '@grpc/grpc-js';
import { Controller, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CommandBus } from '@nestjs/cqrs';
import { GrpcMethod, RpcException } from '@nestjs/microservices';
import { isEmail } from 'class-validator';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';
import { MAX_AUTH_RPC_MS } from '@libs/contracts/auth/grpc-credentials';
import { dnsHost, exactIdentity } from '@libs/common/tls-material.cjs';
import { AUTH_UUID_PATTERN } from '@libs/auth/auth-token';
import {
  AUTH_SERVICE_NAME,
  AUTH_RPC_METADATA_KEY,
  ChangePasswordRequest,
  ChangePasswordResponse,
  ForgotPasswordRequest,
  ForgotPasswordResponse,
  LoginRequest,
  LoginResponse,
  LogoutRequest,
  LogoutResponse,
  LogoutAllRequest,
  LogoutAllResponse,
  RefreshTokensRequest,
  RefreshTokensResponse,
  ResetPasswordRequest,
  ResetPasswordResponse,
} from '@libs/contracts/auth';
import { ChangePasswordCommand } from '../application/commands/change-password.command';
import { ForgotPasswordCommand } from '../application/commands/forgot-password.command';
import { LoginCommand } from '../application/commands/login.command';
import { LogoutCommand } from '../application/commands/logout.command';
import { LogoutAllCommand } from '../application/commands/logout-all.command';
import { RefreshTokensCommand } from '../application/commands/refresh-tokens.command';
import { ResetPasswordCommand } from '../application/commands/reset-password.command';

type IncomingCall = Pick<ServerUnaryCall<unknown, unknown>, 'cancelled' | 'getDeadline' | 'getAuthContext'>;

function bounded(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}
function email(value: unknown): boolean {
  return bounded(value, 3, 100) && isEmail(value);
}
function optionalMetadata(value: unknown, maximum: number): boolean {
  return value === undefined || bounded(value, 0, maximum);
}
function uuid(value: unknown): boolean {
  return typeof value === 'string' && AUTH_UUID_PATTERN.test(value);
}

/** Only finite codes escape this boundary. In particular Drizzle causes/parameters never reach Nest loggers. */
export function authOperationFailureCode(error: unknown): 'AUTH_PERSISTENCE_FAILURE' | 'AUTH_OPERATION_FAILED' {
  let candidate: unknown = error;
  for (let depth = 0; depth < 4 && candidate && typeof candidate === 'object'; depth += 1) {
    const record = candidate as { code?: unknown; cause?: unknown };
    if (
      typeof record.code === 'string' &&
      (/^[0-9A-Z]{5}$/.test(record.code) || ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(record.code))
    ) {
      return 'AUTH_PERSISTENCE_FAILURE';
    }
    candidate = record.cause;
  }
  return 'AUTH_OPERATION_FAILED';
}

@Controller()
export class AuthGrpcController {
  private readonly logger = new Logger(AuthGrpcController.name);
  private readonly callerSecret: Buffer;
  private readonly clientDnsName?: string;

  constructor(
    private readonly commands: CommandBus,
    config: ConfigService,
  ) {
    if (config.get('host.environment') === 'production' || config.get('grpc.authService.tls') !== undefined) {
      this.clientDnsName = dnsHost(config.get('grpc.authService.tls.clientDnsName'));
    }
    this.callerSecret = Buffer.from(
      resolveAuthConfiguration((key) => config.get<unknown>(key)).rpcSharedSecret,
      'utf8',
    );
  }

  @GrpcMethod(AUTH_SERVICE_NAME, 'Login')
  login(data: LoginRequest, metadata?: Metadata, call?: IncomingCall): Promise<LoginResponse> {
    return this.invoke(
      metadata,
      call,
      () =>
        email(data.email) &&
        bounded(data.password, 1, 128) &&
        optionalMetadata(data.requestIp, 256) &&
        optionalMetadata(data.userAgent, 512) &&
        (data.captchaProof === undefined || bounded(data.captchaProof, 0, 256)),
      () =>
        this.commands.execute(
          new LoginCommand(
            data.email,
            data.password,
            data.requestIp ?? '',
            data.userAgent ?? '',
            data.captchaProof ?? '',
          ),
        ),
    );
  }

  @GrpcMethod(AUTH_SERVICE_NAME, 'RefreshTokens')
  refreshTokens(data: RefreshTokensRequest, metadata?: Metadata, call?: IncomingCall): Promise<RefreshTokensResponse> {
    return this.invoke(
      metadata,
      call,
      () =>
        bounded(data.refreshToken, 1, 8192) &&
        optionalMetadata(data.requestIp, 256) &&
        optionalMetadata(data.userAgent, 512),
      () =>
        this.commands.execute(new RefreshTokensCommand(data.refreshToken, data.requestIp ?? '', data.userAgent ?? '')),
    );
  }

  @GrpcMethod(AUTH_SERVICE_NAME, 'Logout')
  logout(data: LogoutRequest, metadata?: Metadata, call?: IncomingCall): Promise<LogoutResponse> {
    return this.invoke(
      metadata,
      call,
      () => bounded(data.refreshToken, 1, 8192),
      () => this.commands.execute(new LogoutCommand(data.refreshToken)),
    );
  }

  @GrpcMethod(AUTH_SERVICE_NAME, 'ForgotPassword')
  forgotPassword(
    data: ForgotPasswordRequest,
    metadata?: Metadata,
    call?: IncomingCall,
  ): Promise<ForgotPasswordResponse> {
    return this.invoke(
      metadata,
      call,
      () => email(data.email),
      () => this.commands.execute(new ForgotPasswordCommand(data.email)),
    );
  }

  @GrpcMethod(AUTH_SERVICE_NAME, 'ResetPassword')
  resetPassword(data: ResetPasswordRequest, metadata?: Metadata, call?: IncomingCall): Promise<ResetPasswordResponse> {
    return this.invoke(
      metadata,
      call,
      () => bounded(data.token, 64, 64) && /^[a-f0-9]{64}$/i.test(data.token) && bounded(data.newPassword, 1, 128),
      () => this.commands.execute(new ResetPasswordCommand(data.token, data.newPassword)),
    );
  }

  @GrpcMethod(AUTH_SERVICE_NAME, 'ChangePassword')
  changePassword(
    data: ChangePasswordRequest,
    metadata?: Metadata,
    call?: IncomingCall,
  ): Promise<ChangePasswordResponse> {
    return this.invoke(
      metadata,
      call,
      () =>
        uuid(data.userId) &&
        bounded(data.currentPassword, 1, 128) &&
        bounded(data.newPassword, 1, 128) &&
        bounded(data.accessToken, 1, 8192),
      () =>
        this.commands.execute(
          new ChangePasswordCommand(data.userId, data.currentPassword, data.newPassword, data.accessToken),
        ),
    );
  }

  @GrpcMethod(AUTH_SERVICE_NAME, 'LogoutAll')
  logoutAll(data: LogoutAllRequest, metadata?: Metadata, call?: IncomingCall): Promise<LogoutAllResponse> {
    return this.invoke(
      metadata,
      call,
      () => uuid(data.userId) && bounded(data.accessToken, 1, 8192),
      () => this.commands.execute(new LogoutAllCommand(data.accessToken, data.userId)),
    );
  }

  private trustedPeer(call?: IncomingCall): boolean {
    if (this.clientDnsName === undefined) return true;
    try {
      const peer = call?.getAuthContext();
      return (
        peer?.transportSecurityType === 'ssl' &&
        !!peer.sslPeerCertificate?.raw &&
        !exactIdentity(this.clientDnsName, peer.sslPeerCertificate)
      );
    } catch {
      return false;
    }
  }

  private async invoke<T>(
    metadata: Metadata | undefined,
    call: IncomingCall | undefined,
    valid: () => boolean,
    operation: () => Promise<T>,
  ): Promise<T> {
    const supplied = metadata?.get(AUTH_RPC_METADATA_KEY);
    const provided =
      supplied?.length === 1 && typeof supplied[0] === 'string' ? Buffer.from(supplied[0], 'utf8') : null;
    if (
      !this.trustedPeer(call) ||
      !provided ||
      provided.length !== this.callerSecret.length ||
      !timingSafeEqual(provided, this.callerSecret)
    ) {
      throw new RpcException({ code: status.UNAUTHENTICATED, message: 'AUTH_RPC_UNAUTHENTICATED' });
    }
    if (!valid()) throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'AUTH_RPC_INVALID_INPUT' });
    const deadline = call?.getDeadline();
    const remaining = Number(deadline) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > MAX_AUTH_RPC_MS + 1000) {
      throw new RpcException({ code: status.DEADLINE_EXCEEDED, message: 'AUTH_RPC_DEADLINE' });
    }
    if (call?.cancelled) throw new RpcException({ code: status.CANCELLED, message: 'AUTH_RPC_CANCELLED' });
    try {
      // Admission boundary. A disconnected caller cannot undo an account decision or its delivery intent.
      return await operation();
    } catch (error: unknown) {
      const code = authOperationFailureCode(error);
      this.logger.error(code);
      throw new RpcException({ code: status.INTERNAL, message: code });
    }
  }
}
