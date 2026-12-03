import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { digestAuthToken } from '@libs/auth/auth-token';
import {
  LoginFailureReason,
  RefreshTokensFailureReason,
  ChangePasswordFailureReason,
  ResetPasswordFailureReason,
} from '@libs/contracts/auth';
import { authFixture } from '../../../../../../../test/unit/auth-core.fixture';
import { LoginHandler } from './login.handler';
import { RefreshTokensHandler } from './refresh-tokens.handler';
import { ForgotPasswordHandler } from './forgot-password.handler';
import { ResetPasswordHandler } from './reset-password.handler';
import { ChangePasswordHandler } from './change-password.handler';
import { LogoutHandler } from './logout.handler';
import { LogoutAllHandler } from './logout-all.handler';
import { LoginCommand } from '../commands/login.command';
import { RefreshTokensCommand } from '../commands/refresh-tokens.command';
import { ResetPasswordCommand } from '../commands/reset-password.command';
import { ChangePasswordCommand } from '../commands/change-password.command';
import { ForgotPasswordCommand } from '../commands/forgot-password.command';
import { LogoutCommand } from '../commands/logout.command';
import { LogoutAllCommand } from '../commands/logout-all.command';

describe('Authoritative auth application transitions', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  function fixture() {
    const f = authFixture();
    return {
      ...f,
      login: new LoginHandler(f.state, f.passwords, f.issuer, f.config),
      refresh: new RefreshTokensHandler(f.state, f.issuer),
      forgot: new ForgotPasswordHandler(f.state, f.issuer),
      reset: new ResetPasswordHandler(f.state, f.passwords),
      change: new ChangePasswordHandler(f.state, f.passwords, f.issuer),
      logout: new LogoutHandler(f.state, f.issuer),
      logoutAll: new LogoutAllHandler(f.state, f.issuer),
      loginCommand: new LoginCommand(f.user.email, 'unit-password', '', ''),
      refreshCommand: new RefreshTokensCommand('unit-refresh', '', ''),
    };
  }

  it('does not verify a missing account', async () => {
    const f = fixture();
    f.state.snapshot = null;
    expect((await f.login.execute(f.loginCommand)).failureReason).toBe(LoginFailureReason.USER_NOT_FOUND);
    expect(f.passwords.verifyPassword).not.toHaveBeenCalled();
  });

  it.each([
    ['unverified', LoginFailureReason.NOT_VERIFIED],
    ['blocked', LoginFailureReason.BLOCKED],
    ['locked', LoginFailureReason.ACCOUNT_LOCKED],
  ])('rejects %s accounts before Argon2 and sends no repeat lock notice', async (kind, reason) => {
    const f = fixture();
    if (kind === 'unverified') f.user.verified = false;
    if (kind === 'blocked') f.user.blocked = true;
    if (kind === 'locked') f.user.lockedUntil = new Date(Date.now() + 60_000);
    expect((await f.login.execute(f.loginCommand)).failureReason).toBe(reason);
    expect(f.passwords.verifyPassword).not.toHaveBeenCalled();
    expect(f.state.transaction.recordMailIntent).not.toHaveBeenCalled();
  });

  it('requires a real proof at the threshold before password verification', async () => {
    const f = fixture();
    f.user.failedLoginAttempts = 3;
    f.user.failedLoginWindowStartedAt = new Date();
    const result = await f.login.execute(f.loginCommand);
    expect(result.failureReason).toBe(LoginFailureReason.CAPTCHA_REQUIRED);
    expect(result.requiresCaptcha).toBe(true);
    expect(f.passwords.verifyPassword).not.toHaveBeenCalled();
  });

  it('rechecks CAPTCHA threshold after asynchronous credential verification', async () => {
    const f = fixture();
    f.state.current!.failedLoginAttempts = 3;
    f.state.current!.failedLoginWindowStartedAt = new Date();
    expect((await f.login.execute(f.loginCommand)).failureReason).toBe(LoginFailureReason.CAPTCHA_REQUIRED);
    expect(f.state.transaction.createSession).not.toHaveBeenCalled();
    expect(f.state.transaction.updateUser).not.toHaveBeenCalled();
  });

  it('does not count missing or invalid proof as a password failure', async () => {
    const f = fixture();
    f.state.current!.failedLoginAttempts = 3;
    f.state.current!.failedLoginWindowStartedAt = new Date();
    const command = new LoginCommand(f.user.email, 'unit-password', '', '', 'invalid-proof');
    expect((await f.login.execute(command)).failureReason).toBe(LoginFailureReason.CAPTCHA_REQUIRED);
    expect(f.state.transaction.consumeLoginProof).toHaveBeenCalledTimes(1);
    expect(f.state.transaction.updateUser).not.toHaveBeenCalled();
  });

  it('consumes a valid proof and commits bookkeeping for incorrect credentials', async () => {
    const f = fixture();
    f.state.current!.failedLoginAttempts = 3;
    f.state.current!.failedLoginWindowStartedAt = new Date();
    f.passwords.verifyPassword.mockResolvedValue(false);
    f.state.transaction.consumeLoginProof.mockResolvedValue(true);
    const result = await f.login.execute(new LoginCommand(f.user.email, 'unit-password', '', '', 'proof'));
    expect(result.failureReason).toBe(LoginFailureReason.INVALID_CREDENTIALS);
    expect(f.state.current!.failedLoginAttempts).toBe(4);
    expect(f.state.transaction.consumeLoginProof).toHaveBeenCalledTimes(1);
    expect(f.state.transaction.createSession).not.toHaveBeenCalled();
  });

  it('locks at five and emits exactly one notice after the committed transition', async () => {
    const f = fixture();
    f.state.current!.failedLoginAttempts = 4;
    f.state.current!.failedLoginWindowStartedAt = new Date();
    f.passwords.verifyPassword.mockResolvedValue(false);
    f.state.transaction.consumeLoginProof.mockResolvedValue(true);
    f.state.transaction.recordMailIntent.mockImplementation(async () => {
      expect(f.state.current!.failedLoginAttempts).toBe(5);
      expect(f.state.current!.lockedUntil).toBeInstanceOf(Date);
    });
    await f.login.execute(new LoginCommand(f.user.email, 'unit-password', '', '', 'proof'));
    expect(f.state.transaction.recordMailIntent).toHaveBeenCalledTimes(1);
    expect(f.state.current!.lockedUntil!.getTime() - Date.now()).toBeGreaterThan(1_790_000);
  });

  it('fails closed if recording a lock notice fails', async () => {
    const f = fixture();
    f.state.current!.failedLoginAttempts = 4;
    f.state.current!.failedLoginWindowStartedAt = new Date();
    f.passwords.verifyPassword.mockResolvedValue(false);
    f.state.transaction.consumeLoginProof.mockResolvedValue(true);
    f.state.transaction.recordMailIntent.mockRejectedValue(new Error('sensitive transport context'));
    await expect(f.login.execute(new LoginCommand(f.user.email, 'unit-password', '', '', 'proof'))).rejects.toThrow();
    expect(f.issuer.issueTokens).not.toHaveBeenCalled();
  });

  it('starts a new fixed window after expiration and counts passwordless accounts', async () => {
    const f = fixture();
    f.user.password = null;
    f.state.current!.password = null;
    f.state.current!.failedLoginAttempts = 4;
    f.state.current!.failedLoginWindowStartedAt = new Date(Date.now() - 901_000);
    await f.login.execute(f.loginCommand);
    expect(f.state.current!.failedLoginAttempts).toBe(1);
    expect(f.passwords.verifyPassword).not.toHaveBeenCalled();
  });

  it.each(['password', 'epoch', 'role', 'blocked', 'deleted'])(
    'does not issue from a stale %s snapshot',
    async (change) => {
      const f = fixture();
      f.passwords.needsRehash.mockReturnValue(true);
      f.passwords.hashPassword.mockImplementation(async () => {
        expect(f.state.transactions).toBe(0);
        if (change === 'password') f.state.current!.password = 'concurrently-changed';
        if (change === 'epoch') f.state.current!.tokenVersion += 1;
        if (change === 'role') f.state.current!.roleId = randomUUID();
        if (change === 'blocked') f.state.current!.blocked = true;
        if (change === 'deleted') f.state.current = null;
        return 'unit-legacy-rehash';
      });
      expect((await f.login.execute(f.loginCommand)).success).toBe(false);
      expect(f.state.transaction.createSession).not.toHaveBeenCalled();
      expect(f.state.transaction.updateUser).not.toHaveBeenCalled();
    },
  );

  it('issues a stable session only after current-state checks and stores refresh digest', async () => {
    const f = fixture();
    f.passwords.needsRehash.mockReturnValue(true);
    expect((await f.login.execute(f.loginCommand)).success).toBe(true);
    expect(f.state.transaction.createSession).toHaveBeenCalledTimes(1);
    const created = f.state.transaction.createRefresh.mock.calls[0][0];
    expect(created.tokenDigest === digestAuthToken('unit-refresh')).toBe(true);
    expect(created.sessionId === f.state.transaction.createSession.mock.calls[0][0].id).toBe(true);
    expect(f.state.current!.password === 'unit-new-credential').toBe(true);
    expect(f.state.current!.failedLoginAttempts).toBe(0);
  });

  it('rejects invalid refresh signatures without touching persistence', async () => {
    const f = fixture();
    f.issuer.validateRefreshToken.mockReturnValue(null);
    expect((await f.refresh.execute(f.refreshCommand)).failureReason).toBe(
      RefreshTokensFailureReason.INVALID_JWT_PAYLOAD,
    );
    expect(f.state.transactions).toBe(0);
  });

  it.each(['missing', 'wrong-family'])('never revokes a guessed session for %s refresh state', async (kind) => {
    const f = fixture();
    if (kind === 'missing') f.state.transaction.findRefreshForUpdate.mockResolvedValue(null);
    else
      f.state.transaction.findRefreshForUpdate.mockResolvedValue({
        id: randomUUID(),
        userId: f.user.id,
        sessionId: randomUUID(),
        tokenDigest: 'b'.repeat(64),
        expiresAt: f.session.expiresAt,
        isRevoked: false,
        consumedAt: null,
      });
    expect((await f.refresh.execute(f.refreshCommand)).success).toBe(false);
    expect(f.state.transaction.revokeSession).not.toHaveBeenCalled();
  });

  it('returns a replay denial after revoking exactly its persisted family', async () => {
    const f = fixture();
    f.state.transaction.findRefreshForUpdate.mockResolvedValue({
      id: randomUUID(),
      userId: f.user.id,
      sessionId: f.session.id,
      tokenDigest: 'b'.repeat(64),
      expiresAt: f.session.expiresAt,
      isRevoked: false,
      consumedAt: new Date(),
    });
    expect((await f.refresh.execute(f.refreshCommand)).failureReason).toBe(RefreshTokensFailureReason.TOKEN_REVOKED);
    expect(f.state.transaction.revokeSession.mock.calls[0][0] === f.session.id).toBe(true);
    expect(f.state.transaction.revokeAllSessions).not.toHaveBeenCalled();
  });

  it.each(['expiry', 'revoked-session', 'epoch', 'blocked', 'unverified', 'deleted'])(
    'rejects refresh after %s change',
    async (kind) => {
      const f = fixture();
      if (kind === 'expiry') f.session.expiresAt = new Date(0);
      if (kind === 'revoked-session') f.session.revokedAt = new Date();
      if (kind === 'epoch') f.state.current!.tokenVersion += 1;
      if (kind === 'blocked') f.state.current!.blocked = true;
      if (kind === 'unverified') f.state.current!.verified = false;
      if (kind === 'deleted') f.state.current = null;
      expect((await f.refresh.execute(f.refreshCommand)).success).toBe(false);
      expect(f.state.transaction.consumeRefresh).not.toHaveBeenCalled();
    },
  );

  it('rotates one predecessor and preserves the absolute deadline', async () => {
    const f = fixture();
    expect((await f.refresh.execute(f.refreshCommand)).success).toBe(true);
    expect(f.state.transaction.consumeRefresh).toHaveBeenCalledTimes(1);
    expect(f.state.transaction.createRefresh).toHaveBeenCalledTimes(1);
    expect(f.issuer.issueTokens.mock.calls[0][1].getTime()).toBe(f.session.expiresAt.getTime());
  });

  it('propagates unexpected rotation persistence failure for transaction rollback', async () => {
    const f = fixture();
    f.state.transaction.createRefresh.mockRejectedValue(new Error('unit database failure'));
    await expect(f.refresh.execute(f.refreshCommand)).rejects.toThrow('unit database failure');
  });

  it('does not reveal an absent/ineligible recovery account or enqueue mail', async () => {
    const f = fixture();
    f.state.snapshot = null;
    expect(await f.forgot.execute(new ForgotPasswordCommand(f.user.email))).toEqual({ success: true, userId: '' });
    expect(f.state.transaction.recordMailIntent).not.toHaveBeenCalled();
  });

  it('preserves the uniform public result when the intent transaction fails', async () => {
    const f = fixture();
    f.state.transaction.recordMailIntent.mockRejectedValue(new Error('unit mail failure'));
    expect((await f.forgot.execute(new ForgotPasswordCommand(f.user.email))).success).toBe(true);
    const recovery = f.state.transaction.createRecovery.mock.calls[0][0];
    expect(/^[a-f0-9]{64}$/.test(recovery.tokenDigest)).toBe(true);
    expect(recovery.tokenVersion).toBe(1);
    expect(Logger.prototype.error).toHaveBeenCalledWith('AUTH_RECOVERY_INTENT_FAILED');
  });

  it('does not send a current-epoch recovery link to a stale email snapshot', async () => {
    const f = fixture();
    f.state.current!.email = randomUUID() + '@example.test';
    const result = await f.forgot.execute(new ForgotPasswordCommand(f.user.email));
    expect(result.success).toBe(true);
    expect(f.state.transaction.createRecovery).not.toHaveBeenCalled();
    expect(f.state.transaction.recordMailIntent).not.toHaveBeenCalled();
  });

  it('does not hide unexpected recovery persistence failure as success', async () => {
    const f = fixture();
    f.state.transaction.createRecovery.mockRejectedValue(new Error('unit database failure'));
    await expect(f.forgot.execute(new ForgotPasswordCommand(f.user.email))).rejects.toThrow('unit database failure');
    expect(f.state.transaction.recordMailIntent).not.toHaveBeenCalled();
  });

  function recovery(f: ReturnType<typeof fixture>) {
    f.state.recovery = {
      id: randomUUID(),
      userId: f.user.id,
      tokenDigest: 'c'.repeat(64),
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 60_000),
      isUsed: false,
      revokedAt: null,
    };
    return new ResetPasswordCommand('unit-recovery', 'unit-new-password');
  }

  it('rejects weak reset password before reading token state', async () => {
    const f = fixture();
    expect((await f.reset.execute(new ResetPasswordCommand('unused', 'short'))).failureReason).toBe(
      ResetPasswordFailureReason.WEAK_PASSWORD,
    );
    expect(f.state.findRecovery).not.toHaveBeenCalled();
  });

  it.each(['absent', 'used', 'expired', 'revoked', 'epoch'])('rejects %s reset state before hashing', async (kind) => {
    const f = fixture();
    const command = recovery(f);
    if (kind === 'absent') f.state.recovery = null;
    if (kind === 'used') f.state.recovery!.isUsed = true;
    if (kind === 'expired') f.state.recovery!.expiresAt = new Date(0);
    if (kind === 'revoked') f.state.recovery!.revokedAt = new Date();
    if (kind === 'epoch') f.state.recovery!.tokenVersion += 1;
    expect((await f.reset.execute(command)).success).toBe(false);
    expect(f.passwords.hashPassword).not.toHaveBeenCalled();
  });

  it('rechecks reset consumption after hashing and locks sessions before recovery row', async () => {
    const f = fixture();
    const command = recovery(f);
    f.passwords.hashPassword.mockImplementation(async () => {
      f.state.recovery!.isUsed = true;
      return 'unit-hash';
    });
    expect((await f.reset.execute(command)).success).toBe(false);
    expect(f.state.transaction.updateUser).not.toHaveBeenCalled();
    expect(f.state.transaction.lockAllSessions.mock.invocationCallOrder[0]).toBeLessThan(
      f.state.transaction.findRecoveryForUpdate.mock.invocationCallOrder[0],
    );
  });

  it('changes password, consumes reset, advances epoch and revokes sessions/recovery together', async () => {
    const f = fixture();
    const command = recovery(f);
    expect((await f.reset.execute(command)).success).toBe(true);
    expect(f.state.current!.tokenVersion).toBe(2);
    expect(f.state.transaction.consumeRecovery).toHaveBeenCalledTimes(1);
    expect(f.state.transaction.revokeAllSessions).toHaveBeenCalledTimes(1);
    expect(f.state.transaction.revokeRecovery).toHaveBeenCalledTimes(1);
  });

  it('rejects reset from a stale password snapshot', async () => {
    const f = fixture();
    const command = recovery(f);
    f.passwords.hashPassword.mockImplementation(async () => {
      f.state.current!.password = 'other-change';
      return 'unit-hash';
    });
    expect((await f.reset.execute(command)).success).toBe(false);
    expect(f.state.transaction.updateUser).not.toHaveBeenCalled();
  });

  it('binds password change to verified access subject', async () => {
    const f = fixture();
    expect(
      (await f.change.execute(new ChangePasswordCommand(randomUUID(), 'old', 'unit-new-password', 'unit-access')))
        .failureReason,
    ).toBe(ChangePasswordFailureReason.INVALID_SESSION);
    expect(f.passwords.verifyPassword).not.toHaveBeenCalled();
  });

  it('rejects an incorrect current password without writing', async () => {
    const f = fixture();
    f.passwords.verifyPassword.mockResolvedValue(false);
    expect(
      (await f.change.execute(new ChangePasswordCommand(f.user.id, 'old', 'unit-new-password', 'unit-access')))
        .failureReason,
    ).toBe(ChangePasswordFailureReason.CURRENT_PASSWORD_INVALID);
    expect(f.state.transactions).toBe(0);
  });

  it('rejects a concurrently revoked change session', async () => {
    const f = fixture();
    f.session.revokedAt = new Date();
    expect(
      (await f.change.execute(new ChangePasswordCommand(f.user.id, 'old', 'unit-new-password', 'unit-access'))).success,
    ).toBe(false);
    expect(f.state.transaction.updateUser).not.toHaveBeenCalled();
  });

  it('advances epoch and revokes all sessions after verified password change', async () => {
    const f = fixture();
    expect(
      (await f.change.execute(new ChangePasswordCommand(f.user.id, 'old', 'unit-new-password', 'unit-access'))).success,
    ).toBe(true);
    expect(f.state.current!.tokenVersion).toBe(2);
    expect(f.state.transaction.revokeAllSessions).toHaveBeenCalledTimes(1);
    expect(f.state.transaction.revokeRecovery).toHaveBeenCalledTimes(1);
  });

  it('does not revoke a guessed logout family', async () => {
    const f = fixture();
    f.state.transaction.findRefreshForUpdate.mockResolvedValue(null);
    expect((await f.logout.execute(new LogoutCommand('unknown'))).success).toBe(false);
    expect(f.state.transaction.revokeSession).not.toHaveBeenCalled();
  });

  it('revokes exactly the persisted logout session', async () => {
    const f = fixture();
    expect((await f.logout.execute(new LogoutCommand('unit-refresh'))).success).toBe(true);
    expect(f.state.transaction.revokeSession.mock.calls[0][0] === f.session.id).toBe(true);
  });

  it('logout-all requires current subject/session and advances account epoch', async () => {
    const f = fixture();
    expect((await f.logoutAll.execute(new LogoutAllCommand('unit-access', randomUUID()))).success).toBe(false);
    expect((await f.logoutAll.execute(new LogoutAllCommand('unit-access', f.user.id))).success).toBe(true);
    expect(f.state.current!.tokenVersion).toBe(2);
    expect(f.state.transaction.revokeAllSessions).toHaveBeenCalledTimes(1);
  });

  it('rechecks access expiry at the locked password-change transition', async () => {
    const f = fixture();
    f.issuer.validateAccessToken.mockReturnValue({ ...f.claims, typ: 'access', exp: 1 });
    expect(
      (await f.change.execute(new ChangePasswordCommand(f.user.id, 'old', 'unit-new-password', 'unit-access'))).success,
    ).toBe(false);
    expect(f.state.transaction.updateUser).not.toHaveBeenCalled();
  });
});
