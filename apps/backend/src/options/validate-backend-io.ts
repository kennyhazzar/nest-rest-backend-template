import type { ConfigService } from '@nestjs/config';
import { quotaNamespace } from '@/common/throttle/auth-quota';
import { readSmtpEmailConfiguration } from '@/modules/mail/infrastructure/smtp-email.configuration';
import { redisConnection } from './redis-connection';
import { readS3Configuration } from './s3.module.options';

/** Validate production configuration before the database preflight, Nest or SDK providers start. */
export function validateBackendIO(config: ConfigService): void {
  if (config.getOrThrow('host.environment') !== 'production') return;
  if (config.get('swagger.enabled', false) !== false) throw new Error('swagger.productionForbidden');
  if (config.get('cors.enabled', true)) {
    if (config.get('auth.mode') !== 'RESPONSE_ONLY' && !config.get('cors.credentials', true))
      throw new Error('cors.credentialsRequired');
    const headers = config.get<string[]>('cors.allowedHeaders');
    const allowed = [
      'content-type',
      'authorization',
      'accept',
      'x-requested-with',
      'x-csrf-token',
      'x-auth-transport',
      'x-request-id',
    ];
    if (headers) {
      const names = headers.map((h) => h.toLowerCase());
      if (
        names.some((h) => !allowed.includes(h)) ||
        ['content-type', 'x-csrf-token', 'x-auth-transport', 'x-request-id'].some((h) => !names.includes(h))
      )
        throw new Error('cors.invalidHeaders');
    }
    const methods = config.get<string[]>('cors.methods');
    if (
      methods &&
      (!methods.length ||
        methods.some((m) => !['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'].includes(m)))
    )
      throw new Error('cors.invalidMethods');
  }

  quotaNamespace(config.get('throttle.namespace'));
  const worker = redisConnection(config, 'worker');
  const publisher = redisConnection(config, 'publisher');
  const captcha = redisConnection(config, 'captcha');
  const quota = redisConnection(config, 'quota');
  if (worker.host !== publisher.host || worker.port !== publisher.port) throw new Error('redis.brokerMismatch');
  const services = [worker, publisher, captcha, quota];
  if (new Set(services.map((target) => target.username)).size !== services.length)
    throw new Error('redis.sharedIdentity');
  if ([worker, captcha].some((target) => target.host === quota.host && target.port === quota.port))
    throw new Error('redis.sharedQuotaEndpoint');
  readSmtpEmailConfiguration(config);
  readS3Configuration(config);
}
