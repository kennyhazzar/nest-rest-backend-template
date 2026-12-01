import { mkdtempSync, writeFileSync, rmSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { loadConfiguration } from '../../libs/common/configuration';

describe('YAML configuration compatibility', () => {
  let directory = '';
  const keys = ['CONFIG_FILE', 'CONFIG_COMPAT_PORT', 'CONFIG_COMPAT_HOST'];
  let previous: Map<string, string | undefined>;

  beforeEach(() => {
    previous = new Map(keys.map((key) => [key, process.env[key]]));
    directory = mkdtempSync(join(tmpdir(), 'backend-config-compat-'));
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
    return loadConfiguration();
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
});
