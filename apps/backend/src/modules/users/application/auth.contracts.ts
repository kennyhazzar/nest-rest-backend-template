import type { User } from '../domain/entities/user.entity';

export interface AuthRequestMetadata {
  requestIp: string;
  userAgent: string;
}

export interface AuthTokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface LoginInput {
  email: string;
  password: string;
  captchaProof?: string;
}

export interface LoginResult {
  tokens: AuthTokenPair;
  user: User;
}
