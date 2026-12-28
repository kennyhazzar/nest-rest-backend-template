import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { connect } from 'node:tls';
import {
  Client,
  credentials,
  Metadata,
  Server,
  status,
  type ChannelCredentials,
  type handleUnaryCall,
  type ServiceDefinition,
  type ServiceError,
} from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { ConfigService } from '@nestjs/config';
import type { CommandBus } from '@nestjs/cqrs';
import {
  AUTH_RPC_METADATA_KEY,
  resolveAuthProtoPath,
  type LoginRequest,
  type LoginResponse,
} from '@libs/contracts/auth';
import {
  authClientOptions,
  authDeadlineMs,
  authServerOptions,
  prepareAuthClient,
} from '@libs/contracts/auth/grpc-credentials';
import { AuthGrpcController } from '../../apps/auth-service/src/modules/auth/presentation/auth.grpc.controller';
import { createAuthTestConfiguration } from '../fixtures/auth.configuration';
import { issueAuthority } from '../infrastructure/tls-fixture.cjs';

const definition = loadSync(resolveAuthProtoPath())['auth.AuthService'] as ServiceDefinition;
const login = definition.Login;
const clientDnsName = 'backend.local.test';

type Identity = { caFile: string; certFile: string; keyFile: string };

describe('auth RPC role trust', () => {
  it('only accepts explicit production TLS and bounded timings', () => {
    for (const value of [0, 249, 15_001, Infinity, NaN, '5000', false, 1.5, null])
      expect(() => authDeadlineMs(value)).toThrow('AUTH_RPC_CONFIG_INVALID');
    expect(authDeadlineMs(undefined)).toBe(5000);
    for (const value of [250, 5000, 15_000]) expect(authDeadlineMs(value)).toBe(value);
    const settings = (environment: string, authService: object) => ({ host: { environment }, grpc: { authService } });
    const plain = { bindHost: '127.0.0.1', port: 50051, url: 'auth-service:50051', deadlineMs: 5000 };
    expect(authServerOptions(settings('development', {})).url).toBe('127.0.0.1:50051');
    expect(authServerOptions(settings('test', { port: 0, bindHost: '::1' })).url).toBe('[::1]:0');
    expect(() => authServerOptions(settings('production', plain))).toThrow();
    expect(() => prepareAuthClient(settings('production', plain))).toThrow();
    expect(() => prepareAuthClient(settings('production', { ...plain, deadlineMs: undefined }))).toThrow();
    expect(() => authClientOptions(plain, 'production')).toThrow();
    expect(() => authClientOptions(plain, 'unknown')).toThrow();
    expect(() => authClientOptions({ ...plain, tls: {} }, 'test')).toThrow();
    expect(() => authServerOptions(settings('test', { bindHost: 'example.test' }))).toThrow();
    for (const url of [
      'dns:///auth:443',
      'auth:65536',
      'auth:0',
      'auth:123/extra',
      'https://auth:443',
      'auth:0080',
      'auth',
    ]) {
      expect(() => prepareAuthClient(settings('test', { url }))).toThrow();
    }
  });

  it('checks both chains and exact identities, including new channels across a two-sided CA rotation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'rpc-identity-'));
    const snapshot = createAuthTestConfiguration();
    const config = new ConfigService(snapshot);
    const validMetadata = () => {
      const metadata = new Metadata();
      metadata.set(AUTH_RPC_METADATA_KEY, config.getOrThrow<string>('grpc.authService.sharedSecret'));
      return metadata;
    };
    const commands = { execute: jest.fn(async () => ({ success: true })) };

    function combine(name: string, ...authorities: string[]) {
      const file = join(directory, name + '.pem');
      writeFileSync(file, Buffer.concat(authorities.map((f) => readFileSync(f))), { flag: 'wx', mode: 0o600 });
      return file;
    }

    async function serve(identity: Identity, run: (port: number) => Promise<void>) {
      const tls = { ...identity, clientDnsName };
      Object.assign(config.getOrThrow<object>('grpc.authService'), { tls, port: 0 });
      const controller = new AuthGrpcController(commands as unknown as CommandBus, config);
      const options = authServerOptions(snapshot);
      const server = new Server();
      const handler: handleUnaryCall<LoginRequest, LoginResponse> = (call, callback) => {
        void controller.login(call.request, call.metadata, call).then(
          (data) => callback(null, data),
          (err: { error: { code: status; message: string } }) => callback(err.error),
        );
      };
      server.addService(definition, { Login: handler });
      try {
        const port = await new Promise<number>((resolve, reject) =>
          server.bindAsync(options.url, options.credentials, (e, p) => (e ? reject(e) : resolve(p))),
        );
        await run(port);
      } finally {
        server.forceShutdown();
      }
    }

    async function send(
      port: number,
      tls: Identity | ChannelCredentials,
      metadata = validMetadata(),
      deadlineMs = 3000,
    ) {
      const url = 'localhost:' + port;
      const service = { url, tls, deadlineMs: 5000 };
      if ('caFile' in tls) prepareAuthClient({ host: { environment: 'test' }, grpc: { authService: service } });
      const creds = 'caFile' in tls ? authClientOptions(service, 'test').credentials : tls;
      const client = new Client(url, creds, {
        'grpc.enable_retries': 0,
        'grpc.enable_http_proxy': 0,
        'grpc.service_config_disable_resolution': 1,
      });
      try {
        return await new Promise<status>((resolve) => {
          client.makeUnaryRequest(
            login.path,
            login.requestSerialize,
            login.responseDeserialize,
            { email: 'transport@example.test', password: 'only-a-test' },
            metadata,
            deadlineMs ? { deadline: new Date(Date.now() + deadlineMs) } : {},
            (e: ServiceError | null, result?: unknown) =>
              resolve(
                e?.code ??
                  (result && typeof result === 'object' && 'success' in result && result.success
                    ? status.OK
                    : status.UNKNOWN),
              ),
          );
        });
      } finally {
        client.close();
      }
    }

    try {
      const auth = issueAuthority(directory, 'auth-old'),
        backend = issueAuthority(directory, 'backend-old');
      const authNext = issueAuthority(directory, 'auth-new'),
        backendNext = issueAuthority(directory, 'backend-new');
      const server = { caFile: backend.caFile, ...auth.issue('server', ['localhost'], 'serverAuth') };
      const client = { caFile: auth.caFile, ...backend.issue('client', [clientDnsName], 'clientAuth') };
      const nextServer = { caFile: backendNext.caFile, ...authNext.issue('next-server', ['localhost'], 'serverAuth') };
      const nextClient = {
        caFile: authNext.caFile,
        ...backendNext.issue('next-client', [clientDnsName], 'clientAuth'),
      };
      const clientTrust = combine('server-trust', auth.caFile, authNext.caFile);
      const serverTrust = combine('client-trust', backend.caFile, backendNext.caFile);

      const mixed = combine('mixed', backendNext.caFile, auth.caFile, backend.caFile);
      const fullClientChain = combine('client-chain', client.certFile, backend.caFile);
      for (const tls of [
        { ...client, caFile: backend.caFile },
        { ...client, caFile: mixed },
        { ...client, certFile: fullClientChain, caFile: mixed },
      ]) {
        expect(() =>
          prepareAuthClient({
            host: { environment: 'test' },
            grpc: { authService: { url: 'localhost:50051', tls } },
          }),
        ).toThrow('AUTH_RPC_CONFIG_INVALID');
      }
      for (const caFile of [auth.caFile, mixed]) {
        expect(() =>
          authServerOptions({
            host: { environment: 'test' },
            grpc: { authService: { tls: { ...server, caFile, clientDnsName } } },
          }),
        ).toThrow('AUTH_RPC_CONFIG_INVALID');
      }
      expect(commands.execute).not.toHaveBeenCalled();

      await serve(server, async (port) => {
        const cold = performance.now();
        expect(await send(port, client)).toBe(status.OK);
        const elapsed = Math.ceil(performance.now() - cold);
        expect(elapsed).toBeLessThan(3500);
        console.info('Auth RPC cold loopback TLS and Login (ms)', elapsed);
        const probe = connect({
          host: '127.0.0.1',
          port,
          servername: 'localhost',
          ca: readFileSync(client.caFile),
          cert: readFileSync(client.certFile),
          key: readFileSync(client.keyFile),
          ALPNProtocols: ['h2'],
        });
        try {
          await once(probe, 'secureConnect', { signal: AbortSignal.timeout(3000) });
          expect(probe.authorized).toBe(true);
          expect(probe.alpnProtocol).toBe('h2');
          expect(['TLSv1.2', 'TLSv1.3']).toContain(probe.getProtocol());
        } finally {
          probe.destroy();
        }
        const duplicate = validMetadata();
        duplicate.add(AUTH_RPC_METADATA_KEY, 'second');
        const incorrect = new Metadata();
        incorrect.set(AUTH_RPC_METADATA_KEY, 'wrong');
        for (const headers of [new Metadata(), duplicate, incorrect]) {
          expect(await send(port, client, headers)).toBe(status.UNAUTHENTICATED);
        }
        expect(await send(port, client, validMetadata(), 0)).toBe(status.DEADLINE_EXCEEDED);
        expect(await send(port, client, validMetadata(), 25_000)).toBe(status.DEADLINE_EXCEEDED);
        for (const id of [
          backend.issue('wrong', ['different.local.test'], 'clientAuth'),
          backend.issue('wildcard', ['*.local.test'], 'clientAuth'),
          backend.issue('cn', [], 'clientAuth'),
        ]) {
          expect(await send(port, { ...client, ...id })).toBe(status.UNAUTHENTICATED);
        }
        for (const credential of [
          credentials.createInsecure(),
          credentials.createSsl(readFileSync(auth.caFile)),
          { ...nextClient, caFile: auth.caFile },
          { ...client, caFile: authNext.caFile },
        ])
          expect(await send(port, credential)).toBe(status.UNAVAILABLE);
        expect(commands.execute).toHaveBeenCalledTimes(1);
      });

      for (const identity of [
        auth.issue('other', ['other.test'], 'serverAuth'),
        auth.issue('localhost', [], 'serverAuth'),
        auth.issue('star', ['*.local.test'], 'serverAuth'),
      ]) {
        await serve({ ...server, ...identity }, async (port) => {
          expect(await send(port, client)).toBe(status.UNAVAILABLE);
        });
      }
      for (const identity of [server, nextServer]) {
        await serve({ ...identity, caFile: serverTrust }, async (port) => {
          for (const leaf of [client, nextClient])
            expect(await send(port, { ...leaf, caFile: clientTrust })).toBe(status.OK);
        });
      }
      await serve(nextServer, async (port) => {
        expect(await send(port, { ...client, caFile: authNext.caFile })).toBe(status.UNAVAILABLE);
        expect(await send(port, { ...nextClient, caFile: auth.caFile })).toBe(status.UNAVAILABLE);
        expect(await send(port, nextClient)).toBe(status.OK);
      });
      expect(commands.execute).toHaveBeenCalledTimes(6);
    } finally {
      for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
      rmdirSync(directory);
    }
  });
});
