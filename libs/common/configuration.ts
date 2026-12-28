import { ConfigService } from '@nestjs/config';
import { readProfile } from './runtime-profile.cjs';
import { PayloadVault } from '../delivery/payload-vault';
import { resolveCaptchaDeployment } from './captcha-deployment';
import { validateAuthConfiguration } from '../auth/auth-configuration';

type ConfigObject = Record<string, unknown>;

/** CLI and preflight need the same isolation as ConfigModule.forRoot({skipProcessEnv:true}). */
export function isolatedConfig(snapshot: ConfigObject): ConfigService {
  const config = new ConfigService(snapshot);
  // ConfigService exposes this setter to ConfigModule only.
  if (!Reflect.set(config, 'skipProcessEnv', true)) throw new Error('CONFIG_ENV_CONFLICT');
  return config;
}

export function loadConfiguration(role: 'backend' | 'auth-service'): ConfigObject {
  const configuration = readProfile(role);
  validateAuthConfiguration(configuration);
  resolveCaptchaDeployment(configuration.captcha);
  const delivery = configuration.delivery;
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery))
    throw new Error('delivery.invalidConfiguration');
  const enabled = (delivery as ConfigObject).workersEnabled;
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('delivery.invalidWorkersEnabled');

  new PayloadVault(isolatedConfig(configuration));
  return configuration;
}
