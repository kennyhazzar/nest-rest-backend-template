import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { CqrsModule } from '@nestjs/cqrs';
import { BullModule } from '@nestjs/bullmq';
import { PasswordService } from '@libs/auth/password.service';
import { PasswordServiceAdapter } from '@libs/auth/password-service.adapter';
import { AuthStateRepository } from './application/ports/auth-state.repository';
import { AuthTokenIssuer } from './application/ports/auth-token-issuer.port';
import { AuthMailPort } from './application/ports/auth-mail.port';
import { AuthStateRepositoryDrizzle } from './infrastructure/repositories/drizzle/auth-state-repository.drizzle';
import { TokenIssuerService } from './infrastructure/services/token-issuer.service';
import { MailProducerService } from './infrastructure/services/mail-producer.service';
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
  imports: [CqrsModule, BullModule.registerQueue({ name: 'mail' }), JwtModule.register({})],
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
    MailProducerService,
    { provide: AuthMailPort, useExisting: MailProducerService },
  ],
})
export class AuthModule {}
