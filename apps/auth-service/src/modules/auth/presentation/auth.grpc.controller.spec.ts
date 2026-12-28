import { randomUUID } from 'node:crypto';
import { Metadata, status } from '@grpc/grpc-js';
import { Logger } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { AUTH_RPC_METADATA_KEY, LoginFailureReason } from '@libs/contracts/auth';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { isUuid } from '@libs/observability/events';
import * as telemetry from '@libs/observability/logger';
import { authTestConfiguration } from '../../../../../../test/unit/auth-core.fixture';
import { AuthGrpcController, authOperationFailureCode } from './auth.grpc.controller';

describe('Authenticated, validated and normalized auth RPC boundary', () => {
  afterEach(() => jest.restoreAllMocks());
  function fixture() {
    const config = authTestConfiguration();
    const commands = { execute: jest.fn(async () => ({ success: true })) };
    const controller = new AuthGrpcController(commands as unknown as CommandBus, config);
    const metadata = new Metadata();
    metadata.set(AUTH_RPC_METADATA_KEY, config.getOrThrow<string>('grpc.authService.sharedSecret'));
    const call = { cancelled: false, getDeadline: () => Date.now() + 5000, getAuthContext: () => ({}) };
    return { controller, commands, metadata, call, config };
  }
  const login = { email: 'unit@example.test', password: 'unit-password', requestIp: '', userAgent: '' };

  it('uses single trusted correlation IDs only after authenticating the caller', async () => {
    const f = fixture();
    const events = jest.spyOn(telemetry, 'recordEvent');
    const requestId = randomUUID();
    const callId = randomUUID();
    f.metadata.set('x-request-id', requestId);
    f.metadata.set('x-call-id', callId);
    const denied = f.metadata.clone();
    denied.remove(AUTH_RPC_METADATA_KEY);
    const get = jest.spyOn(denied, 'get');
    await expect(f.controller.login(login, denied, f.call)).rejects.toBeInstanceOf(RpcException);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(AUTH_RPC_METADATA_KEY);
    await f.controller.login(login, f.metadata, f.call);
    f.metadata.add('x-request-id', requestId);
    f.metadata.set('x-call-id', 'malformed');
    await f.controller.login(login, f.metadata, f.call);
    const records = events.mock.calls.map(([event]) => event).filter((event) => event.event === 'rpc_complete');
    expect(records[1]).toMatchObject({ side: 'server', request_id: requestId, call_id: callId, outcome: 'success' });
    expect(records[0].outcome).toBe('peer_rejected');
    for (const entry of [records[0], records[2]]) {
      expect(entry.request_id).not.toBe(requestId);
      expect(entry.call_id).not.toBe(callId);
      expect(isUuid(entry.request_id) && isUuid(entry.call_id)).toBe(true);
    }
  });

  it('tracks accepted work to completion and refuses calls after drain', async () => {
    const f = fixture();
    const lifecycle = new RuntimeLifecycle();
    lifecycle.serve();
    const events = jest.spyOn(telemetry, 'recordEvent');
    const commands = {
      execute: jest.fn(async () => {
        expect(lifecycle.activeCount).toBe(1);
        return { success: false, failureReason: LoginFailureReason.ACCOUNT_LOCKED };
      }),
    };
    const controller = new AuthGrpcController(commands as unknown as CommandBus, f.config, lifecycle);
    await controller.login(login, f.metadata, f.call);
    expect(lifecycle.activeCount).toBe(0);
    expect(events).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'ACCOUNT_LOCKED', rpc: 'Login', outcome: 'denied' }),
    );
    await lifecycle.stop(() => {});
    await expect(controller.login(login, f.metadata, f.call)).rejects.toMatchObject({
      error: { code: status.UNAVAILABLE },
    });
    expect(commands.execute).toHaveBeenCalledTimes(1);
  });

  it('rejects callers without metadata before executing authentication work', async () => {
    const f = fixture();
    await expect(f.controller.login(login)).rejects.toMatchObject({
      error: { code: status.UNAUTHENTICATED, message: 'AUTH_RPC_UNAUTHENTICATED' },
    });
    expect(f.commands.execute).not.toHaveBeenCalled();
  });

  it('rejects duplicate or incorrect caller credentials', async () => {
    const f = fixture();
    const [secret] = f.metadata.get(AUTH_RPC_METADATA_KEY);
    const binary = new Metadata();
    jest.spyOn(binary, 'get').mockReturnValue([Buffer.from(String(secret))]);
    await expect(f.controller.login(login, binary, f.call)).rejects.toMatchObject({
      error: { code: status.UNAUTHENTICATED },
    });
    f.metadata.add(AUTH_RPC_METADATA_KEY, 'incorrect');
    await expect(f.controller.login(login, f.metadata, f.call)).rejects.toBeInstanceOf(RpcException);
    f.metadata.set(AUTH_RPC_METADATA_KEY, String(secret) + ', second');
    await expect(f.controller.login(login, f.metadata, f.call)).rejects.toBeInstanceOf(RpcException);
    f.metadata.set(AUTH_RPC_METADATA_KEY, 'incorrect');
    await expect(f.controller.login(login, f.metadata, f.call)).rejects.toBeInstanceOf(RpcException);
    expect(f.commands.execute).not.toHaveBeenCalled();
  });

  it('keeps post-admission exceptions from impersonating a pre-dispatch validation failure', async () => {
    const f = fixture();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    f.commands.execute.mockRejectedValueOnce(
      new RpcException({ code: status.INVALID_ARGUMENT, message: 'AUTH_RPC_INVALID_INPUT' }),
    );
    await expect(f.controller.refreshTokens({ refreshToken: 'unit' }, f.metadata, f.call)).rejects.toMatchObject({
      error: { code: status.INTERNAL, message: 'AUTH_OPERATION_FAILED' },
    });
  });

  it('refuses missing, infinite, excessive and expired deadlines or a cancelled call before admission', async () => {
    const f = fixture();
    for (const deadline of [Infinity, NaN, new Date(Date.now() + 20_000), Date.now() - 1]) {
      await expect(
        f.controller.login(login, f.metadata, { ...f.call, getDeadline: () => deadline }),
      ).rejects.toMatchObject({ error: { code: status.DEADLINE_EXCEEDED } });
    }
    await expect(f.controller.login(login, f.metadata)).rejects.toMatchObject({
      error: { code: status.DEADLINE_EXCEEDED },
    });
    await expect(f.controller.login(login, f.metadata, { ...f.call, cancelled: true })).rejects.toMatchObject({
      error: { code: status.CANCELLED },
    });
    expect(f.commands.execute).not.toHaveBeenCalled();
  });

  it('requires an authenticated TLS peer when client trust is configured', async () => {
    const f = fixture();
    const config = authTestConfiguration();
    const secured = new ConfigService({
      host: config.get('host'),
      jwt: config.get('jwt'),
      captcha: config.get('captcha'),
      grpc: {
        authService: {
          sharedSecret: config.get('grpc.authService.sharedSecret'),
          tls: { clientDnsName: 'backend.local.test' },
        },
      },
    });
    f.metadata.set(AUTH_RPC_METADATA_KEY, config.getOrThrow<string>('grpc.authService.sharedSecret'));
    const controller = new AuthGrpcController(f.commands as unknown as CommandBus, secured);
    await expect(controller.login(login, f.metadata, f.call)).rejects.toMatchObject({
      error: { code: status.UNAUTHENTICATED },
    });
    await expect(
      controller.login(login, f.metadata, { ...f.call, getAuthContext: () => ({ transportSecurityType: 'ssl' }) }),
    ).rejects.toMatchObject({ error: { code: status.UNAUTHENTICATED } });
    expect(f.commands.execute).not.toHaveBeenCalled();
  });

  it('accepts omitted optional proto metadata without accepting supplied nonstrings', async () => {
    const f = fixture();
    await f.controller.login({ email: login.email, password: login.password }, f.metadata, f.call);
    await f.controller.refreshTokens({ refreshToken: 'unit' }, f.metadata, f.call);
    expect(f.commands.execute).toHaveBeenCalledTimes(2);
    await expect(
      f.controller.login({ ...login, userAgent: 1 as unknown as string }, f.metadata, f.call),
    ).rejects.toMatchObject({
      error: { code: status.INVALID_ARGUMENT, message: 'AUTH_RPC_INVALID_INPUT' },
    });
  });

  it('validates direct RPC email/password/metadata before dispatch', async () => {
    const f = fixture();
    await expect(f.controller.login({ ...login, password: 'x'.repeat(129) }, f.metadata, f.call)).rejects.toMatchObject(
      {
        error: { code: status.INVALID_ARGUMENT, message: 'AUTH_RPC_INVALID_INPUT' },
      },
    );
    await expect(f.controller.login({ ...login, email: 'invalid' }, f.metadata, f.call)).rejects.toBeInstanceOf(
      RpcException,
    );
    expect(f.commands.execute).not.toHaveBeenCalled();
  });

  it('dispatches every supported method with authenticated metadata', async () => {
    const f = fixture();
    const userId = randomUUID();
    await f.controller.login(login, f.metadata, f.call);
    await f.controller.refreshTokens({ refreshToken: 'unit', requestIp: '', userAgent: '' }, f.metadata, f.call);
    await f.controller.logout({ refreshToken: 'unit' }, f.metadata, f.call);
    await f.controller.forgotPassword({ email: login.email }, f.metadata, f.call);
    await f.controller.resetPassword({ token: 'a'.repeat(64), newPassword: 'unit-new-password' }, f.metadata, f.call);
    await f.controller.changePassword(
      { userId, accessToken: 'unit', currentPassword: 'old', newPassword: 'unit-new-password' },
      f.metadata,
      f.call,
    );
    await f.controller.logoutAll({ userId, accessToken: 'unit' }, f.metadata, f.call);
    expect(f.commands.execute).toHaveBeenCalledTimes(7);
  });

  it('rejects invalid direct RPC shapes on each remaining method', async () => {
    const f = fixture();
    const failures = [
      f.controller.refreshTokens({ refreshToken: '', requestIp: '', userAgent: '' }, f.metadata, f.call),
      f.controller.logout({ refreshToken: '' }, f.metadata, f.call),
      f.controller.forgotPassword({ email: 'invalid' }, f.metadata, f.call),
      f.controller.resetPassword({ token: 'bad', newPassword: 'unit-new-password' }, f.metadata, f.call),
      f.controller.changePassword(
        { userId: 'invalid', accessToken: 'unit', currentPassword: 'old', newPassword: 'unit-new-password' },
        f.metadata,
        f.call,
      ),
      f.controller.logoutAll({ userId: randomUUID(), accessToken: '' }, f.metadata, f.call),
    ];
    for (const promise of failures) await expect(promise).rejects.toBeInstanceOf(RpcException);
    expect(f.commands.execute).not.toHaveBeenCalled();
  });

  it('replaces nested database causes with a finite log and RPC code', async () => {
    const f = fixture();
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    f.commands.execute.mockRejectedValue(
      new Error('raw database values', { cause: { code: '23514', detail: 'raw parameters' } }),
    );
    await expect(f.controller.forgotPassword({ email: login.email }, f.metadata, f.call)).rejects.toMatchObject({
      error: { code: status.INTERNAL, message: 'AUTH_PERSISTENCE_FAILURE' },
    });
    expect(log).toHaveBeenCalledWith('AUTH_PERSISTENCE_FAILURE');
    expect(log.mock.calls.every((args) => args.length === 1)).toBe(true);
  });

  it('normalizes unknown failures without their raw messages', async () => {
    const f = fixture();
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    f.commands.execute.mockRejectedValue(new Error('raw operation details'));
    await expect(f.controller.login(login, f.metadata, f.call)).rejects.toMatchObject({
      error: { code: status.INTERNAL, message: 'AUTH_OPERATION_FAILED' },
    });
    expect(log).toHaveBeenCalledWith('AUTH_OPERATION_FAILED');
    expect(authOperationFailureCode({ cause: { code: 'ECONNREFUSED' } })).toBe('AUTH_PERSISTENCE_FAILURE');
  });
});
