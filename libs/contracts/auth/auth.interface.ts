import type { Observable } from 'rxjs';
import type { Metadata } from '@grpc/grpc-js';
import type {
  ChangePasswordFailureReason,
  LoginFailureReason,
  RefreshTokensFailureReason,
  ResetPasswordFailureReason,
} from './failure-reasons';

export interface LoginRequest {
  email: string;
  password: string;
  requestIp?: string;
  userAgent?: string;
  captchaProof?: string;
}

export interface LoginResponse {
  success: boolean;
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  userId: string;
  email: string;
  failureReason: LoginFailureReason | '';
  lockedUntil: string;
  requiresCaptcha: boolean;
}

export interface RefreshTokensRequest {
  refreshToken: string;
  requestIp?: string;
  userAgent?: string;
}

export interface RefreshTokensResponse {
  success: boolean;
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  failureReason: RefreshTokensFailureReason | '';
}

export interface LogoutRequest {
  refreshToken: string;
}

export interface LogoutResponse {
  success: boolean;
}

export interface ForgotPasswordRequest {
  email: string;
}

export interface ForgotPasswordResponse {
  success: boolean;
  userId: string;
}

export interface ResetPasswordRequest {
  token: string;
  newPassword: string;
}

export interface ResetPasswordResponse {
  success: boolean;
  userId: string;
  failureReason: ResetPasswordFailureReason | '';
}

export interface ChangePasswordRequest {
  userId: string;
  currentPassword: string;
  newPassword: string;
  accessToken: string;
}

export interface LogoutAllRequest {
  accessToken: string;
  userId: string;
}

export interface LogoutAllResponse {
  success: boolean;
}

export interface ChangePasswordResponse {
  success: boolean;
  failureReason: ChangePasswordFailureReason | '';
}

/**
 * Shape of the gRPC client stub as seen by apps/backend (via `ClientGrpc.getService<AuthServiceGrpcClient>`).
 * Every method returns an Observable, per @nestjs/microservices' gRPC client convention.
 */
export interface AuthServiceGrpcClient {
  login(request: LoginRequest, metadata?: Metadata): Observable<LoginResponse>;
  refreshTokens(request: RefreshTokensRequest, metadata?: Metadata): Observable<RefreshTokensResponse>;
  logout(request: LogoutRequest, metadata?: Metadata): Observable<LogoutResponse>;
  forgotPassword(request: ForgotPasswordRequest, metadata?: Metadata): Observable<ForgotPasswordResponse>;
  resetPassword(request: ResetPasswordRequest, metadata?: Metadata): Observable<ResetPasswordResponse>;
  changePassword(request: ChangePasswordRequest, metadata?: Metadata): Observable<ChangePasswordResponse>;
  logoutAll(request: LogoutAllRequest, metadata?: Metadata): Observable<LogoutAllResponse>;
}
