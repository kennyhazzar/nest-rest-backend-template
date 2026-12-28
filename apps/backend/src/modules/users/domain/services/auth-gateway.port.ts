import {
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

export type AuthCallContext = Readonly<{ signal: AbortSignal; deadlineEpochMs: number; requestId?: string }>;

/**
 * Port for the auth-service capability (credential verification, token issuance/rotation,
 * password reset/change). The only thing CQRS handlers in this module depend on for these
 * operations — never a raw gRPC client. Implemented by AuthGrpcGatewayAdapter, the sole
 * place in this module that knows about gRPC.
 */
export abstract class AuthGatewayPort {
  abstract login(request: LoginRequest, context: AuthCallContext): Promise<LoginResponse>;
  abstract refreshTokens(request: RefreshTokensRequest, context: AuthCallContext): Promise<RefreshTokensResponse>;
  abstract logout(request: LogoutRequest, context: AuthCallContext): Promise<LogoutResponse>;
  abstract logoutAll(request: LogoutAllRequest, context: AuthCallContext): Promise<LogoutAllResponse>;
  abstract forgotPassword(request: ForgotPasswordRequest, context: AuthCallContext): Promise<ForgotPasswordResponse>;
  abstract resetPassword(request: ResetPasswordRequest, context: AuthCallContext): Promise<ResetPasswordResponse>;
  abstract changePassword(request: ChangePasswordRequest, context: AuthCallContext): Promise<ChangePasswordResponse>;
}
