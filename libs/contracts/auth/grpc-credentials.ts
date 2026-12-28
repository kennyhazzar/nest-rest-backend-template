import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { DEFAULT_MIN_VERSION } from 'node:tls';
import { credentials, ServerCredentials, type ChannelCredentials, type Server } from '@grpc/grpc-js';
import type { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import { caBundle, dnsHost, exactIdentity, keyPair } from '../../common/tls-material.cjs';
import { AUTH_PACKAGE_NAME, resolveAuthProtoPath } from './constants';

export const MAX_AUTH_RPC_MS = 15_000;

type Settings = Record<string, unknown>;

// Keep private-key material outside the configuration object shared by Nest providers.
const clients = new WeakMap<Settings, { url: string; credentials: ChannelCredentials; production: boolean }>();

function invalid(): never {
  throw new Error('AUTH_RPC_CONFIG_INVALID');
}

function fields(value: unknown): Settings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Settings;
}

function production(profile: unknown): boolean {
  if (profile !== 'development' && profile !== 'test' && profile !== 'production') invalid();
  // grpc-js delegates the protocol floor to Node. Reject a downgraded process default.
  if (profile === 'production' && DEFAULT_MIN_VERSION !== 'TLSv1.2' && DEFAULT_MIN_VERSION !== 'TLSv1.3') invalid();
  return profile === 'production';
}

// caBundle and keyPair have already validated the full PEM contents and chain order.
function certificates(bytes: Buffer): X509Certificate[] {
  const blocks = bytes
    .toString('utf8')
    .match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g);
  if (!blocks) invalid();
  return blocks.map((block) => new X509Certificate(block));
}

function material(input: unknown) {
  const { caFile, certFile, keyFile } = fields(input);
  if (typeof caFile !== 'string' || typeof certFile !== 'string' || typeof keyFile !== 'string') invalid();
  const ca = caBundle(caFile);
  const pair = keyPair(certFile, keyFile);
  // Check every configured peer anchor, including overlapping bundles during rotation.
  const authorities = certificates(ca);
  for (const own of certificates(pair.cert)) {
    if (
      authorities.some(
        (peer) =>
          own.raw.equals(peer.raw) ||
          own.publicKey.equals(peer.publicKey) ||
          (own.checkIssued(peer) && own.verify(peer.publicKey)),
      )
    )
      invalid();
  }
  return { ca, ...pair };
}

export function authDeadlineMs(value: unknown): number {
  if (value === undefined) return 5000;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 250 || value > MAX_AUTH_RPC_MS) invalid();
  return value;
}

function dial(service: Settings, profile: unknown) {
  const required = production(profile);
  if (required && service.deadlineMs === undefined) invalid();
  authDeadlineMs(service.deadlineMs);
  const url = service.url;
  if (typeof url !== 'string') invalid();
  const address = /^([a-z0-9.-]+):([1-9]\d{0,4})$/.exec(url);
  if (!address || Number(address[2]) > 65535) invalid();
  if (service.tls === undefined && !required) return { url, credentials: credentials.createInsecure() };
  const host = dnsHost(address[1]);
  const { ca, cert, key } = material(service.tls);
  return {
    url,
    credentials: credentials.createSsl(ca, key, cert, {
      rejectUnauthorized: true,
      checkServerIdentity: (name, peer) =>
        name === host ? exactIdentity(host, peer) : new Error('AUTH_RPC_IDENTITY_INVALID'),
    }),
  };
}

/** Run before any preflight connections. Nest retains the nested snapshot object. */
export function prepareAuthClient(snapshot: Settings): void {
  const service = fields(fields(snapshot.grpc).authService);
  const profile = fields(snapshot.host).environment;
  clients.set(service, { ...dial(service, profile), production: production(profile) });
}

export function authClientOptions(input: unknown, profile: unknown) {
  const service = fields(input);
  const prepared = clients.get(service);
  // Only test/development harnesses may construct the module outside production bootstrap.
  if (production(profile) && (!prepared?.production || service.tls === undefined)) invalid();
  const { url, credentials } = prepared ?? dial(service, profile);
  return {
    package: AUTH_PACKAGE_NAME,
    protoPath: resolveAuthProtoPath(),
    url,
    credentials,
    channelOptions: {
      'grpc.enable_retries': 0,
      'grpc.service_config_disable_resolution': 1,
      'grpc.enable_http_proxy': 0,
    },
  };
}

export function authServerOptions(snapshot: Settings, lifecycle?: RuntimeLifecycle) {
  const profile = fields(snapshot.host).environment;
  const service = fields(fields(snapshot.grpc).authService);
  const required = production(profile);
  const bindHost = service.bindHost ?? (required ? undefined : '127.0.0.1');
  const port = service.port ?? (required ? undefined : 50051);
  if (
    typeof bindHost !== 'string' ||
    !isIP(bindHost) ||
    bindHost.includes('%') ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < (profile === 'test' ? 0 : 1) ||
    port > 65535
  )
    invalid();
  const options = {
    gracefulShutdown: true,
    onLoadPackageDefinition(_definition: unknown, server: Server) {
      lifecycle?.onForce(() => server.forceShutdown());
    },
    package: AUTH_PACKAGE_NAME,
    protoPath: resolveAuthProtoPath(),
    url: (isIP(bindHost) === 6 ? '[' + bindHost + ']' : bindHost) + ':' + port,
  };
  if (service.tls === undefined && !required) return { ...options, credentials: ServerCredentials.createInsecure() };
  dnsHost(fields(service.tls).clientDnsName);
  const { ca, cert, key } = material(service.tls);
  return { ...options, credentials: ServerCredentials.createSsl(ca, [{ private_key: key, cert_chain: cert }], true) };
}
