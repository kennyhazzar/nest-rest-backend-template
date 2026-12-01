import { randomUUID } from 'node:crypto';
import { Metadata, status } from '@grpc/grpc-js';
import { Logger } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { RpcException } from '@nestjs/microservices';
import { AUTH_RPC_METADATA_KEY } from '@libs/contracts/auth';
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
    return { controller, commands, metadata };
  }
  const login = { email: 'unit@example.test', password: 'unit-password', requestIp: '', userAgent: '' };

  it('rejects callers without metadata before executing authentication work', async () => {
    const f = fixture();
    await expect(f.controller.login(login)).rejects.toMatchObject({
      error: { code: status.UNAUTHENTICATED, message: 'AUTH_RPC_UNAUTHENTICATED' },
    });
    expect(f.commands.execute).not.toHaveBeenCalled();
  });

  it('rejects duplicate or incorrect caller credentials', async () => {
    const f = fixture();
    f.metadata.add(AUTH_RPC_METADATA_KEY, 'incorrect');
    await expect(f.controller.login(login, f.metadata)).rejects.toBeInstanceOf(RpcException);
    f.metadata.set(AUTH_RPC_METADATA_KEY, 'incorrect');
    await expect(f.controller.login(login, f.metadata)).rejects.toBeInstanceOf(RpcException);
    expect(f.commands.execute).not.toHaveBeenCalled();
  });

  it('accepts omitted optional proto metadata without accepting supplied nonstrings', async () => {
    const f = fixture();
    await f.controller.login({ email: login.email, password: login.password }, f.metadata);
    await f.controller.refreshTokens({ refreshToken: 'unit' }, f.metadata);
    expect(f.commands.execute).toHaveBeenCalledTimes(2);
    await expect(f.controller.login({ ...login, userAgent: 1 as unknown as string }, f.metadata)).rejects.toMatchObject(
      {
        error: { code: status.INVALID_ARGUMENT, message: 'AUTH_RPC_INVALID_INPUT' },
      },
    );
  });

  it('validates direct RPC email/password/metadata before dispatch', async () => {
    const f = fixture();
    await expect(f.controller.login({ ...login, password: 'x'.repeat(129) }, f.metadata)).rejects.toMatchObject({
      error: { code: status.INVALID_ARGUMENT, message: 'AUTH_RPC_INVALID_INPUT' },
    });
    await expect(f.controller.login({ ...login, email: 'invalid' }, f.metadata)).rejects.toBeInstanceOf(RpcException);
    expect(f.commands.execute).not.toHaveBeenCalled();
  });

  it('dispatches every supported method with authenticated metadata', async () => {
    const f = fixture();
    const userId = randomUUID();
    await f.controller.login(login, f.metadata);
    await f.controller.refreshTokens({ refreshToken: 'unit', requestIp: '', userAgent: '' }, f.metadata);
    await f.controller.logout({ refreshToken: 'unit' }, f.metadata);
    await f.controller.forgotPassword({ email: login.email }, f.metadata);
    await f.controller.resetPassword({ token: 'a'.repeat(64), newPassword: 'unit-new-password' }, f.metadata);
    await f.controller.changePassword(
      { userId, accessToken: 'unit', currentPassword: 'old', newPassword: 'unit-new-password' },
      f.metadata,
    );
    await f.controller.logoutAll({ userId, accessToken: 'unit' }, f.metadata);
    expect(f.commands.execute).toHaveBeenCalledTimes(7);
  });

  it('rejects invalid direct RPC shapes on each remaining method', async () => {
    const f = fixture();
    const failures = [
      f.controller.refreshTokens({ refreshToken: '', requestIp: '', userAgent: '' }, f.metadata),
      f.controller.logout({ refreshToken: '' }, f.metadata),
      f.controller.forgotPassword({ email: 'invalid' }, f.metadata),
      f.controller.resetPassword({ token: 'bad', newPassword: 'unit-new-password' }, f.metadata),
      f.controller.changePassword(
        { userId: 'invalid', accessToken: 'unit', currentPassword: 'old', newPassword: 'unit-new-password' },
        f.metadata,
      ),
      f.controller.logoutAll({ userId: randomUUID(), accessToken: '' }, f.metadata),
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
    await expect(f.controller.forgotPassword({ email: login.email }, f.metadata)).rejects.toMatchObject({
      error: { code: status.INTERNAL, message: 'AUTH_PERSISTENCE_FAILURE' },
    });
    expect(log).toHaveBeenCalledWith('AUTH_PERSISTENCE_FAILURE');
    expect(log.mock.calls.every((args) => args.length === 1)).toBe(true);
  });

  it('normalizes unknown failures without their raw messages', async () => {
    const f = fixture();
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    f.commands.execute.mockRejectedValue(new Error('raw operation details'));
    await expect(f.controller.login(login, f.metadata)).rejects.toMatchObject({
      error: { code: status.INTERNAL, message: 'AUTH_OPERATION_FAILED' },
    });
    expect(log).toHaveBeenCalledWith('AUTH_OPERATION_FAILED');
    expect(authOperationFailureCode({ cause: { code: 'ECONNREFUSED' } })).toBe('AUTH_PERSISTENCE_FAILURE');
  });
});
