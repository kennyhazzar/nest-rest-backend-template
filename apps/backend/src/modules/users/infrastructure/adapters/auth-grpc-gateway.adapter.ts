import { randomUUID } from 'node:crypto';
import { correlationId, elapsedMs, type Outcome, type RpcName } from '@libs/observability/events';
import { recordEvent } from '@libs/observability/logger';
import { BadRequestException, Inject, Injectable, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientGrpc } from '@nestjs/microservices';
import { defer, firstValueFrom, fromEvent, Observable, takeUntil } from 'rxjs';
import { Metadata, status } from '@grpc/grpc-js';
import { verify } from 'jsonwebtoken';
import { AUTH_UUID_PATTERN, isAuthTokenClaims } from '@libs/auth/auth-token';
import { MAX_AUTH_RPC_MS } from '@libs/contracts/auth/grpc-credentials';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';

import {
  AUTH_GRPC_CLIENT,
  AUTH_SERVICE_NAME,
  AUTH_RPC_METADATA_KEY,
  AuthServiceGrpcClient,
  ChangePasswordFailureReason,
  ChangePasswordRequest,
  ForgotPasswordRequest,
  LoginFailureReason,
  LoginRequest,
  LoginResponse,
  LogoutRequest,
  LogoutAllRequest,
  RefreshTokensRequest,
  RefreshTokensResponse,
  RefreshTokensFailureReason,
  ResetPasswordFailureReason,
  ResetPasswordRequest,
} from '@libs/contracts/auth';
import { AuthGatewayPort, type AuthCallContext } from '../../domain/services/auth-gateway.port';

// Protobuf can omit scalar defaults. Nulls and values of the wrong type are never defaults.
function empty(value: unknown): value is '' | undefined {
  return value === undefined || value === '';
}

function uuid(value: unknown): boolean {
  return typeof value === 'string' && AUTH_UUID_PATTERN.test(value);
}

function fields(response: object, ...allowed: string[]): boolean {
  return Object.keys(response).every((key) => key === 'success' || allowed.includes(key));
}

function validLoginDenial(response: LoginResponse): boolean {
  const { failureReason, lockedUntil, requiresCaptcha } = response;
  if (
    empty(failureReason) ||
    !Object.values(LoginFailureReason).includes(failureReason) ||
    !empty(response.accessToken) ||
    !empty(response.refreshToken) ||
    !empty(response.userId) ||
    !empty(response.email)
  )
    return false;
  if (failureReason === LoginFailureReason.ACCOUNT_LOCKED) {
    if (
      typeof lockedUntil !== 'string' ||
      !Number.isFinite(Date.parse(lockedUntil)) ||
      new Date(lockedUntil).toISOString() !== lockedUntil
    )
      return false;
  } else if (!empty(lockedUntil)) return false;
  if (failureReason === LoginFailureReason.CAPTCHA_REQUIRED) return requiresCaptcha === true;
  return (
    requiresCaptcha === undefined ||
    requiresCaptcha === false ||
    (requiresCaptcha === true && failureReason === LoginFailureReason.INVALID_CREDENTIALS)
  );
}

const changeDenials = [
  ChangePasswordFailureReason.INVALID_SESSION,
  ChangePasswordFailureReason.WEAK_PASSWORD,
  ChangePasswordFailureReason.PASSWORD_NOT_CONFIGURED,
  ChangePasswordFailureReason.CURRENT_PASSWORD_INVALID,
];

/**
 * The only class in apps/backend that touches ClientGrpc — everything else depends on the
 * abstract AuthGatewayPort. Mirrors UserRepository -> UserRepositoryDrizzle.
 */
@Injectable()
export class AuthGrpcGatewayAdapter extends AuthGatewayPort implements OnModuleInit {
  private readonly config: ReturnType<typeof resolveAuthConfiguration>;
  private authService!: AuthServiceGrpcClient;

  constructor(
    @Inject(AUTH_GRPC_CLIENT) private readonly client: ClientGrpc,
    configService: ConfigService,
  ) {
    super();
    this.config = resolveAuthConfiguration((key) => configService.get<unknown>(key));
  }

  onModuleInit(): void {
    this.authService = this.client.getService<AuthServiceGrpcClient>(AUTH_SERVICE_NAME);
  }

  login(request: LoginRequest, context: AuthCallContext) {
    return this.invoke(
      'Login',
      context,
      (metadata, options) => this.authService.login(request, metadata, options),
      (response) => {
        if (
          !fields(
            response,
            'accessToken',
            'refreshToken',
            'csrfToken',
            'failureReason',
            'userId',
            'email',
            'lockedUntil',
            'requiresCaptcha',
          ) ||
          !empty(response.csrfToken)
        )
          return false;
        if (!response.success) return validLoginDenial(response);
        return (
          empty(response.failureReason) &&
          empty(response.lockedUntil) &&
          (response.requiresCaptcha === false || response.requiresCaptcha === undefined) &&
          response.email === request.email &&
          uuid(response.userId) &&
          this.validPair(response, { userId: response.userId })
        );
      },
    );
  }

  refreshTokens(request: RefreshTokensRequest, context: AuthCallContext) {
    return this.invoke(
      'RefreshTokens',
      context,
      (metadata, options) => this.authService.refreshTokens(request, metadata, options),
      (response) => {
        if (
          !fields(response, 'accessToken', 'refreshToken', 'csrfToken', 'failureReason') ||
          !empty(response.csrfToken)
        )
          return false;
        if (response.success)
          return empty(response.failureReason) && this.validPair(response, { previous: request.refreshToken });
        return (
          !empty(response.failureReason) &&
          Object.values(RefreshTokensFailureReason).includes(response.failureReason) &&
          empty(response.accessToken) &&
          empty(response.refreshToken)
        );
      },
      true,
    );
  }

  logout(request: LogoutRequest, context: AuthCallContext) {
    return this.invoke(
      'Logout',
      context,
      (metadata, options) => this.authService.logout(request, metadata, options),
      fields,
    );
  }

  logoutAll(request: LogoutAllRequest, context: AuthCallContext) {
    return this.invoke(
      'LogoutAll',
      context,
      (metadata, options) => this.authService.logoutAll(request, metadata, options),
      fields,
    );
  }

  forgotPassword(request: ForgotPasswordRequest, context: AuthCallContext) {
    return this.invoke(
      'ForgotPassword',
      context,
      (metadata, options) => this.authService.forgotPassword(request, metadata, options),
      (response) => fields(response, 'userId') && response.success && (empty(response.userId) || uuid(response.userId)),
    );
  }

  resetPassword(request: ResetPasswordRequest, context: AuthCallContext) {
    return this.invoke(
      'ResetPassword',
      context,
      (metadata, options) => this.authService.resetPassword(request, metadata, options),
      (response) =>
        fields(response, 'userId', 'failureReason') &&
        (response.success
          ? empty(response.failureReason) && uuid(response.userId)
          : empty(response.userId) &&
            !empty(response.failureReason) &&
            Object.values(ResetPasswordFailureReason).includes(response.failureReason)),
    );
  }

  changePassword(request: ChangePasswordRequest, context: AuthCallContext) {
    return this.invoke(
      'ChangePassword',
      context,
      (metadata, options) => this.authService.changePassword(request, metadata, options),
      (response) =>
        fields(response, 'failureReason') &&
        (response.success
          ? empty(response.failureReason)
          : !empty(response.failureReason) && changeDenials.includes(response.failureReason)),
    );
  }

  // Verify the exact claims minted together before publishing login success or presenting credentials.
  private validPair(
    response: LoginResponse | RefreshTokensResponse,
    binding: { userId: string } | { previous: string },
  ): boolean {
    const { access, refresh } = this.config;
    try {
      const current = verify(response.accessToken, access.secret, { algorithms: [access.jwtAlgorithm] });
      const next = verify(response.refreshToken, refresh.secret, { algorithms: [refresh.jwtAlgorithm] });
      if (
        !isAuthTokenClaims(current, 'access') ||
        !isAuthTokenClaims(next, 'refresh') ||
        current.sub !== next.sub ||
        current.sid !== next.sid ||
        current.tv !== next.tv ||
        current.rid !== next.rid ||
        current.rty !== next.rty ||
        current.lng !== next.lng ||
        current.iat !== next.iat ||
        current.exp > next.exp ||
        current.exp - current.iat > access.durationSeconds ||
        next.exp - next.iat > refresh.durationSeconds
      )
        return false;
      if ('userId' in binding) return current.sub === binding.userId;
      const prior = verify(binding.previous, refresh.secret, { algorithms: [refresh.jwtAlgorithm] });
      return (
        isAuthTokenClaims(prior, 'refresh') &&
        prior.sub === next.sub &&
        prior.sid === next.sid &&
        prior.tv === next.tv &&
        prior.rid === next.rid &&
        prior.rty === next.rty &&
        prior.exp >= next.exp &&
        prior.jti !== next.jti
      );
    } catch {
      return false;
    }
  }

  private async invoke<T extends { success: boolean }>(
    rpc: RpcName,
    context: AuthCallContext,
    operation: (metadata: Metadata, options: { deadline: Date }) => Observable<T>,
    valid: (response: T) => boolean,
    rotation = false,
  ): Promise<T> {
    const { signal, deadlineEpochMs } = context;
    const request_id = correlationId(context.requestId);
    const call_id = randomUUID();
    const started = performance.now();
    let outcome: Outcome = 'transport_unavailable';
    let dispatched = false;
    try {
      const response = await firstValueFrom(
        defer(() => {
          const remaining = deadlineEpochMs - Date.now();
          if (signal.aborted || !Number.isSafeInteger(deadlineEpochMs) || remaining <= 0 || remaining > MAX_AUTH_RPC_MS)
            throw new Error('RPC_NOT_ADMITTED');
          const metadata = new Metadata();
          metadata.set(AUTH_RPC_METADATA_KEY, this.config.rpcSharedSecret);
          metadata.set('x-request-id', request_id);
          metadata.set('x-call-id', call_id);
          // Nest starts its unary call on subscribe and cancels it on unsubscribe. No retry or second budget.
          const call = operation(metadata, { deadline: new Date(deadlineEpochMs) });
          dispatched = true;
          return call;
        }).pipe(takeUntil(fromEvent(signal, 'abort'))),
        { defaultValue: null },
      );
      outcome = 'invalid_reply';
      if (typeof response?.success !== 'boolean' || !Object.hasOwn(response, 'success') || !valid(response))
        throw new Error('RPC_INVALID_RESPONSE');
      outcome = response.success ? 'success' : 'denied';
      return response;
    } catch (error: unknown) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (signal.aborted || code === status.CANCELLED) outcome = 'cancelled';
      else if (code === status.DEADLINE_EXCEEDED || deadlineEpochMs <= Date.now()) outcome = 'deadline';
      else if (code === status.UNAUTHENTICATED || code === status.PERMISSION_DENIED) outcome = 'peer_rejected';
      else if (code === status.INTERNAL) outcome = 'internal';
      if (
        code === status.INVALID_ARGUMENT &&
        error &&
        typeof error === 'object' &&
        'details' in error &&
        error.details === 'AUTH_RPC_INVALID_INPUT'
      ) {
        outcome = 'denied';
        throw new BadRequestException('user.auth.invalidInput');
      }
      if (rotation && dispatched && code !== status.UNAUTHENTICATED && code !== status.PERMISSION_DENIED) {
        outcome = 'refresh_unknown';
        throw new ServiceUnavailableException('user.auth.refreshOutcomeUnknown');
      }
      throw new ServiceUnavailableException('user.auth.dependencyUnavailable');
    } finally {
      recordEvent({
        event: 'rpc_complete',
        code: 'RPC_COMPLETE',
        side: 'client',
        request_id,
        call_id,
        rpc,
        outcome,
        duration_ms: elapsedMs(started),
      });
    }
  }
}
