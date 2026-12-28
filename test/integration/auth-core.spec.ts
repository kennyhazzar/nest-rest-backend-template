import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  Metadata,
  Server,
  ServerCredentials,
  status,
  type ServiceDefinition,
  type handleUnaryCall,
} from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import type { CommandBus } from '@nestjs/cqrs';
import { ClientGrpcProxy } from '@nestjs/microservices';
import { ServiceUnavailableException } from '@nestjs/common';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { authClientOptions } from '@libs/contracts/auth/grpc-credentials';
import { AuthGrpcGatewayAdapter } from '@/modules/users/infrastructure/adapters/auth-grpc-gateway.adapter';
import { Pool } from 'pg';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, eq, isNull } from 'drizzle-orm';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as schema from '../../apps/backend/src/common/drizzle/schema';
import * as authSchema from '@libs/database/users.schema';
import { authSession, passwordResetToken, refresh, user, userRole } from '@libs/database/users.schema';
import {
  captchaAsset,
  captchaChallenge,
  captchaConfig,
  captchaProof,
  captchaTemplate,
} from '@libs/database/captcha.schema';
import { digestAuthToken } from '@libs/auth/auth-token';
import { hashCaptchaSubject } from '@libs/auth/captcha-proof';
import { PasswordService } from '@libs/auth/password.service';
import { PasswordServiceAdapter } from '@libs/auth/password-service.adapter';
import {
  AUTH_RPC_METADATA_KEY,
  LoginFailureReason,
  resolveAuthProtoPath,
  type LoginRequest,
  type RefreshTokensRequest,
} from '@libs/contracts/auth';
import { credentialsFor } from '../../apps/auth-service/src/modules/auth/application/auth-policy';
import { PayloadVault } from '@libs/delivery/payload-vault';
import { mail as mailRow } from '@libs/database/delivery.schema';
import { AuthStateTransaction } from '../../apps/auth-service/src/modules/auth/application/ports/auth-state.repository';
import { AuthStateRepositoryDrizzle } from '../../apps/auth-service/src/modules/auth/infrastructure/repositories/drizzle/auth-state-repository.drizzle';
import { TokenIssuerService } from '../../apps/auth-service/src/modules/auth/infrastructure/services/token-issuer.service';
import { LoginHandler } from '../../apps/auth-service/src/modules/auth/application/handlers/login.handler';
import { RefreshTokensHandler } from '../../apps/auth-service/src/modules/auth/application/handlers/refresh-tokens.handler';
import { ResetPasswordHandler } from '../../apps/auth-service/src/modules/auth/application/handlers/reset-password.handler';
import { ChangePasswordHandler } from '../../apps/auth-service/src/modules/auth/application/handlers/change-password.handler';
import { LogoutHandler } from '../../apps/auth-service/src/modules/auth/application/handlers/logout.handler';
import { LoginCommand } from '../../apps/auth-service/src/modules/auth/application/commands/login.command';
import { RefreshTokensCommand } from '../../apps/auth-service/src/modules/auth/application/commands/refresh-tokens.command';
import { ResetPasswordCommand } from '../../apps/auth-service/src/modules/auth/application/commands/reset-password.command';
import { ChangePasswordCommand } from '../../apps/auth-service/src/modules/auth/application/commands/change-password.command';
import { LogoutCommand } from '../../apps/auth-service/src/modules/auth/application/commands/logout.command';
import {
  AuthGrpcController,
  authOperationFailureCode,
} from '../../apps/auth-service/src/modules/auth/presentation/auth.grpc.controller';
import { UserRepositoryDrizzle } from '../../apps/backend/src/modules/users/infrastructure/repositories/drizzle/user-repository.drizzle';
import { authTestConfiguration } from '../unit/auth-core.fixture';
import { assertTestDatabaseOwned } from '../setup/database';
import { inspectWindow } from '../setup/operational-snapshot';
import { parseTestDsn } from '../infrastructure/ownership.cjs';

type AuthDatabase = NodePgDatabase<typeof authSchema>;
type Outcome<T> = { ok: true; value: T } | { ok: false; code: string };
const outcome = <T>(operation: Promise<T>): Promise<Outcome<T>> =>
  operation.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, code: authOperationFailureCode(error) }),
  );
function value<T>(result: Outcome<T>): T {
  if (!result.ok) throw new Error(result.code);
  return result.value;
}
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function boundedBarrier(promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('AUTH_TEST_BARRIER_TIMEOUT')), 10000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForEntry<T>(entry: Promise<void>, pending: Promise<Outcome<T>>): Promise<void> {
  await boundedBarrier(
    Promise.race([
      entry,
      pending.then(() => {
        throw new Error('AUTH_TEST_OPERATION_SKIPPED_BARRIER');
      }),
    ]),
  );
}

class HeldUserRepository extends AuthStateRepositoryDrizzle {
  readonly entered = deferred();
  readonly continue = deferred();
  override async withUserTransaction<T>(
    id: string,
    operation: (transaction: AuthStateTransaction) => Promise<T>,
  ): Promise<T> {
    return super.withUserTransaction(id, async (transaction) => {
      this.entered.release();
      await boundedBarrier(this.continue.promise);
      return operation(transaction);
    });
  }
}

describe('M2 real PostgreSQL auth transitions and independent connections', () => {
  let leftPool: Pool;
  let rightPool: Pool;
  let monitor: Pool;
  let left: AuthDatabase;
  let right: AuthDatabase;
  let backend: NodePgDatabase<typeof schema>;
  let config: ConfigService;
  let passwords: PasswordServiceAdapter;
  let issuer: TokenIssuerService;
  let password: string;
  let initialHash: string;
  const rightApplication = 'm2-auth-right-' + randomUUID().slice(0, 8);
  const vault = new PayloadVault(
    new ConfigService({
      delivery: { payload: { activeKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } } },
    }),
  );

  beforeAll(async () => {
    await assertTestDatabaseOwned();
    const connection = { ...parseTestDsn(), connectionTimeoutMillis: 5000, query_timeout: 15000, max: 2 };
    leftPool = new Pool({ ...connection, application_name: 'm2-auth-left' });
    rightPool = new Pool({ ...connection, application_name: rightApplication });
    monitor = new Pool({ ...connection, application_name: 'm2-auth-monitor' });
    left = drizzle(leftPool, { schema: authSchema });
    right = drizzle(rightPool, { schema: authSchema });
    backend = drizzle(monitor, { schema });
    config = authTestConfiguration();
    passwords = new PasswordServiceAdapter(config);
    issuer = new TokenIssuerService(config, new JwtService());
    password = randomBytes(24).toString('base64url');
    initialHash = await passwords.hashPassword(password);
  });

  afterAll(async () => {
    await Promise.all([leftPool?.end(), rightPool?.end(), monitor?.end()]);
  });

  const repository = (db = left) => new AuthStateRepositoryDrizzle(db, vault);
  const login = (state = repository(), passwordPort: PasswordService = passwords) =>
    new LoginHandler(state, passwordPort, issuer, config);
  const rotate = (state = repository()) => new RefreshTokensHandler(state, issuer);

  async function seedUser(overrides: Partial<typeof user.$inferInsert> = {}) {
    const [role] = await left
      .insert(userRole)
      .values({ name: 'auth-core-' + randomUUID(), type: 'user' })
      .returning();
    const [row] = await left
      .insert(user)
      .values({
        email: randomUUID() + '@example.test',
        roleId: role.id,
        name: 'Auth',
        surname: 'Fixture',
        password: initialHash,
        verified: true,
        blocked: false,
        tokenVersion: 1,
        ...overrides,
      })
      .returning();
    return row;
  }

  async function seedSession(userId: string) {
    const state = repository();
    const current = await state.findUserById(userId);
    if (!current) throw new Error('AUTH_TEST_USER_MISSING');
    const sessionId = randomUUID();
    const now = new Date();
    const expiresAt = issuer.sessionDeadline(now);
    const tokens = issuer.issueTokens(credentialsFor(current, sessionId), expiresAt, now);
    await state.withUserTransaction(userId, async (transaction) => {
      await transaction.createSession({
        id: sessionId,
        userId,
        tokenVersion: current.tokenVersion,
        createdAt: now,
        expiresAt,
        revokedAt: null,
      });
      await transaction.createRefresh({
        userId,
        sessionId,
        tokenDigest: digestAuthToken(tokens.refreshToken),
        expiresAt: tokens.refreshExpiresAt,
        consumedAt: null,
        isRevoked: false,
        fingerprint: 'loopback',
        userAgent: 'owned-fixture',
      });
    });
    return { ...tokens, sessionId, expiresAt };
  }

  async function seedRecovery(userId: string, overrides: Partial<typeof passwordResetToken.$inferInsert> = {}) {
    const token = issuer.generateRecoveryToken();
    const [current] = await left.select({ tokenVersion: user.tokenVersion }).from(user).where(eq(user.id, userId));
    const [row] = await left
      .insert(passwordResetToken)
      .values({
        userId,
        tokenDigest: digestAuthToken(token),
        tokenVersion: current.tokenVersion,
        expiresAt: new Date(Date.now() + 60_000),
        ...overrides,
      })
      .returning();
    return { token, row };
  }

  async function seedProof(email: string, overrides: Partial<typeof captchaProof.$inferInsert> = {}) {
    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 60_000);
    const [template] = await left
      .insert(captchaTemplate)
      .values({
        code: randomUUID(),
        name: 'Owned auth fixture',
        generator: 'owned-fixture',
        status: 'active',
      })
      .returning();
    const [configuration] = await left
      .insert(captchaConfig)
      .values({ templateId: template.id, version: 1, status: 'active', state: 'active', pepperId: 'legacy' })
      .returning();
    const [asset] = await left
      .insert(captchaAsset)
      .values({
        templateId: template.id,
        configId: configuration.id,
        expiresAt,
        storageKey: 'owned/unused',
        identityVersion: 'legacy',
        state: 'used',
        answerHash: digestAuthToken(randomUUID()),
        answerNormalizedHash: digestAuthToken(randomUUID()),
        status: 'used',
        usedCount: 1,
      })
      .returning();
    const [challenge] = await left
      .insert(captchaChallenge)
      .values({
        assetId: asset.id,
        context: 'login',
        status: 'passed',
        attemptsCount: 1,
        expiresAt,
        completedAt: new Date(),
      })
      .returning();
    const [proof] = await left
      .insert(captchaProof)
      .values({
        challengeId: challenge.id,
        tokenDigest: digestAuthToken(token),
        context: 'login',
        subjectHash: hashCaptchaSubject(config.getOrThrow<string>('captcha.hashPepper'), email),
        expiresAt,
        ...overrides,
      })
      .returning();
    return { token, proof };
  }

  async function waitForRightLock(): Promise<void> {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const result = await monitor.query<{ blocked: boolean }>(
        "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock') AS blocked",
        [rightApplication],
      );
      if (result.rows[0].blocked) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('AUTH_TEST_EXPECTED_DATABASE_LOCK_NOT_OBSERVED');
  }

  /** First holds the real user lock; second is proven blocked in PostgreSQL before release. */
  async function race<A, B>(
    firstRun: (state: AuthStateRepositoryDrizzle) => Promise<A>,
    secondRun: (state: AuthStateRepositoryDrizzle) => Promise<B>,
  ): Promise<[A, B]> {
    const held = new HeldUserRepository(left, vault);
    const first = outcome(firstRun(held));
    let second: Promise<Outcome<B>> | undefined;
    let synchronizationFailed = false;
    try {
      await waitForEntry(held.entered.promise, first);
      second = outcome(secondRun(repository(right)));
      await waitForRightLock();
    } catch {
      synchronizationFailed = true;
    } finally {
      held.continue.release();
    }
    const results = await Promise.all([first, second]);
    if (synchronizationFailed || !results[1]) throw new Error('AUTH_TEST_SYNCHRONIZATION_FAILED');
    return [value(results[0]), value(results[1])];
  }

  async function withWriteFault(
    table: 'refresh' | 'password_reset_token',
    event: 'INSERT' | 'UPDATE OF "isUsed"',
    userId: string,
    run: () => Promise<void>,
  ) {
    const name = 'auth_core_fault_' + randomUUID().replaceAll('-', '');
    await monitor.query(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW."userId" = '${userId}'::uuid THEN
        RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='AUTH_TEST_PERSISTENCE_FAILURE';
      END IF; RETURN NEW; END $$`);
    try {
      await monitor.query(
        `CREATE TRIGGER "${name}" BEFORE ${event} ON "${table}" FOR EACH ROW EXECUTE FUNCTION "${name}"()`,
      );
      await run();
    } finally {
      await monitor.query(`DROP TRIGGER IF EXISTS "${name}" ON "${table}"`);
      await monitor.query(`DROP FUNCTION "${name}"()`);
    }
  }

  it('uses independent backend sessions for both connections', async () => {
    const [one, two] = await Promise.all([
      leftPool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
      rightPool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
    ]);
    expect(one.rows[0].pid === two.rows[0].pid).toBe(false);
  });

  it.each(['Login', 'RefreshTokens'] as const)(
    'T02 drains one admitted %s after the caller disconnects',
    async (method) => {
      const account = await seedUser();
      const original = method === 'RefreshTokens' ? await seedSession(account.id) : undefined;
      const pool = new Pool({ ...parseTestDsn(), connectionTimeoutMillis: 5000, query_timeout: 15000, max: 1 });
      const state = repository(drizzle(pool, { schema: authSchema }));
      const lifecycle = new RuntimeLifecycle();
      let closing = false;
      lifecycle.onClose(async () => {
        closing = true;
        await pool.end();
      });
      const entered = deferred(),
        resume = deferred(),
        cancelled = deferred();
      const hold = async () => {
        entered.release();
        await boundedBarrier(resume.promise);
      };
      const verifier = new PasswordServiceAdapter(config);
      verifier.verifyPassword = async (hash, input) => {
        const valid = await passwords.verifyPassword(hash, input);
        await hold(); // Between Argon2 and acquiring the user lock.
        return valid;
      };
      let dispatches = 0;
      const commands = {
        async execute(command: LoginCommand | RefreshTokensCommand) {
          dispatches++;
          if (command instanceof LoginCommand) return login(state, verifier).execute(command);
          const result = await rotate(state).execute(command);
          await hold(); // Transaction committed, response has not been sent.
          return result;
        },
      };
      const controller = new AuthGrpcController(commands as unknown as CommandBus, config, lifecycle);
      const server = new Server();
      let client: ClientGrpcProxy | undefined;
      const abort = new AbortController();
      try {
        const serve: handleUnaryCall<unknown, unknown> = (call, callback) => {
          call.once('cancelled', cancelled.release);
          const result =
            method === 'Login'
              ? controller.login(call.request as LoginRequest, call.metadata, call)
              : controller.refreshTokens(call.request as RefreshTokensRequest, call.metadata, call);
          void result.then(
            (reply) => callback(null, reply),
            () => callback({ code: status.INTERNAL }),
          );
        };
        server.addService(loadSync(resolveAuthProtoPath())['auth.AuthService'] as ServiceDefinition, {
          [method]: serve,
        });
        const port = await new Promise<number>((resolve, reject) =>
          server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, port) =>
            error ? reject(error) : resolve(port),
          ),
        );
        client = new ClientGrpcProxy(authClientOptions({ url: '127.0.0.1:' + port }, 'test'));
        const gateway = new AuthGrpcGatewayAdapter(client, config);
        gateway.onModuleInit();
        lifecycle.serve();
        const metadata = new Metadata();
        metadata.set(AUTH_RPC_METADATA_KEY, config.getOrThrow<string>('grpc.authService.sharedSecret'));
        const incoming = { getDeadline: () => Date.now() + 5000, getAuthContext: () => ({}), cancelled: false };
        const probe = (cancelled: boolean) =>
          controller.refreshTokens({ refreshToken: 'probe' }, metadata, { ...incoming, cancelled });
        await expect(probe(true)).rejects.toMatchObject({ error: { code: status.CANCELLED } });
        expect(dispatches).toBe(0);
        const context = { deadlineEpochMs: Date.now() + 15000, signal: abort.signal };
        const invocation = original
          ? gateway.refreshTokens({ refreshToken: original.refreshToken }, context)
          : gateway.login({ email: account.email, password: randomUUID() }, context);
        const pending = outcome(
          invocation.then(
            () => false,
            (error: unknown) =>
              error instanceof ServiceUnavailableException &&
              error.message === (original ? 'user.auth.refreshOutcomeUnknown' : 'user.auth.dependencyUnavailable'),
          ),
        );
        await waitForEntry(entered.promise, pending);
        const stop = lifecycle.stop();
        abort.abort();
        expect(value(await pending)).toBe(true);
        await boundedBarrier(cancelled.promise);
        await expect(probe(false)).rejects.toMatchObject({ error: { code: status.UNAVAILABLE } });
        const family = async () =>
          right
            .select({ consumed: refresh.consumedAt, revoked: refresh.isRevoked })
            .from(refresh)
            .where(eq(refresh.userId, account.id));
        const strikes = async () =>
          (await right.select({ count: user.failedLoginAttempts }).from(user).where(eq(user.id, account.id)))[0].count;
        if (original) expect((await family()).length).toBe(2);
        else expect(await strikes()).toBe(0);
        expect(lifecycle.activeCount).toBe(1);
        expect(closing).toBe(false);
        await pool.query('SELECT 1');
        resume.release();
        expect(await stop).toEqual({ failed: false, timedOut: false, activeCount: 0 });
        expect(closing).toBe(true);
        expect(dispatches).toBe(1);
        if (original) {
          const rows = await family();
          expect(rows).toHaveLength(2);
          expect(rows.filter((row) => row.consumed !== null)).toHaveLength(1);
          expect(rows.every((row) => !row.revoked)).toBe(true);
        } else expect(await strikes()).toBe(1);
      } finally {
        abort.abort();
        resume.release();
        await lifecycle.stop();
        client?.close();
        server.forceShutdown();
      }
    },
  );

  it('commits at most one refresh successor then revokes only the reused family', async () => {
    const account = await seedUser();
    const original = await seedSession(account.id);
    const unrelated = await seedSession(account.id);
    const command = new RefreshTokensCommand(original.refreshToken, 'loopback', 'owned-fixture');
    const results = await race(
      (state) => rotate(state).execute(command),
      (state) => rotate(state).execute(command),
    );
    expect(results.filter((result) => result.success)).toHaveLength(1);
    const rows = await left
      .select({ sessionId: refresh.sessionId, revoked: refresh.isRevoked, consumed: refresh.consumedAt })
      .from(refresh)
      .where(eq(refresh.sessionId, original.sessionId));
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.consumed !== null)).toHaveLength(1);
    expect(rows.every((row) => row.revoked)).toBe(true);
    const [family] = await left
      .select({ revokedAt: authSession.revokedAt })
      .from(authSession)
      .where(eq(authSession.id, original.sessionId));
    const [other] = await left
      .select({ revokedAt: authSession.revokedAt })
      .from(authSession)
      .where(eq(authSession.id, unrelated.sessionId));
    expect(family.revokedAt !== null).toBe(true);
    expect(other.revokedAt === null).toBe(true);
  });

  it('rolls back predecessor consumption if successor insert fails', async () => {
    const account = await seedUser();
    const original = await seedSession(account.id);
    await withWriteFault('refresh', 'INSERT', account.id, async () => {
      const result = await outcome(rotate().execute(new RefreshTokensCommand(original.refreshToken, '', '')));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('AUTH_PERSISTENCE_FAILURE');
    });
    const rows = await left
      .select({ consumedAt: refresh.consumedAt, revoked: refresh.isRevoked })
      .from(refresh)
      .where(eq(refresh.sessionId, original.sessionId));
    expect(rows).toHaveLength(1);
    expect(rows[0].consumedAt === null && !rows[0].revoked).toBe(true);
  });

  it('does not revoke a real family for a signed but unstored token', async () => {
    const account = await seedUser();
    const original = await seedSession(account.id);
    const current = await repository().findUserById(account.id);
    const forged = issuer.issueTokens(credentialsFor(current!, original.sessionId), original.expiresAt, new Date());
    expect((await rotate().execute(new RefreshTokensCommand(forged.refreshToken, '', ''))).success).toBe(false);
    expect((await rotate().execute(new RefreshTokensCommand(original.refreshToken, '', ''))).success).toBe(true);
  });

  it('rejects DB-expired refresh and preserves absolute expiry during a normal rotation', async () => {
    const account = await seedUser();
    const original = await seedSession(account.id);
    const result = await rotate().execute(new RefreshTokensCommand(original.refreshToken, '', ''));
    expect(result.success).toBe(true);
    const claims = issuer.validateRefreshToken(result.refreshToken)!;
    expect(claims.exp * 1000).toBe(original.expiresAt.getTime());
    await left
      .update(refresh)
      .set({ expiresAt: new Date(0) })
      .where(eq(refresh.tokenDigest, digestAuthToken(result.refreshToken)));
    expect((await rotate().execute(new RefreshTokensCommand(result.refreshToken, '', ''))).success).toBe(false);
  });

  it('serializes logout against refresh and leaves no usable family', async () => {
    const account = await seedUser();
    const original = await seedSession(account.id);
    const results = await race(
      (state) => rotate(state).execute(new RefreshTokensCommand(original.refreshToken, '', '')),
      (state) => new LogoutHandler(state, issuer).execute(new LogoutCommand(original.refreshToken)),
    );
    expect(results[0].success && results[1].success).toBe(true);
    const rows = await left
      .select({ revoked: refresh.isRevoked })
      .from(refresh)
      .where(eq(refresh.sessionId, original.sessionId));
    expect(rows.every((row) => row.revoked)).toBe(true);
    expect((await rotate().execute(new RefreshTokensCommand(results[0].refreshToken, '', ''))).success).toBe(false);
  });

  it('consumes recovery once across concurrent independent connections and advances the epoch', async () => {
    const account = await seedUser();
    await seedSession(account.id);
    const recovery = await seedRecovery(account.id);
    const nextPassword = randomBytes(24).toString('base64url');
    const command = new ResetPasswordCommand(recovery.token, nextPassword);
    const results = await race(
      (state) => new ResetPasswordHandler(state, passwords).execute(command),
      (state) => new ResetPasswordHandler(state, passwords).execute(command),
    );
    expect(results.filter((result) => result.success)).toHaveLength(1);
    const [current] = await left
      .select({ version: user.tokenVersion, password: user.password })
      .from(user)
      .where(eq(user.id, account.id));
    const [record] = await left
      .select({ used: passwordResetToken.isUsed })
      .from(passwordResetToken)
      .where(eq(passwordResetToken.id, recovery.row.id));
    const sessions = await left
      .select({ revoked: authSession.revokedAt })
      .from(authSession)
      .where(eq(authSession.userId, account.id));
    expect(current.version).toBe(2);
    expect(record.used).toBe(true);
    expect(await passwords.verifyPassword(current.password!, nextPassword)).toBe(true);
    expect(sessions.every((row) => row.revoked !== null)).toBe(true);
  });

  it('rolls back credential update, epoch and session revocation on reset consumption failure', async () => {
    const account = await seedUser();
    const session = await seedSession(account.id);
    const recovery = await seedRecovery(account.id);
    await withWriteFault('password_reset_token', 'UPDATE OF "isUsed"', account.id, async () => {
      const result = await outcome(
        new ResetPasswordHandler(repository(), passwords).execute(
          new ResetPasswordCommand(recovery.token, randomBytes(24).toString('base64url')),
        ),
      );
      expect(result.ok).toBe(false);
    });
    const [current] = await left
      .select({ version: user.tokenVersion, password: user.password })
      .from(user)
      .where(eq(user.id, account.id));
    const [record] = await left
      .select({ used: passwordResetToken.isUsed, revoked: passwordResetToken.revokedAt })
      .from(passwordResetToken)
      .where(eq(passwordResetToken.id, recovery.row.id));
    const [family] = await left
      .select({ revoked: authSession.revokedAt })
      .from(authSession)
      .where(eq(authSession.id, session.sessionId));
    expect(current.version).toBe(1);
    expect(current.password === initialHash).toBe(true);
    expect(!record.used && record.revoked === null && family.revoked === null).toBe(true);
  });

  it.each(['used', 'expired', 'revoked', 'epoch'])('rejects %s recovery without mutating credentials', async (kind) => {
    const account = await seedUser();
    const recovery = await seedRecovery(account.id, {
      ...(kind === 'used' ? { isUsed: true } : {}),
      ...(kind === 'expired' ? { expiresAt: new Date(0) } : {}),
      ...(kind === 'revoked' ? { revokedAt: new Date() } : {}),
      ...(kind === 'epoch' ? { tokenVersion: 2 } : {}),
    });
    expect(
      (
        await new ResetPasswordHandler(repository(), passwords).execute(
          new ResetPasswordCommand(recovery.token, randomBytes(24).toString('base64url')),
        )
      ).success,
    ).toBe(false);
    const [current] = await left.select({ version: user.tokenVersion }).from(user).where(eq(user.id, account.id));
    expect(current.version).toBe(1);
  });

  it('preserves both concurrent failed-login updates', async () => {
    const account = await seedUser();
    const command = new LoginCommand(account.email, randomBytes(24).toString('base64url'), '', '');
    const results = await race(
      (state) => login(state).execute(command),
      (state) => login(state).execute(command),
    );
    expect(results.every((result) => !result.success)).toBe(true);
    const [current] = await left
      .select({ attempts: user.failedLoginAttempts })
      .from(user)
      .where(eq(user.id, account.id));
    expect(current.attempts).toBe(2);
  });

  it('requires CAPTCHA at the persisted threshold and atomically rejects concurrent proof reuse', async () => {
    const account = await seedUser({ failedLoginAttempts: 3, failedLoginWindowStartedAt: new Date() });
    expect((await login().execute(new LoginCommand(account.email, password, '', ''))).failureReason).toBe(
      LoginFailureReason.CAPTCHA_REQUIRED,
    );
    const proof = await seedProof(account.email);
    const command = new LoginCommand(account.email, password, '', '', proof.token);
    const results = await race(
      (state) => login(state).execute(command),
      (state) => login(state).execute(command),
    );
    expect(results.filter((result) => result.success)).toHaveLength(1);
    expect(results.filter((result) => result.failureReason === LoginFailureReason.CAPTCHA_REQUIRED)).toHaveLength(1);
    const [record] = await left
      .select({ consumed: captchaProof.consumedAt })
      .from(captchaProof)
      .where(eq(captchaProof.id, proof.proof.id));
    expect(record.consumed !== null).toBe(true);
  });

  it('commits one concurrent lock transition and does not extend an existing lock', async () => {
    const account = await seedUser({ failedLoginAttempts: 4, failedLoginWindowStartedAt: new Date() });
    const firstProof = await seedProof(account.email);
    const secondProof = await seedProof(account.email);
    const notices = () => left.select({ id: mailRow.id }).from(mailRow).where(eq(mailRow.recipientUserId, account.id));
    const observedLocks = async () => (await inspectWindow(monitor)).report.counters.lockouts5m;
    const baselineLocks = await observedLocks();
    const lockedLogin = (state: AuthStateRepositoryDrizzle) => new LoginHandler(state, passwords, issuer, config);
    const wrongPassword = randomBytes(24).toString('base64url');
    await monitor.query(
      "CREATE FUNCTION m3_owned_lock_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture barrier'; END $$",
    );
    await monitor.query(
      'CREATE TRIGGER m3_owned_lock_barrier BEFORE INSERT ON delivery_outbox FOR EACH ROW EXECUTE FUNCTION m3_owned_lock_barrier()',
    );
    try {
      const denied = await lockedLogin(repository())
        .execute(new LoginCommand(account.email, wrongPassword, '', '', firstProof.token))
        .then(
          () => false,
          () => true,
        );
      expect(denied).toBe(true);
      const [unchanged] = await left
        .select({ count: user.failedLoginAttempts, until: user.lockedUntil })
        .from(user)
        .where(eq(user.id, account.id));
      expect(unchanged).toEqual({ count: 4, until: null });
      expect(await notices()).toHaveLength(0);
      expect(await observedLocks()).toBe(baselineLocks);
    } finally {
      await monitor.query('DROP TRIGGER m3_owned_lock_barrier ON delivery_outbox');
      await monitor.query('DROP FUNCTION m3_owned_lock_barrier()');
    }
    const results = await race(
      (state) => lockedLogin(state).execute(new LoginCommand(account.email, wrongPassword, '', '', firstProof.token)),
      (state) => lockedLogin(state).execute(new LoginCommand(account.email, wrongPassword, '', '', secondProof.token)),
    );
    expect(results.every((result) => !result.success)).toBe(true);
    expect(results.filter((result) => result.failureReason === LoginFailureReason.ACCOUNT_LOCKED)).toHaveLength(1);
    expect(await notices()).toHaveLength(1);
    expect(await observedLocks()).toBe(baselineLocks + 1);
    const [before] = await left
      .select({ count: user.failedLoginAttempts, until: user.lockedUntil })
      .from(user)
      .where(eq(user.id, account.id));
    const [unused] = await left
      .select({ consumed: captchaProof.consumedAt })
      .from(captchaProof)
      .where(eq(captchaProof.id, secondProof.proof.id));
    expect(before.count).toBe(5);
    expect(unused.consumed === null).toBe(true);
    const repeated = await lockedLogin(repository()).execute(
      new LoginCommand(account.email, wrongPassword, '', '', secondProof.token),
    );
    expect(repeated.failureReason).toBe(LoginFailureReason.ACCOUNT_LOCKED);
    expect(await observedLocks()).toBe(baselineLocks + 1);
    const [after] = await left.select({ until: user.lockedUntil }).from(user).where(eq(user.id, account.id));
    expect(after.until?.getTime()).toBe(before.until?.getTime());
    expect(await notices()).toHaveLength(1);
  });

  it('commits proof consumption on wrong password, but rolls it back on unexpected session insert failure', async () => {
    const account = await seedUser({ failedLoginAttempts: 3, failedLoginWindowStartedAt: new Date() });
    const invalidProof = await seedProof(account.email);
    expect(
      (await login().execute(new LoginCommand(account.email, randomUUID(), '', '', invalidProof.token))).success,
    ).toBe(false);
    const [used] = await left
      .select({ consumed: captchaProof.consumedAt })
      .from(captchaProof)
      .where(eq(captchaProof.id, invalidProof.proof.id));
    const [attempts] = await left.select({ count: user.failedLoginAttempts }).from(user).where(eq(user.id, account.id));
    expect(used.consumed !== null).toBe(true);
    expect(attempts.count).toBe(4);
    const rollbackProof = await seedProof(account.email);
    await withWriteFault('refresh', 'INSERT', account.id, async () => {
      const result = await outcome(
        login().execute(new LoginCommand(account.email, password, '', '', rollbackProof.token)),
      );
      expect(result.ok).toBe(false);
    });
    const [unused] = await left
      .select({ consumed: captchaProof.consumedAt })
      .from(captchaProof)
      .where(eq(captchaProof.id, rollbackProof.proof.id));
    const sessions = await left
      .select({ id: authSession.id })
      .from(authSession)
      .where(eq(authSession.userId, account.id));
    expect(unused.consumed === null).toBe(true);
    expect(sessions).toHaveLength(0);
  });

  it.each(['wrong-account', 'wrong-purpose', 'expired', 'used'])(
    'rejects %s proof without counting a password failure',
    async (kind) => {
      const account = await seedUser({ failedLoginAttempts: 3, failedLoginWindowStartedAt: new Date() });
      const proof = await seedProof(kind === 'wrong-account' ? account.email.toUpperCase() : account.email, {
        ...(kind === 'wrong-purpose' ? { context: 'password_reset' as const } : {}),
        ...(kind === 'expired' ? { expiresAt: new Date(0) } : {}),
        ...(kind === 'used' ? { consumedAt: new Date() } : {}),
      });
      expect(
        (await login().execute(new LoginCommand(account.email, password, '', '', proof.token))).failureReason,
      ).toBe(LoginFailureReason.CAPTCHA_REQUIRED);
      const [current] = await left
        .select({ attempts: user.failedLoginAttempts })
        .from(user)
        .where(eq(user.id, account.id));
      expect(current.attempts).toBe(3);
    },
  );

  it('cannot issue login from a credential snapshot taken before completed reset', async () => {
    const account = await seedUser();
    const recovery = await seedRecovery(account.id);
    const entered = deferred();
    const release = deferred();
    const gated: PasswordService = {
      hashPassword: (input) => passwords.hashPassword(input),
      detectHashType: (hash) => passwords.detectHashType(hash),
      needsRehash: (hash) => passwords.needsRehash(hash),
      verifyPassword: async (hash, input) => {
        const valid = await passwords.verifyPassword(hash, input);
        entered.release();
        await boundedBarrier(release.promise);
        return valid;
      },
    };
    const pending = outcome(login(repository(), gated).execute(new LoginCommand(account.email, password, '', '')));
    try {
      await waitForEntry(entered.promise, pending);
      expect(
        (
          await new ResetPasswordHandler(repository(right), passwords).execute(
            new ResetPasswordCommand(recovery.token, randomBytes(24).toString('base64url')),
          )
        ).success,
      ).toBe(true);
    } finally {
      release.release();
      await pending;
    }
    expect(value(await pending).success).toBe(false);
    expect(
      await left.select({ id: authSession.id }).from(authSession).where(eq(authSession.userId, account.id)),
    ).toHaveLength(0);
  });

  it('does not overwrite a completed password change with late legacy rehash', async () => {
    const legacy = createHmac('sha256', config.getOrThrow<string>('jwt.access.token'))
      .update(password.normalize())
      .digest('hex');
    const account = await seedUser({ password: legacy });
    const session = await seedSession(account.id);
    const entered = deferred();
    const release = deferred();
    const gated: PasswordService = {
      hashPassword: async (input) => {
        const hash = await passwords.hashPassword(input);
        entered.release();
        await boundedBarrier(release.promise);
        return hash;
      },
      verifyPassword: (hash, input) => passwords.verifyPassword(hash, input),
      detectHashType: (hash) => passwords.detectHashType(hash),
      needsRehash: (hash) => passwords.needsRehash(hash),
    };
    const pending = outcome(login(repository(), gated).execute(new LoginCommand(account.email, password, '', '')));
    const nextPassword = randomBytes(24).toString('base64url');
    try {
      await waitForEntry(entered.promise, pending);
      expect(
        (
          await new ChangePasswordHandler(repository(right), passwords, issuer).execute(
            new ChangePasswordCommand(account.id, password, nextPassword, session.accessToken),
          )
        ).success,
      ).toBe(true);
    } finally {
      release.release();
      await pending;
    }
    expect(value(await pending).success).toBe(false);
    const [current] = await left
      .select({ password: user.password, version: user.tokenVersion })
      .from(user)
      .where(eq(user.id, account.id));
    expect(await passwords.verifyPassword(current.password!, nextPassword)).toBe(true);
    expect(current.version).toBe(2);
  });

  it('uses current role/account state and revokes refresh/recovery atomically on admin email patch', async () => {
    const account = await seedUser();
    const original = await seedSession(account.id);
    const recovery = await seedRecovery(account.id);
    const backendRight = drizzle(rightPool, { schema });
    const [rotated] = await race(
      (state) => rotate(state).execute(new RefreshTokensCommand(original.refreshToken, '', '')),
      () => new UserRepositoryDrizzle(backendRight).update(account.id, { email: randomUUID() + '@example.test' }),
    );
    expect(rotated.success).toBe(true);
    const users = new UserRepositoryDrizzle(backend);
    expect((await users.findActiveSessionUser(account.id, original.sessionId)) === null).toBe(true);
    expect((await rotate().execute(new RefreshTokensCommand(rotated.refreshToken, '', ''))).success).toBe(false);
    expect(
      (
        await new ResetPasswordHandler(repository(), passwords).execute(
          new ResetPasswordCommand(recovery.token, randomBytes(24).toString('base64url')),
        )
      ).success,
    ).toBe(false);
    const [current] = await left.select({ version: user.tokenVersion }).from(user).where(eq(user.id, account.id));
    expect(current.version).toBe(2);
  });

  it('denies a deleted role and enforces live-session/digest/FK constraints', async () => {
    const account = await seedUser();
    const original = await seedSession(account.id);
    await left.update(userRole).set({ deletedAt: new Date() }).where(eq(userRole.id, account.roleId));
    expect((await login().execute(new LoginCommand(account.email, password, '', ''))).success).toBe(false);
    expect((await rotate().execute(new RefreshTokensCommand(original.refreshToken, '', ''))).success).toBe(false);
    const wrongOwner = await seedUser();
    const invalid = await outcome(
      left
        .insert(refresh)
        .values({
          userId: wrongOwner.id,
          sessionId: original.sessionId,
          tokenDigest: digestAuthToken(randomUUID()),
          expiresAt: original.expiresAt,
          fingerprint: '',
          userAgent: '',
        })
        .then(() => undefined),
    );
    expect(invalid.ok).toBe(false);
    const duplicateLive = await outcome(
      left
        .insert(refresh)
        .values({
          userId: account.id,
          sessionId: original.sessionId,
          tokenDigest: digestAuthToken(randomUUID()),
          expiresAt: original.expiresAt,
          fingerprint: '',
          userAgent: '',
        })
        .then(() => undefined),
    );
    expect(duplicateLive.ok).toBe(false);
    const live = await left
      .select({ id: refresh.id })
      .from(refresh)
      .where(and(eq(refresh.sessionId, original.sessionId), isNull(refresh.consumedAt)));
    expect(live).toHaveLength(1);
  });
});
