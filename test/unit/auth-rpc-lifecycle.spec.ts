import { randomUUID } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import { Agent, createServer, IncomingMessage, request, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { Server, ServerCredentials, status, type ServiceDefinition, type handleUnaryCall } from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import type { EventBus } from '@nestjs/cqrs';
import { JwtService } from '@nestjs/jwt';
import { ClientGrpcProxy, type ClientGrpc } from '@nestjs/microservices';
import { of, Subject, throwError } from 'rxjs';
import { AuthGrpcGatewayAdapter } from '@/modules/users/infrastructure/adapters/auth-grpc-gateway.adapter';
import { LoginUserHandler } from '@/modules/users/application/handlers/user-login.handler';
import { UserLoginCommand } from '@/modules/users/application/commands/user-login.command';
import type { UserRepository } from '@/modules/users/domain/repositories';
import { withAuthCall } from '@/modules/users/presentation/controllers/auth-call';
import { authClientOptions } from '@libs/contracts/auth/grpc-credentials';
import {
  AUTH_RPC_METADATA_KEY,
  ChangePasswordFailureReason,
  LoginFailureReason,
  ResetPasswordFailureReason,
  RefreshTokensFailureReason,
  resolveAuthProtoPath,
} from '@libs/contracts/auth';
import { TokenIssuerService } from '../../apps/auth-service/src/modules/auth/infrastructure/services/token-issuer.service';
import { authTestConfiguration, authUser } from './auth-core.fixture';

const definition = loadSync(resolveAuthProtoPath())['auth.AuthService'] as ServiceDefinition;

async function bounded<T>(promise: Promise<T>, limit = 2500): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('RPC_EVENT_TIMEOUT')), limit);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function connection(
  handler: handleUnaryCall<unknown, unknown>,
  run: (gateway: AuthGrpcGatewayAdapter) => Promise<void>,
  config = authTestConfiguration(),
) {
  const server = new Server();
  server.addService(definition, Object.fromEntries(Object.keys(definition).map((method) => [method, handler])));
  try {
    const port = await new Promise<number>((resolve, reject) =>
      server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (e, p) => (e ? reject(e) : resolve(p))),
    );
    const options = authClientOptions({ url: '127.0.0.1:' + port }, 'test');
    expect(options.channelOptions).toMatchObject({
      'grpc.enable_retries': 0,
      'grpc.enable_http_proxy': 0,
      'grpc.service_config_disable_resolution': 1,
    });
    const client = new ClientGrpcProxy(options);
    try {
      const gateway = new AuthGrpcGatewayAdapter(client, config);
      gateway.onModuleInit();
      await run(gateway);
    } finally {
      client.close();
    }
  } finally {
    server.forceShutdown();
  }
}

function context(ms = 5000) {
  return { deadlineEpochMs: Date.now() + ms, signal: new AbortController().signal };
}

describe('one attempt within the auth caller budget', () => {
  it('cancels every stalled unary RPC on the actual Nest channel and removes abort listeners', async () => {
    let warmup = true;
    const dispatch: string[] = [];
    const cancelled: string[] = [];
    let release = () => {};
    await connection(
      (call, callback) => {
        if (warmup) {
          callback(null, { success: true });
          return;
        }
        const method = call.getPath().split('/').pop()!;
        dispatch.push(method);
        expect(call.metadata.get(AUTH_RPC_METADATA_KEY)).toHaveLength(1);
        expect(Number(call.getDeadline()) - Date.now()).toBeLessThanOrEqual(600);
        call.once('cancelled', () => {
          cancelled.push(method);
          release();
        });
      },
      async (gateway) => {
        await expect(gateway.logout({ refreshToken: 'warmup' }, context())).resolves.toMatchObject({ success: true });
        warmup = false;
        const methods = {
          Login: (ctx: ReturnType<typeof context>) =>
            gateway.login({ email: 'unit@example.test', password: 'unit' }, ctx),
          RefreshTokens: (ctx: ReturnType<typeof context>) => gateway.refreshTokens({ refreshToken: 'unit' }, ctx),
          Logout: (ctx: ReturnType<typeof context>) => gateway.logout({ refreshToken: 'unit' }, ctx),
          LogoutAll: (ctx: ReturnType<typeof context>) =>
            gateway.logoutAll({ userId: 'unit', accessToken: 'unit' }, ctx),
          ForgotPassword: (ctx: ReturnType<typeof context>) =>
            gateway.forgotPassword({ email: 'unit@example.test' }, ctx),
          ResetPassword: (ctx: ReturnType<typeof context>) =>
            gateway.resetPassword({ token: 'unit', newPassword: 'unit' }, ctx),
          ChangePassword: (ctx: ReturnType<typeof context>) =>
            gateway.changePassword(
              { userId: 'unit', accessToken: 'unit', currentPassword: 'old', newPassword: 'new' },
              ctx,
            ),
        };
        for (const [name, method] of Object.entries(methods)) {
          const signalled = new Promise<void>((resolve) => {
            release = resolve;
          });
          const start = performance.now();
          const ctx = context(500);
          const failure =
            name === 'RefreshTokens' ? 'user.auth.refreshOutcomeUnknown' : 'user.auth.dependencyUnavailable';
          await expect(bounded(method(ctx))).rejects.toMatchObject({ status: 503, message: failure });
          expect(performance.now() - start).toBeLessThan(1000);
          await bounded(signalled);
          expect(cancelled.at(-1)).toBe(name);
          expect(getEventListeners(ctx.signal, 'abort')).toHaveLength(0);
        }
        expect(dispatch).toEqual(Object.keys(methods));
        expect(cancelled).toEqual(dispatch);
      },
    );
  });
  it('propagates premature response close after a complete POST and preserves normal keep-alive', async () => {
    let entered = () => {};
    const accepted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let cancelled = () => {};
    const aborted = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    let hold = true;
    await connection(
      (call, done) => {
        if (!hold) {
          done(null, { success: true });
          return;
        }
        call.once('cancelled', cancelled);
        entered();
      },
      async (gateway) => {
        const outcomes: string[] = [];
        const sockets = new Set();
        const server = createServer((req, res) => {
          sockets.add(req.socket);
          req.resume();
          req.once('end', () => {
            void withAuthCall(res, 5000, (ctx) => gateway.logout({ refreshToken: 'post' }, ctx)).then(
              () => {
                outcomes.push('ok');
                res.end('ok');
              },
              () => {
                outcomes.push('cancelled');
                if (!res.destroyed) res.end('failure');
              },
            );
          });
        });
        const agent = new Agent({ keepAlive: true, maxSockets: 1 });
        try {
          server.listen(0, '127.0.0.1');
          await bounded(once(server, 'listening'));
          const address = server.address();
          if (!address || typeof address === 'string') throw new Error('RPC_NO_LOOPBACK_ADDRESS');
          const options = { host: '127.0.0.1', port: address.port, method: 'POST', agent };
          const client = request(options);
          client.on('error', () => {
            /* deliberate browser disconnect */
          });
          client.end('all request bytes');
          await bounded(accepted);
          client.destroy();
          await bounded(aborted);
          hold = false;
          for (let i = 0; i < 2; i++) {
            const result = new Promise<string>((resolve, reject) => {
              const next = request(options, (reply) => {
                let text = '';
                reply.setEncoding('utf8');
                reply.on('data', (s: string) => {
                  text += s;
                });
                reply.once('end', () => resolve(text));
                reply.once('error', reject);
              });
              next.once('error', reject);
              next.end('complete');
            });
            expect(await bounded(result)).toBe('ok');
          }
          expect(outcomes).toEqual(['cancelled', 'ok', 'ok']);
          expect(sockets.size).toBe(2);
        } finally {
          agent.destroy();
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      },
    );
  });

  function stub() {
    const service = {
      refreshTokens: jest.fn(),
      logout: jest.fn(),
      logoutAll: jest.fn(),
      forgotPassword: jest.fn(),
      resetPassword: jest.fn(),
      changePassword: jest.fn(),
    };
    const client = { getService: () => service } as unknown as ClientGrpc;
    const config = authTestConfiguration();
    const gateway = new AuthGrpcGatewayAdapter(client, config);
    gateway.onModuleInit();
    return { service, gateway, config };
  }

  it('settles once when a close races a response and detaches both listeners', async () => {
    for (const order of ['close-first', 'value-first', 'finished']) {
      const { service, gateway } = stub();
      const request = new IncomingMessage(new Socket());
      const response = new ServerResponse(request);
      const pending = new Subject<{ success: boolean }>();
      service.logout.mockReturnValueOnce(pending);
      let contextSignal!: AbortSignal;
      const result = withAuthCall(response, 5000, (ctx) => {
        contextSignal = ctx.signal;
        return gateway.logout({ refreshToken: 'unit' }, ctx);
      });
      expect(response.listenerCount('close')).toBe(1);
      if (order === 'close-first') response.emit('close');
      pending.next({ success: true });
      if (order === 'value-first') response.emit('close');
      if (order === 'finished') {
        await expect(result).resolves.toEqual({ success: true });
        response.end();
        response.emit('close');
      } else {
        await expect(result).rejects.toMatchObject({ status: 503 });
      }
      pending.next({ success: false });
      pending.complete();
      expect(service.logout).toHaveBeenCalledTimes(1);
      expect(contextSignal.aborted).toBe(order !== 'finished');
      expect(response.listenerCount('close')).toBe(0);
      expect(getEventListeners(contextSignal, 'abort')).toHaveLength(0);
      expect(pending.observed).toBe(false);
      request.socket.destroy();
    }
  });

  function tokens(config: ReturnType<typeof authTestConfiguration>) {
    const issuer = new TokenIssuerService(config, new JwtService());
    const user = authUser();
    const identity = {
      userId: user.id,
      roleId: user.roleId,
      roleType: user.roleType,
      sessionId: randomUUID(),
      language: user.language,
      tokenVersion: user.tokenVersion,
    };
    const now = new Date();
    const issue = (subject = identity) => {
      const { accessToken, refreshToken } = issuer.issueTokens(subject, issuer.sessionDeadline(now), now);
      return { accessToken, refreshToken };
    };
    return { issue, identity, user };
  }

  it('validates actual wire replies before publishing Login or reading the profile and preserves business 401', async () => {
    const config = authTestConfiguration();
    const { issue, identity, user } = tokens(config);
    const valid = { success: true, email: user.email, userId: user.id, ...issue() };
    let response: object = {};
    let dispatches = 0;
    await connection(
      (_call, send) => {
        ++dispatches;
        send(null, response);
      },
      async (gateway) => {
        const events = { publish: jest.fn() };
        const users = { findById: jest.fn(async () => user) };
        const handler = new LoginUserHandler(
          users as unknown as UserRepository,
          events as unknown as EventBus,
          gateway,
        );
        const login = () =>
          handler.execute(
            new UserLoginCommand({ email: user.email, password: 'unit' }, { requestIp: '', userAgent: '' }, context()),
          );
        const malformed = [
          { success: true },
          { ...valid, userId: randomUUID() },
          { ...valid, email: 'different@example.test' },
          { ...valid, accessToken: 'invalid' },
          { ...valid, refreshToken: valid.accessToken },
          { ...valid, ...issue({ ...identity, userId: randomUUID() }) },
          { ...valid, accessToken: issue({ ...identity, sessionId: randomUUID() }).accessToken },
          { ...valid, accessToken: issue({ ...identity, roleId: randomUUID() }).accessToken },
          { ...valid, refreshToken: issue({ ...identity, tokenVersion: 2 }).refreshToken },
          { ...valid, failureReason: LoginFailureReason.BLOCKED },
          { ...valid, requiresCaptcha: true },
          { success: false },
          { success: false, failureReason: 'UNKNOWN' },
          { success: false, failureReason: LoginFailureReason.INVALID_CREDENTIALS, accessToken: valid.accessToken },
          { success: false, failureReason: LoginFailureReason.CAPTCHA_REQUIRED },
          { success: false, failureReason: LoginFailureReason.ACCOUNT_LOCKED, lockedUntil: 'invalid' },
        ];
        for (response of malformed) {
          await expect(login()).rejects.toMatchObject({ status: 503, message: 'user.auth.dependencyUnavailable' });
        }
        expect(dispatches).toBe(malformed.length);
        expect(events.publish).not.toHaveBeenCalled();
        expect(users.findById).not.toHaveBeenCalled();
        response = { success: false, failureReason: LoginFailureReason.INVALID_CREDENTIALS, requiresCaptcha: true };
        await expect(login()).rejects.toMatchObject({ status: 401, response: { requiresCaptcha: true } });
        response = {
          success: false,
          failureReason: LoginFailureReason.ACCOUNT_LOCKED,
          lockedUntil: new Date().toISOString(),
        };
        await expect(login()).rejects.toMatchObject({ status: 403 });
        response = valid;
        const result = await login();
        expect(result.user.id === user.id).toBe(true);
        expect(users.findById).toHaveBeenCalledTimes(1);
        expect(events.publish).toHaveBeenCalledTimes(3);
      },
      config,
    );
  });

  it('validates logout and password replies, including anonymous ForgotPassword success', async () => {
    const { service, gateway } = stub();
    const id = randomUUID();
    const yes = { success: true };
    const no = { success: false };
    const unknown = { ...no, failureReason: 'UNKNOWN' };
    const cases = [
      {
        operation: service.logout,
        invoke: () => gateway.logout({ refreshToken: 'unit' }, context()),
        valid: [yes, no],
        invalid: [unknown, { success: 1 }],
      },
      {
        operation: service.logoutAll,
        invoke: () => gateway.logoutAll({ userId: id, accessToken: 'unit' }, context()),
        valid: [yes, no],
        invalid: [unknown, { success: null }],
      },
      {
        operation: service.forgotPassword,
        invoke: () => gateway.forgotPassword({ email: 'unit@example.test' }, context()),
        valid: [yes, { ...yes, userId: '' }, { ...yes, userId: id }],
        invalid: [no, { ...yes, userId: 'invalid' }, { ...yes, userId: null }],
      },
      {
        operation: service.resetPassword,
        invoke: () => gateway.resetPassword({ token: 'unit', newPassword: 'new' }, context()),
        valid: [
          { ...yes, userId: id },
          ...Object.values(ResetPasswordFailureReason).map((failureReason) => ({ ...no, failureReason })),
        ],
        invalid: [
          yes,
          no,
          unknown,
          { ...yes, userId: 'invalid' },
          { ...no, userId: id, failureReason: ResetPasswordFailureReason.WEAK_PASSWORD },
        ],
      },
      {
        operation: service.changePassword,
        invoke: () =>
          gateway.changePassword(
            { userId: id, accessToken: 'unit', currentPassword: 'old', newPassword: 'new' },
            context(),
          ),
        valid: [
          yes,
          ...Object.values(ChangePasswordFailureReason)
            .filter((reason) => reason !== ChangePasswordFailureReason.USER_NOT_FOUND)
            .map((failureReason) => ({ ...no, failureReason })),
        ],
        invalid: [
          no,
          unknown,
          { ...no, failureReason: ChangePasswordFailureReason.USER_NOT_FOUND },
          { ...yes, failureReason: ChangePasswordFailureReason.INVALID_SESSION },
        ],
      },
    ];
    for (const { operation, invoke, valid, invalid } of cases) {
      for (const reply of valid) {
        operation.mockReturnValueOnce(of(reply));
        await expect(invoke()).resolves.toMatchObject(reply);
      }
      for (const reply of invalid) {
        operation.mockReturnValueOnce(of(reply));
        await expect(invoke()).rejects.toMatchObject({ status: 503, message: 'user.auth.dependencyUnavailable' });
      }
      expect(operation).toHaveBeenCalledTimes(valid.length + invalid.length);
    }
  });

  it('accepts a signed successor only for the same subject, family and epoch', async () => {
    const { config, service, gateway } = stub();
    const { issue, identity } = tokens(config);
    const previous = issue();
    const rotate = () => gateway.refreshTokens({ refreshToken: previous.refreshToken }, context());
    const next = issue();
    const other = issue({ ...identity, sessionId: randomUUID() });
    for (const tokens of [
      previous,
      other,
      issue({ ...identity, tokenVersion: identity.tokenVersion + 1 }),
      issue({ ...identity, userId: randomUUID() }),
      { ...next, accessToken: other.accessToken },
    ]) {
      service.refreshTokens.mockReturnValueOnce(of({ success: true, ...tokens }));
      await expect(rotate()).rejects.toMatchObject({ status: 503, message: 'user.auth.refreshOutcomeUnknown' });
    }
    service.refreshTokens.mockReturnValueOnce(of({ success: true, ...next }));
    await expect(rotate()).resolves.toMatchObject({ success: true });
    expect(service.refreshTokens).toHaveBeenCalledTimes(6);
  });

  it('does not send an expired or previously aborted request', async () => {
    const { service, gateway } = stub();
    const controller = new AbortController();
    controller.abort();
    for (const ctx of [{ ...context(), signal: controller.signal }, context(-1), context(20_000), context(Infinity)]) {
      await expect(gateway.refreshTokens({ refreshToken: 'unit' }, ctx)).rejects.toMatchObject({
        status: 503,
        message: 'user.auth.dependencyUnavailable',
      });
      expect(getEventListeners(ctx.signal, 'abort')).toHaveLength(0);
    }
    expect(service.refreshTokens).not.toHaveBeenCalled();
  });

  it('distinguishes refusals from lost or malformed refresh results without leaking a transport cause', async () => {
    const { service, gateway } = stub();
    const rotate = () => gateway.refreshTokens({ refreshToken: 'unit' }, context());
    for (const code of [
      status.UNAUTHENTICATED,
      status.PERMISSION_DENIED,
      status.INVALID_ARGUMENT,
      status.INTERNAL,
      status.UNAVAILABLE,
    ]) {
      const invalid = code === status.INVALID_ARGUMENT;
      const details = invalid ? 'AUTH_RPC_INVALID_INPUT' : 'sensitive';
      service.refreshTokens.mockReturnValueOnce(throwError(() => ({ code, details })));
      const denied = code === status.UNAUTHENTICATED || code === status.PERMISSION_DENIED;
      await expect(rotate()).rejects.toMatchObject({
        status: invalid ? 400 : 503,
        message: invalid
          ? 'user.auth.invalidInput'
          : denied
            ? 'user.auth.dependencyUnavailable'
            : 'user.auth.refreshOutcomeUnknown',
      });
    }
    service.refreshTokens.mockReturnValueOnce(throwError(() => ({ code: status.INVALID_ARGUMENT })));
    await expect(rotate()).rejects.toMatchObject({ status: 503, message: 'user.auth.refreshOutcomeUnknown' });
    for (const value of [
      {},
      { success: true, refreshToken: 'invalid' },
      { success: false, failureReason: 'UNKNOWN' },
    ]) {
      service.refreshTokens.mockReturnValueOnce(of(value));
      await expect(rotate()).rejects.toMatchObject({ status: 503, message: 'user.auth.refreshOutcomeUnknown' });
    }
    service.refreshTokens.mockReturnValueOnce(
      of({ success: false, failureReason: RefreshTokensFailureReason.TOKEN_REVOKED }),
    );
    await expect(rotate()).resolves.toMatchObject({ success: false });
    expect(service.refreshTokens).toHaveBeenCalledTimes(10);
  });
});
