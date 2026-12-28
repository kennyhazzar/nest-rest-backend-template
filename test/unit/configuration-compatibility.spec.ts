import { mkdtempSync, writeFileSync, rmSync, lstatSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseLocal } from '../../libs/common/runtime-profile.cjs';
import { loadConfiguration } from '../../libs/common/configuration';
import { createAuthTestConfiguration } from '../fixtures/auth.configuration';
import { resolveAuthConfiguration } from '@libs/auth/auth-configuration';

describe('YAML configuration compatibility', () => {
  let directory = '';
  const keys = ['APP_PROFILE', 'NODE_ENV', 'CONFIG_FILE', 'CONFIG_COMPAT_PORT', 'CONFIG_COMPAT_HOST'];
  let previous: Map<string, string | undefined>;

  beforeEach(() => {
    previous = new Map(keys.map((key) => [key, process.env[key]]));
    directory = mkdtempSync(join(tmpdir(), 'backend-config-compat-'));
    process.env.APP_PROFILE = 'test';
    process.env.NODE_ENV = 'test';
    process.env.CONFIG_FILE = join(directory, 'configuration.yaml');
    delete process.env.CONFIG_COMPAT_PORT;
    delete process.env.CONFIG_COMPAT_HOST;
  });

  afterEach(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (directory) {
      expect(dirname(directory)).toBe(resolve(tmpdir()));
      expect(basename(directory)).toMatch(/^backend-config-compat-/);
      expect(lstatSync(directory).isSymbolicLink()).toBe(false);
      rmSync(directory, { recursive: true });
      directory = '';
    }
  });

  function load(source: string) {
    writeFileSync(join(directory, 'configuration.yaml'), source);
    return parseLocal(source, process.env);
  }

  it('preserves nested YAML values and typed environment substitution', () => {
    process.env.CONFIG_COMPAT_PORT = '4312';
    expect(load('host:\n  port: ${CONFIG_COMPAT_PORT}\nfeatures:\n  enabled: true\nlanguages: [en, ru]\n')).toEqual({
      host: { port: 4312 },
      features: { enabled: true },
      languages: ['en', 'ru'],
    });
  });

  it('uses the documented fallback for missing and empty environment values', () => {
    const source = 'host: "${CONFIG_COMPAT_HOST:-127.0.0.1}"\n';
    expect(load(source)).toEqual({ host: '127.0.0.1' });
    process.env.CONFIG_COMPAT_HOST = '';
    expect(load(source)).toEqual({ host: '127.0.0.1' });
  });

  it('fails closed when a required configuration variable is absent', () => {
    expect(() => load('host: ${CONFIG_COMPAT_HOST:?Fixture host is required}\n')).toThrow('Fixture host is required');
  });

  it('accepts runner-generated JSON without changing scalar types', () => {
    const value = { host: { environment: 'test', port: 0 }, redis: { password: '00123' }, enabled: false };
    expect(load(JSON.stringify(value))).toEqual(value);
  });

  it('rejects executable JavaScript YAML tags', () => {
    expect(() => load('value: !!js/function "function () { return 1; }"\n')).toThrow(/tag/);
  });

  it('application startup validates authentication configuration after parsing', () => {
    writeFileSync(join(directory, 'configuration.yaml'), JSON.stringify(createAuthTestConfiguration()));
    expect(() => loadConfiguration('backend')).not.toThrow();
    writeFileSync(join(directory, 'configuration.yaml'), '{"host":{"environment":"test"}}');
    expect(() => loadConfiguration('backend')).toThrow('AUTH_CONFIG_');
  });

  it.each([
    ['captcha', { pepperId: '' }, 'captcha.invalidConfiguration'],
    ['captcha', { storageNamespace: '../other' }, 'captcha.invalidConfiguration'],
    ['captcha', { issuanceEnabled: 'false' }, 'captcha.invalidConfiguration'],
    ['captcha', { generationEnabled: 1 }, 'captcha.invalidConfiguration'],
    ['captcha', { challengeTtlSeconds: 3601 }, 'AUTH_CONFIG_POSITIVE_INTEGER_SECONDS:captcha.challengeTtlSeconds'],
    ['delivery', { workersEnabled: 'false' }, 'delivery.invalidWorkersEnabled'],
  ] as const)('rejects invalid %s deployment controls before startup', (section, changes, error) => {
    const config = createAuthTestConfiguration();
    config[section] = { ...(config[section] as Record<string, unknown>), ...changes };
    writeFileSync(join(directory, 'configuration.yaml'), JSON.stringify(config));
    expect(() => loadConfiguration('backend')).toThrow(error);
  });

  it.each([
    'config.yaml.example',
    'config.test.yaml.example',
    'config.production.yaml.example',
    'docker/config.docker.yaml',
  ])('published %s resolves with synthetic environment and valid M2 auth policy', (filename) => {
    const source = readFileSync(resolve(process.cwd(), filename), 'utf8');
    const substitutions = [...source.matchAll(/\$\{([A-Z0-9_]+)(:-|:\?)([^}]*)\}/g)];
    const environment = new Map(substitutions.map((match) => [match[1], process.env[match[1]]]));
    try {
      // Shadow every referenced environment variable. Existing credentials never enter the fixture.
      for (const [name] of environment) delete process.env[name];
      for (const match of substitutions) if (match[2] === ':?') process.env[match[1]] = randomBytes(32).toString('hex');
      process.env.DELIVERY_PAYLOAD_KEYS = JSON.stringify({ v1: randomBytes(32).toString('base64') });
      process.env.CAPTCHA_STORAGE_NAMESPACE = 'fixture';
      writeFileSync(join(directory, 'configuration.yaml'), source);
      process.env.APP_PROFILE = process.env.NODE_ENV = filename.includes('production')
        ? 'production'
        : filename.includes('test')
          ? 'test'
          : 'development';
      const loaded = loadConfiguration('backend');
      const policy = resolveAuthConfiguration((key) =>
        key
          .split('.')
          .reduce<unknown>(
            (current, part) =>
              current && typeof current === 'object' ? (current as Record<string, unknown>)[part] : undefined,
            loaded,
          ),
      );
      expect(policy.csrf.enabled).toBe(true);
      expect(policy.cookies.accessToken.maxAgeSeconds).toBe(900);
      if (filename === 'config.production.yaml.example')
        expect(
          Object.values(policy.cookies).every(
            (cookie) => cookie.secure && cookie.name.startsWith('__Host-') && cookie.path === '/',
          ),
        ).toBe(true);
    } finally {
      for (const [name, value] of environment)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  });
});
