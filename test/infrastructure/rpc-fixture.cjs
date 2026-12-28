const { issueAuthority } = require('./tls-fixture.cjs');
const { join, basename } = require('node:path');
const { readFileSync, chmodSync } = require('node:fs');
const grpc = require('@grpc/grpc-js');

/** @param {string} directory */
function rpcFixture(directory) {
  const serverCA = issueAuthority(directory, 'server-ca');
  const clientCA = issueAuthority(directory, 'client-ca');
  const server = serverCA.issue('auth', ['auth-service', 'localhost'], 'serverAuth');
  const client = clientCA.issue('caller', ['backend.local.test'], 'clientAuth');
  /** @param {{keyFile:string,certFile:string}} pair @param {string} ca */
  function bundle(pair, ca) {
    // The parent directory is private. Non-root containers may have a different UID on Linux.
    chmodSync(pair.keyFile, 0o444);
    const files = [pair.certFile, pair.keyFile, ca];
    const [certFile, keyFile, caFile] = files.map((f) => '/run/secrets/template/' + basename(f));
    return {
      tls: { certFile, keyFile, caFile },
      args: files.flatMap((f, i) => [
        '--mount',
        'type=bind,source=' + f + ',target=/run/secrets/template/' + basename(files[i]) + ',readonly',
      ]),
    };
  }
  return { server: bundle(server, clientCA.caFile), client: bundle(client, serverCA.caFile) };
}
/** @param {string} directory @param {number} port */
function rpcClient(directory, port) {
  const load = (/** @type {string} */ name) => readFileSync(join(directory, name));
  return new grpc.Client(
    'localhost:' + port,
    grpc.credentials.createSsl(load('server-ca.crt'), load('caller.key'), load('caller.crt')),
    { 'grpc.enable_retries': 0, 'grpc.enable_http_proxy': 0, 'grpc.service_config_disable_resolution': 1 },
  );
}

/** @param {string} directory @param {number} port @param {string} secret */
function authCalls(directory, port, secret) {
  const definition = require('@grpc/proto-loader').loadSync(join(__dirname, '../../libs/contracts/auth/auth.proto'), {
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const service = definition['auth.AuthService'];
  if (!service || !('Login' in service)) throw new Error('RPC_CONTRACT_MISSING');
  const client = rpcClient(directory, port);
  const metadata = new grpc.Metadata();
  metadata.set('x-auth-service-key', secret);
  /** @typedef {{success:boolean,accessToken:string,refreshToken:string,userId:string}} Response */
  /** @param {'Login'|'Logout'|'LogoutAll'|'RefreshTokens'|'ForgotPassword'|'ResetPassword'|'ChangePassword'} name
   * @param {Record<string,string>} request @returns {Promise<Response>} */
  function call(name, request) {
    const method = /** @type {import('@grpc/grpc-js').MethodDefinition<Record<string,string>,Response>} */ (
      service[name]
    );
    return new Promise((resolve, reject) => {
      client.makeUnaryRequest(
        method.path,
        method.requestSerialize,
        method.responseDeserialize,
        request,
        metadata,
        { deadline: new Date(Date.now() + 5000) },
        (error, value) => {
          if (error || !value?.success)
            reject(
              Object.assign(new Error('RPC_FIXTURE_' + name), {
                code: 'RPC_' + name.toUpperCase() + '_' + (error?.code ?? 'DENIED'),
              }),
            );
          else resolve(value);
        },
      );
    });
  }
  async function ready() {
    await new Promise((resolve, reject) =>
      client.waitForReady(Date.now() + 30000, (error) =>
        error ? reject(new Error('RPC_MTLS_READINESS_FAILED')) : resolve(undefined),
      ),
    );
  }
  return { call, ready, close: () => client.close() };
}
module.exports = { rpcFixture, rpcClient, authCalls };
