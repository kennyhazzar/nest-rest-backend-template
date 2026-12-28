import type { Observable } from 'rxjs';
import type { CallOptions, Metadata } from '@grpc/grpc-js';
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

/** Transport arguments stay outside the protobuf messages. */
type Unary<Request, Response> = (
  request: Request,
  metadata: Metadata,
  options: CallOptions & { deadline: Date },
) => Observable<Response>;

export interface AuthServiceGrpcClient {
  login: Unary<LoginRequest, LoginResponse>;
  refreshTokens: Unary<RefreshTokensRequest, RefreshTokensResponse>;
  logout: Unary<LogoutRequest, LogoutResponse>;
  forgotPassword: Unary<ForgotPasswordRequest, ForgotPasswordResponse>;
  resetPassword: Unary<ResetPasswordRequest, ResetPasswordResponse>;
  changePassword: Unary<ChangePasswordRequest, ChangePasswordResponse>;
  logoutAll: Unary<LogoutAllRequest, LogoutAllResponse>;
}
