import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readProfile } from '../../libs/common/runtime-profile.cjs';
import { isolatedConfig } from '@libs/common/configuration';
import { bootstrapCredentials } from '@/modules/migration/user-seed.service';
import { dnsHost, keyPair, caBundle, tlsOptions } from '../../libs/common/tls-material.cjs';
import { issueAuthority } from '../infrastructure/tls-fixture.cjs';

const original = process.env;
let directory: string;
let file: string;
const profile = 'role: migrate\nhost: { environment: production }\n';
const database =
  'database:\n  username: individual\n  password: $' +
  '{POSTGRES_PASSWORD:?required}\n  host: pg.example.test\n  port: $' +
  '{POSTGRES_PORT:-5432}\n  db: owned\n  ssl: true\n';

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'm51-profile-'));
  file = join(directory, 'role.yaml');
  process.env = {
    APP_PROFILE: 'production',
    NODE_ENV: 'production',
    CONFIG_FILE: file,
    POSTGRES_PASSWORD: randomBytes(32).toString('hex'),
  };
  writeFileSync(file, profile + database);
});
afterEach(() => {
  process.env = original;
  rmSync(directory, { recursive: true, force: true });
});

it.each(['APP_PROFILE', 'NODE_ENV', 'CONFIG_FILE'])('rejects a missing %s before configuration', (name) => {
  delete process.env[name];
  expect(() => readProfile('migrate')).toThrow('CONFIG_PROFILE_MISMATCH');
});
it('does not infer deployment mode from YAML, dotenv or the image default', () => {
  process.env.APP_PROFILE = 'development';
  expect(() => readProfile('migrate')).toThrow('CONFIG_PROFILE_MISMATCH');
  process.env.NODE_ENV = 'development';
  expect(() => readProfile('migrate')).toThrow('CONFIG_PROFILE_MISMATCH');
});
it('expands exactly one leaf, retains leading zeros and prevents environment fallback', () => {
  const text = '001: # literal\nanother: true\n$' + '{OTHER}';
  process.env.POSTGRES_PASSWORD = text;
  process.env.POSTGRES_PORT = '6543';
  const config = isolatedConfig(readProfile('migrate'));
  expect(config.get('database.password')).toBe(text);
  expect(config.get('database.port')).toBe(6543);
  expect(config.get('POSTGRES_PASSWORD')).toBeUndefined();
  expect(config.get('another')).toBeUndefined();
  expect(() => readProfile('bootstrap')).toThrow('CONFIG_ROLE_INVALID');
});
it.each([
  'GRPC_TRACE',
  'GRPC_NODE_TRACE',
  'DEBUG',
  'NODE_DEBUG',
  'GRPC_VERBOSITY',
  'GRPC_NODE_VERBOSITY',
  'PGSSLMODE',
  'PGOPTIONS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_EXTRA_CA_CERTS',
  'M3_OPERATOR_DSN',
  'REDIS_PASSWORD',
  'ADMIN_PASSWORD',
  'JWT_ACCESS_TOKEN',
  'DELIVERY_PAYLOAD_KEYS',
])('refuses ambient %s in the migration job', (name) => {
  process.env[name] = '0';
  expect(() => readProfile('migrate')).toThrow('CONFIG_ENV_CONFLICT');
});
it.each([
  'admin: {}',
  'role: migrate',
  '__proto__: {}',
  '  uri: unsupported',
  '  ssl: false',
  '  constructor: invalid',
  '  options: {}',
  'alias: &a [*a]',
])('rejects duplicate, unknown or ambiguous configuration %s', (suffix) => {
  writeFileSync(file, profile + database + suffix);
  expect(() => readProfile('migrate')).toThrow('CONFIG_FORMAT_INVALID');
});
it.each(['5.432e3', '5432.0000000000001', '5432.0', '!!float 5432'])(
  'rejects a non-integer port literal %s',
  (port) => {
    writeFileSync(file, profile + database.replace('$' + '{POSTGRES_PORT:-5432}', port));
    expect(() => readProfile('migrate')).toThrow('CONFIG_FORMAT_INVALID');
  },
);
it('does not echo an environment value, malformed source or path', () => {
  process.env.POSTGRES_PORT = 'bad value';
  expect(() => readProfile('migrate')).toThrow(/^CONFIG_FORMAT_INVALID$/);
  writeFileSync(file, 'broken: [' + randomBytes(8).toString('hex'));
  expect(() => readProfile('migrate')).toThrow(/^CONFIG_FORMAT_INVALID$/);
});
it.each([
  ['migrate', 'migrate'],
  ['bootstrap', 'bootstrap'],
  ['operator', 'operator'],
  ['auth-service', 'auth'],
  ['backend', ''],
] as const)('loads the narrow %s example with only referenced settings', (role, name) => {
  delete process.env.POSTGRES_PASSWORD;
  const source = readFileSync('config.production.' + (name ? name + '.' : '') + 'yaml.example', 'utf8');
  for (const [, key] of source.replace(/^#.*$/gm, '').matchAll(/\$\{([A-Z0-9_]+):\?/g))
    process.env[key] = randomBytes(32).toString('hex');
  if (role === 'backend' || role === 'auth-service')
    process.env.DELIVERY_PAYLOAD_KEYS = JSON.stringify({ v1: randomBytes(32).toString('base64') });
  writeFileSync(file, source);
  const config = readProfile(role, role === 'operator' ? 'check' : undefined);
  expect(config.role).toBe(role);
  if (role === 'backend' || role === 'auth-service') {
    writeFileSync(file, source.replace('algorithm: SHA512', 'algorithm: SHA256'));
    expect(readProfile(role).role).toBe(role);
    writeFileSync(file, source.replace('algorithm: SHA512', 'algorithm: SHA51'));
    expect(() => readProfile(role)).toThrow(/^CONFIG_FORMAT_INVALID$/);
    writeFileSync(file, source);
  }
  if (role === 'backend') {
    writeFileSync(file, source.replace('level: info', 'level: impossible'));
    expect(() => readProfile(role)).toThrow('CONFIG_FORMAT_INVALID');
    writeFileSync(file, source.replace('level: info', ''));
    expect(() => readProfile(role)).toThrow('CONFIG_FORMAT_INVALID');
  }
  if (role !== 'backend')
    for (const field of ['redis', 's3', 'mailer', 'admin', 'security', 'throttle'])
      expect(Object.hasOwn(config, field)).toBe(false);
  if (role === 'auth-service') {
    process.env.DELIVERY_PAYLOAD_KEYS = '{"v1":"a","v1":"b"}';
    expect(() => readProfile(role)).toThrow('CONFIG_FORMAT_INVALID');
  }
});
it('cannot install an initial administrator outside the login contract', () => {
  const credentials = (email: string, password: string) =>
    bootstrapCredentials(isolatedConfig({ admin: { email, password } }));
  const password = randomBytes(60).toString('hex') + '!9Aa'.repeat(2);
  expect(() => credentials('admin@example.test', password)).not.toThrow();
  expect(() => credentials('admin@example.test', password + '1')).toThrow('admin.passwordWeak');
  expect(() => credentials('admin', password)).toThrow('admin.emailInvalid');
  expect(() => credentials('a'.repeat(63) + '@' + 'b'.repeat(50) + '.test', password)).toThrow('admin.emailInvalid');
});
it.each([
  '127.0.0.1',
  '127.1',
  '0x7f000001',
  '::1',
  '/socket',
  'https://db',
  'a b',
  'a.',
  '*.test',
  '-x',
  'x.test:443',
])('does not accept %s as a DNS name', (host) => {
  expect(() => dnsHost(host)).toThrow('TLS_DNS_INVALID');
});
it('pins the service chain and refuses mixed PEM, missing, oversized or non-CA material and mismatched keys', () => {
  process.env = { ...original, APP_PROFILE: 'test', NODE_ENV: 'test' };
  const ca = issueAuthority(directory, 'trust');
  const a = ca.issue('server', ['db.test'], 'serverAuth');
  const b = ca.issue('another', ['db.test'], 'serverAuth');
  expect(keyPair(a.certFile, a.keyFile).key.length).toBeGreaterThan(0);
  expect(() => keyPair(a.certFile, b.keyFile)).toThrow('TLS_MATERIAL_INVALID');
  expect(() => caBundle(a.certFile)).toThrow('TLS_MATERIAL_INVALID');
  expect(() => caBundle(join(directory, 'absent'))).toThrow('TLS_MATERIAL_INVALID');
  expect(tlsOptions('db.test', ca.caFile)).toMatchObject({
    rejectUnauthorized: true,
    servername: 'db.test',
    minVersion: 'TLSv1.2',
  });
  expect(tlsOptions('db.test').ca).toBeUndefined();
  for (const content of ['', readFileSync(ca.caFile, 'utf8') + 'garbage', 'a'.repeat(262145)]) {
    writeFileSync(file, content);
    expect(() => caBundle(file)).toThrow('TLS_MATERIAL_INVALID');
  }
});
