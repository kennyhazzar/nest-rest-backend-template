import { ConfigService } from '@nestjs/config';
import { containsEmailHeaderControls, isEmailAddress } from '../application/email-message.validation';

export interface SmtpEmailConfiguration {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly requireTLS: boolean;
  readonly from: string;
  readonly auth?: { readonly user: string; readonly pass: string };
  readonly connectionTimeoutMs: number;
  readonly greetingTimeoutMs: number;
  readonly socketTimeoutMs: number;
  readonly sendTimeoutMs: number;
}

export function readSmtpEmailConfiguration(config: ConfigService): SmtpEmailConfiguration {
  const invalid = (field: string): never => {
    throw new Error(`email.configuration.${field}`);
  };
  const provider = config.get<unknown>('mailer.provider') ?? 'smtp';
  if (provider !== 'smtp') invalid('provider');
  const host = config.get<unknown>('mailer.host');
  if (
    typeof host !== 'string' ||
    !host ||
    host.length > 253 ||
    /[\s/@]/.test(host) ||
    containsEmailHeaderControls(host)
  )
    invalid('host');
  const port = config.get<unknown>('mailer.port');
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) invalid('port');
  const boolean = (field: string, fallback: boolean): boolean => {
    const value = config.get<unknown>(`mailer.${field}`) ?? fallback;
    if (typeof value !== 'boolean') invalid(field);
    return value as boolean;
  };
  const secure = boolean('secure', port === 465);
  const requireTLS = boolean('requireTLS', config.get<unknown>('host.environment') === 'production' && !secure);
  const from = config.get<unknown>('mailer.from');
  if (!isEmailAddress({ address: from })) invalid('from');
  const user = config.get<unknown>('mailer.user');
  const pass = config.get<unknown>('mailer.pass');
  const absent = (value: unknown) => value === undefined || value === '';
  let auth: SmtpEmailConfiguration['auth'];
  if (!absent(user) || !absent(pass)) {
    if (typeof user !== 'string' || !user || typeof pass !== 'string' || !pass) invalid('auth');
    auth = { user: user as string, pass: pass as string };
  }
  const timeout = (field: string, fallback: number): number => {
    const value = config.get<unknown>(`mailer.${field}`) ?? fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 50 || value > 120_000) invalid(field);
    return value as number;
  };
  return {
    host: host as string,
    port: port as number,
    secure,
    requireTLS,
    from: from as string,
    auth,
    connectionTimeoutMs: timeout('connectionTimeoutMs', 5000),
    greetingTimeoutMs: timeout('greetingTimeoutMs', 5000),
    socketTimeoutMs: timeout('socketTimeoutMs', 5000),
    sendTimeoutMs: timeout('sendTimeoutMs', 10000),
  };
}
