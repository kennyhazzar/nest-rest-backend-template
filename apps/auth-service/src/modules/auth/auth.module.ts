import { PayloadVault } from '@libs/delivery/payload-vault';
import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { CqrsModule } from '@nestjs/cqrs';
import { PasswordService } from '@libs/auth/password.service';
import { PasswordServiceAdapter } from '@libs/auth/password-service.adapter';
import { AuthStateRepository } from './application/ports/auth-state.repository';
import { AuthTokenIssuer } from './application/ports/auth-token-issuer.port';
import { AuthStateRepositoryDrizzle } from './infrastructure/repositories/drizzle/auth-state-repository.drizzle';
import { TokenIssuerService } from './infrastructure/services/token-issuer.service';
import { AuthGrpcController } from './presentation/auth.grpc.controller';
import {
  LoginHandler,
  RefreshTokensHandler,
  LogoutHandler,
  ForgotPasswordHandler,
  ResetPasswordHandler,
  ChangePasswordHandler,
  LogoutAllHandler,
} from './application/handlers';

@Module({
  imports: [CqrsModule, JwtModule.register({})],
  controllers: [AuthGrpcController],
  providers: [
    LoginHandler,
    RefreshTokensHandler,
    LogoutHandler,
    ForgotPasswordHandler,
    ResetPasswordHandler,
    ChangePasswordHandler,
    LogoutAllHandler,
    { provide: PasswordService, useClass: PasswordServiceAdapter },
    { provide: AuthStateRepository, useClass: AuthStateRepositoryDrizzle },
    TokenIssuerService,
    { provide: AuthTokenIssuer, useExisting: TokenIssuerService },
    PayloadVault,
  ],
})
export class AuthModule {}
