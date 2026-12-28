// @ts-check
// Loaded only by the two runner-owned Node children. Do not copy this fixture into an application image.
const { join } = require('node:path');
const { Server } = require('node:http');
const { once } = require('node:events');
// Node inherits --require in Pino's transport worker. Only the forked main thread owns IPC.
if (require('node:worker_threads').isMainThread) install();

function install() {
  require('reflect-metadata');

  if (!process.send || process.env.NODE_ENV !== 'test' || !process.env.TEST_PROOF_FILE)
    throw new Error('RPC_FIXTURE_SCOPE');
  const notify = process.send.bind(process);
  const dist = join(__dirname, '../../dist/apps');

  /** @param {string} point */
  async function hold(point) {
    const receive = once(process, 'message', { signal: AbortSignal.timeout(15000) });
    notify(point);
    const [command] = await receive;
    if (command !== 'release:' + point) throw new Error('RPC_FIXTURE_SEQUENCE');
    notify('released:' + point);
  }

  if (process.argv[1] === join(dist, 'backend/apps/backend/src/main.js')) {
    // Capture the kernel-assigned port from the trusted process, without probing or reserving host ports.
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once('listening', () => {
        const bound = this.address();
        if (bound && typeof bound === 'object' && bound.address === '127.0.0.1') notify(bound.port);
      });
      return Reflect.apply(listen, this, args);
    };
    const gateway = require(
      join(dist, 'backend/apps/backend/src/modules/users/infrastructure/adapters/auth-grpc-gateway.adapter.js'),
    ).AuthGrpcGatewayAdapter.prototype;
    const login = gateway.login;
    /** @param {unknown} data @param {{signal:AbortSignal}} context */
    gateway.login = function (data, context) {
      context.signal.addEventListener('abort', () => notify('backend-aborted'), { once: true });
      return login.call(this, data, context);
    };
  } else if (process.argv[1] === join(dist, 'auth-service/apps/auth-service/src/main.js')) {
    const root = join(dist, 'auth-service/apps/auth-service/src/modules/auth');
    const passwords = require(join(dist, 'auth-service/libs/auth/password-service.adapter.js')).PasswordServiceAdapter
      .prototype;
    const login = require(join(root, 'application/handlers/login.handler.js')).LoginHandler.prototype;
    const refresh = require(join(root, 'application/handlers/refresh-tokens.handler.js')).RefreshTokensHandler
      .prototype;
    const logout = require(join(root, 'application/handlers/logout.handler.js')).LogoutHandler.prototype;
    const store = require(join(root, 'infrastructure/repositories/drizzle/auth-state-repository.drizzle.js'))
      .AuthStateRepositoryDrizzle.prototype;
    const transact = store.withUserTransaction;
    const verify = passwords.verifyPassword;
    const authenticate = login.execute;
    const rotate = refresh.execute;
    const revoke = logout.execute;
    let wrong = 0;
    let rotations = 0;
    let faultInjected = false;

    /** @param {unknown[]} args */
    passwords.verifyPassword = async function (...args) {
      const valid = await verify.apply(this, args);
      if (!valid && ++wrong === 1) await hold('password-checked');
      return valid;
    };
    /** @param {unknown} input */
    login.execute = async function (input) {
      const result = await authenticate.call(this, input);
      if (wrong === 1 && result.failureReason === 'INVALID_CREDENTIALS') notify('strike-committed');
      return result;
    };
    // On the second threshold failure raise an unexpected error *inside* the actual transaction,
    // after writing the proof, strike and required notice. The external connection must see none.
    /** @param {string} id @param {(tx:unknown)=>Promise<unknown>} work */
    store.withUserTransaction = function (id, work) {
      if (wrong !== 2 || faultInjected) return transact.call(this, id, work);
      return transact.call(this, id, async (/** @type {unknown} */ tx) => {
        const result = await work(tx);
        if (
          result &&
          typeof result === 'object' &&
          'response' in result &&
          result.response &&
          typeof result.response === 'object' &&
          'failureReason' in result.response &&
          result.response.failureReason === 'INVALID_CREDENTIALS'
        ) {
          faultInjected = true;
          notify('fault-before-commit');
          throw new Error('RPC_FIXTURE_ROLLBACK');
        }
        return result;
      });
    };
    /** @param {unknown} input */
    refresh.execute = async function (input) {
      notify('rotation');
      const attempt = ++rotations;
      const result = await rotate.call(this, input);
      if (attempt === 1 && result.success) await hold('rotation-committed');
      return result;
    };
    /** @param {unknown} input */
    logout.execute = async function (input) {
      notify('logout');
      const result = await revoke.call(this, input);
      if (result.success) await hold('logout-committed');
      return result;
    };
  } else throw new Error('RPC_FIXTURE_ENTRYPOINT');
}
