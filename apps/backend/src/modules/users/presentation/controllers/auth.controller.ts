import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiTags,
  ApiOperation,
  ApiCookieAuth,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiBadRequestResponse,
  ApiUnauthorizedResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
} from '@nestjs/swagger';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { FastifyReply, FastifyRequest } from 'fastify';
import { Throttle } from '@nestjs/throttler';
import { authQuota } from '@/common/throttle/auth-quota';
import { authDeadlineMs } from '@libs/contracts/auth/grpc-credentials';
import { withAuthCall } from './auth-call';

import { JwtAuthGuard } from '@/guards/jwt-auth.guard';
import { CurrentUserId } from '@/decorators/current-user-id.decorator';
import { ClearAuthCookiesOnFailure } from '@/decorators/clear-auth-cookies-on-failure.decorator';
import { HttpAuthService } from '../../infrastructure/adapters/http-auth.service';
import { UserMapper } from '../mappers';
import { LogoutAllCommand } from '../../application/commands/logout-all.command';
import {
  AuthResponseDto,
  AccessTokenResponseDto,
  LogoutResponseDto,
  LoginBody,
  RefreshTokenBody,
  ForgotPasswordBody,
  ResetPasswordBody,
  ChangePasswordBody,
  SuccessResponseDto,
  UserDto,
} from '../dtos';
import { UserGetByIdQuery } from '../../application/queries';
import {
  UserLoginCommand,
  UserLogoutCommand,
  RefreshTokensCommand,
  ForgotPasswordCommand,
  ResetPasswordCommand,
  ChangePasswordCommand,
} from '../../application/commands';

import type { IdType } from '@/interfaces/id.type';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  private readonly deadlineMs: number;

  constructor(
    private readonly commandBus: CommandBus,
    private readonly queryBus: QueryBus,
    private readonly httpAuth: HttpAuthService,
    config: ConfigService,
  ) {
    this.deadlineMs = authDeadlineMs(config.get('grpc.authService.deadlineMs'));
  }

  @Get('csrf')
  @ApiOperation({ summary: 'Bootstrap a bound browser CSRF proof before login or after access expiry' })
  csrf(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply): { csrfToken: string } {
    return this.httpAuth.bootstrap(req, reply);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current authenticated user' })
  @ApiOkResponse({ type: UserDto })
  @ApiUnauthorizedResponse({ description: 'Not authenticated.' })
  me(@CurrentUserId() userId: IdType): Promise<UserDto> {
    return this.queryBus.execute(new UserGetByIdQuery(userId));
  }

  @Post('login')
  @Throttle({ default: authQuota('login') })
  @ApiOperation({ summary: 'Login with email and password' })
  @ApiOkResponse({
    type: AuthResponseDto,
    description: 'Authenticated successfully. Tokens may also be set as httpOnly cookies depending on auth mode.',
  })
  @ApiBadRequestResponse({ description: 'Validation error in request body.' })
  @ApiUnauthorizedResponse({
    description:
      'Invalid credentials or account not verified. After repeated failures response may include requiresCaptcha=true.',
  })
  @ApiForbiddenResponse({ description: 'Account is temporarily locked or blocked.' })
  async login(
    @Body() input: LoginBody,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AuthResponseDto> {
    const transport = this.httpAuth.loginTransport(req);
    const result = await withAuthCall(reply.raw, this.deadlineMs, (context) =>
      this.commandBus.execute(
        new UserLoginCommand(input, { requestIp: req.ip ?? '', userAgent: req.headers['user-agent'] ?? '' }, context),
      ),
    );
    return { ...this.httpAuth.presentTokens(reply, result.tokens, transport), user: UserMapper.toDto(result.user) };
  }

  @Post('refresh')
  @ApiOperation({ summary: 'Refresh access token' })
  @ApiCookieAuth('refreshToken')
  @ApiOkResponse({ type: AccessTokenResponseDto, description: 'New token pair issued.' })
  @ApiUnauthorizedResponse({ description: 'Refresh token missing, expired, or revoked.' })
  @ApiServiceUnavailableResponse({
    description:
      'If error.details.messageKey is user.auth.refreshOutcomeUnknown or the response is lost, discard credentials and sign in again. Never retry a refresh automatically.',
  })
  async refreshTokens(
    @Body() input: RefreshTokenBody,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AccessTokenResponseDto> {
    const { token: refreshToken, transport } = this.httpAuth.refreshCredential(req, input);

    if (!refreshToken) {
      throw new UnauthorizedException('user.auth.logout.tokenNotProvided');
    }

    try {
      const tokens = await withAuthCall(reply.raw, this.deadlineMs, (context) =>
        this.commandBus.execute(
          new RefreshTokensCommand(
            refreshToken,
            { requestIp: req.ip ?? '', userAgent: req.headers['user-agent'] ?? '' },
            context,
          ),
        ),
      );
      try {
        return this.httpAuth.presentTokens(reply, tokens, transport);
      } catch {
        throw new ServiceUnavailableException('user.auth.refreshOutcomeUnknown');
      }
    } catch (error) {
      if (transport === 'cookie') this.httpAuth.clear(reply);
      throw error;
    }
  }

  @Post('logout')
  @ApiOperation({ summary: 'Logout and invalidate refresh token' })
  @ApiCookieAuth('refreshToken')
  @ApiOkResponse({ type: LogoutResponseDto })
  async logout(
    @Body() input: RefreshTokenBody,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<LogoutResponseDto> {
    const clearCookies = this.httpAuth.logoutUsesCookies(req, input);
    try {
      const { token: refreshToken } = this.httpAuth.refreshCredential(req, input);
      if (!refreshToken) return { success: false, message: 'user.auth.logout.tokenNotProvided' };
      return await withAuthCall(reply.raw, this.deadlineMs, (context) =>
        this.commandBus.execute(new UserLogoutCommand(refreshToken, context)),
      );
    } finally {
      if (clearCookies) this.httpAuth.clear(reply);
    }
  }

  @Post('logout-all')
  @UseGuards(JwtAuthGuard)
  @ClearAuthCookiesOnFailure()
  @ApiOperation({ summary: 'Revoke all sessions for the authenticated account' })
  async logoutAll(
    @CurrentUserId() userId: IdType,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<SuccessResponseDto> {
    try {
      const token = this.httpAuth.accessToken(req);
      if (!token) throw new UnauthorizedException('user.auth.invalidJwtPayload');
      return await withAuthCall(reply.raw, this.deadlineMs, (context) =>
        this.commandBus.execute(new LogoutAllCommand(userId, token, context)),
      );
    } finally {
      this.httpAuth.clear(reply);
    }
  }

  @Post('forgot-password')
  @ApiOperation({ summary: 'Request password reset link via email' })
  @ApiOkResponse({ type: SuccessResponseDto, description: 'Reset email sent if the account exists.' })
  @ApiBadRequestResponse({ description: 'Invalid email format.' })
  @Throttle({ default: authQuota('forgot') })
  async forgotPassword(
    @Body() input: ForgotPasswordBody,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<SuccessResponseDto> {
    return withAuthCall(reply.raw, this.deadlineMs, (context) =>
      this.commandBus.execute(new ForgotPasswordCommand(input.email, context)),
    );
  }

  @Post('reset-password')
  @ApiOperation({ summary: 'Reset password using token from email' })
  @ApiOkResponse({ type: SuccessResponseDto })
  @ApiBadRequestResponse({ description: 'Token expired, already used, or password too weak.' })
  async resetPassword(
    @Body() input: ResetPasswordBody,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<SuccessResponseDto> {
    try {
      return await withAuthCall(reply.raw, this.deadlineMs, (context) =>
        this.commandBus.execute(new ResetPasswordCommand(input.token, input.newPassword, context)),
      );
    } finally {
      this.httpAuth.clear(reply);
    }
  }

  @Post('change-password')
  @UseGuards(JwtAuthGuard)
  @ClearAuthCookiesOnFailure()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Change password (requires current password)' })
  @ApiOkResponse({ type: SuccessResponseDto })
  @ApiBadRequestResponse({ description: 'Current password incorrect or new password too weak.' })
  async changePassword(
    @CurrentUserId() userId: IdType,
    @Body() input: ChangePasswordBody,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<SuccessResponseDto> {
    try {
      const accessToken = this.httpAuth.accessToken(req);
      if (!accessToken) throw new UnauthorizedException('user.auth.invalidJwtPayload');
      return await withAuthCall(reply.raw, this.deadlineMs, (context) =>
        this.commandBus.execute(
          new ChangePasswordCommand(userId, input.currentPassword, input.newPassword, accessToken, context),
        ),
      );
    } finally {
      this.httpAuth.clear(reply);
    }
  }
}
