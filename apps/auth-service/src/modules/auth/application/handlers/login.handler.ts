import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { PasswordService } from '@libs/auth/password.service';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';
import { digestAuthToken } from '@libs/auth/auth-token';
import { hashCaptchaSubject } from '@libs/auth/captcha-proof';
import { LoginFailureReason, LoginResponse } from '@libs/contracts/auth';
import { AuthUser } from '../../domain/entities/auth-user.entity';
import { LoginCommand } from '../commands/login.command';
import {
  CAPTCHA_ATTEMPT_THRESHOLD,
  LOCK_ATTEMPT_THRESHOLD,
  LOCK_DURATION_MS,
  activeAccount,
  credentialsFor,
  currentFailureCount,
  sameCredentialSnapshot,
} from '../auth-policy';
import { AuthStateRepository } from '../ports/auth-state.repository';
import { AuthTokenIssuer } from '../ports/auth-token-issuer.port';
import { AuthMailPort } from '../ports/auth-mail.port';

const EMPTY = { accessToken: '', refreshToken: '', csrfToken: '', userId: '', email: '' };
function denied(reason: LoginFailureReason, lockedUntil = '', requiresCaptcha = false): LoginResponse {
  return { ...EMPTY, success: false, failureReason: reason, lockedUntil, requiresCaptcha };
}
interface LoginTransition {
  response: LoginResponse;
  lockNotice?: { user: AuthUser; until: Date };
}

@CommandHandler(LoginCommand)
export class LoginHandler implements ICommandHandler<LoginCommand> {
  private readonly logger = new Logger(LoginHandler.name);
  private readonly captchaPepper: string;

  constructor(
    private readonly state: AuthStateRepository,
    private readonly passwords: PasswordService,
    private readonly issuer: AuthTokenIssuer,
    private readonly mail: AuthMailPort,
    config: ConfigService,
  ) {
    this.captchaPepper = resolveAuthConfiguration((key) => config.get<unknown>(key)).captchaHashPepper;
  }

  async execute(command: LoginCommand): Promise<LoginResponse> {
    const snapshot = await this.state.findUserByEmail(command.email);
    if (!snapshot) return denied(LoginFailureReason.USER_NOT_FOUND);
    const earlyDenial = this.accountDenial(snapshot, new Date());
    if (earlyDenial) return earlyDenial;
    if (currentFailureCount(snapshot, new Date()) >= CAPTCHA_ATTEMPT_THRESHOLD && !command.captchaProof) {
      return denied(LoginFailureReason.CAPTCHA_REQUIRED, '', true);
    }

    // Argon2/legacy rehash never holds a PostgreSQL transaction or row lock.
    const passwordValid =
      !!snapshot.password && (await this.passwords.verifyPassword(snapshot.password, command.password));
    const replacementHash =
      passwordValid && snapshot.password && this.passwords.needsRehash(snapshot.password)
        ? await this.passwords.hashPassword(command.password)
        : undefined;

    const result = await this.state.withUserTransaction<LoginTransition>(snapshot.id, async (transaction) => {
      const current = transaction.user;
      if (!current) return { response: denied(LoginFailureReason.USER_NOT_FOUND) };
      const now = new Date();
      const policyDenial = this.accountDenial(current, now);
      if (policyDenial) return { response: policyDenial };
      if (!sameCredentialSnapshot(current, snapshot)) {
        return { response: denied(LoginFailureReason.INVALID_CREDENTIALS) };
      }

      const failures = currentFailureCount(current, now);
      if (failures >= CAPTCHA_ATTEMPT_THRESHOLD || command.captchaProof) {
        const accepted =
          !!command.captchaProof &&
          (await transaction.consumeLoginProof(
            digestAuthToken(command.captchaProof),
            hashCaptchaSubject(this.captchaPepper, current.email),
            now,
          ));
        if (!accepted) return { response: denied(LoginFailureReason.CAPTCHA_REQUIRED, '', true) };
      }

      if (!passwordValid) {
        const attempts = failures + 1;
        const until = attempts >= LOCK_ATTEMPT_THRESHOLD ? new Date(now.getTime() + LOCK_DURATION_MS) : null;
        await transaction.updateUser({
          failedLoginAttempts: attempts,
          failedLoginWindowStartedAt: failures ? current.failedLoginWindowStartedAt : now,
          lockedUntil: until,
        });
        return {
          response: denied(LoginFailureReason.INVALID_CREDENTIALS, '', attempts >= CAPTCHA_ATTEMPT_THRESHOLD),
          ...(until ? { lockNotice: { user: current, until } } : {}),
        };
      }

      const sessionId = randomUUID();
      const expiresAt = this.issuer.sessionDeadline(now);
      const tokens = this.issuer.issueTokens(credentialsFor(current, sessionId), expiresAt, now);
      await transaction.updateUser({
        ...(replacementHash ? { password: replacementHash } : {}),
        failedLoginAttempts: 0,
        failedLoginWindowStartedAt: null,
        lockedUntil: null,
      });
      await transaction.createSession({
        id: sessionId,
        userId: current.id,
        tokenVersion: current.tokenVersion,
        createdAt: now,
        expiresAt,
        revokedAt: null,
      });
      await transaction.createRefresh({
        userId: current.id,
        sessionId,
        tokenDigest: digestAuthToken(tokens.refreshToken),
        expiresAt: tokens.refreshExpiresAt,
        consumedAt: null,
        isRevoked: false,
        fingerprint: command.requestIp || 'unknown',
        userAgent: command.userAgent || 'unknown',
      });
      return {
        response: {
          success: true,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          csrfToken: '',
          userId: current.id,
          email: current.email,
          failureReason: '',
          lockedUntil: '',
          requiresCaptcha: false,
        },
      };
    });

    if (result.lockNotice) {
      try {
        await this.mail.queueMail({
          to: result.lockNotice.user.email,
          subject: 'Security alert: account temporarily locked',
          template: 'notification',
          context: {
            title: 'Account temporarily locked',
            message: 'Too many failed login attempts. Login has been temporarily locked for security reasons.',
            lockedUntil: result.lockNotice.until.toISOString(),
          },
        });
      } catch {
        this.logger.error('AUTH_LOCK_NOTICE_ENQUEUE_FAILED');
      }
    }
    return result.response;
  }

  private accountDenial(user: AuthUser, now: Date): LoginResponse | null {
    if (!user.verified) return denied(LoginFailureReason.NOT_VERIFIED);
    if (user.blocked) return denied(LoginFailureReason.BLOCKED);
    if (user.lockedUntil && user.lockedUntil.getTime() > now.getTime()) {
      return denied(LoginFailureReason.ACCOUNT_LOCKED, user.lockedUntil.toISOString());
    }
    return activeAccount(user) ? null : denied(LoginFailureReason.INVALID_CREDENTIALS);
  }
}
