import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as yaml from 'js-yaml';
import { resolveCaptchaDeployment } from './captcha-deployment';
import { validateAuthConfiguration } from '../auth/auth-configuration';

type ConfigObject = Record<string, unknown>;

const DEFAULT_CONFIG_FILENAME = process.env.NODE_ENV === 'test' ? 'config.test.yaml' : 'config.yaml';

/**
 * Shared by every app (apps/backend, apps/auth-service, ...): same YAML file, same
 * `${VAR:-default}` / `${VAR:?err}` env-substitution syntax, same `CONFIG_FILE` env override.
 * Each app just passes this into its own `ConfigModule.forRoot({ load: [loadConfiguration] })`.
 */
export function loadConfiguration(): ConfigObject {
  const configuration = readConfiguration();
  validateAuthConfiguration(configuration);
  resolveCaptchaDeployment(configuration.captcha);
  const delivery = configuration.delivery;
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery))
    throw new Error('delivery.invalidConfiguration');
  const enabled = (delivery as ConfigObject).workersEnabled;
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('delivery.invalidWorkersEnabled');
  return configuration;
}

/** YAML/env parsing is kept independently testable; application startup uses loadConfiguration. */
export function readConfiguration(): ConfigObject {
  const configFile = process.env.CONFIG_FILE || DEFAULT_CONFIG_FILENAME;
  const resolvedPath = resolve(process.cwd(), configFile);

  if (!existsSync(resolvedPath)) {
    throw new Error(`Configuration file not found: ${resolvedPath}`);
  }

  const raw = readFileSync(resolvedPath, 'utf8');
  const substituted = substituteEnv(raw);
  return (yaml.load(substituted) || {}) as ConfigObject;
}

function substituteEnv(input: string): string {
  return input.replace(
    /\$\{([A-Z0-9_]+)(?:(:-|:\?)([^}]*))?\}/gi,
    (_match, name: string, operator?: string, value?: string) => {
      const envValue = process.env[name];

      if (envValue !== undefined && envValue !== '') {
        return envValue;
      }

      if (operator === ':-') {
        return value ?? '';
      }

      if (operator === ':?') {
        throw new Error(value || `Required environment variable ${name} is not set`);
      }

      return '';
    },
  );
}
