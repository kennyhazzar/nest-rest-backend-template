import { randomUUID } from 'node:crypto';

// Keep the wire contract independently verifiable in the runner and in a platform collector.
function choice<const T extends string[]>(...values: T) {
  const allowed = new Set<string>(values);
  return (input: unknown): input is T[number] => typeof input === 'string' && allowed.has(input);
}

export const isRoute = choice(
  'unmatched',
  '/api/v1/auth/change-password',
  '/api/v1/auth/csrf',
  '/api/v1/auth/forgot-password',
  '/api/v1/auth/login',
  '/api/v1/auth/logout',
  '/api/v1/auth/logout-all',
  '/api/v1/auth/me',
  '/api/v1/auth/refresh',
  '/api/v1/auth/reset-password',
  '/api/v1/captcha/challenges',
  '/api/v1/captcha/challenges/:id/image',
  '/api/v1/captcha/challenges/:id/verify',
  '/api/v1/file/:fileId',
  '/api/v1/file/:fileId/:versionId',
  '/api/v1/file/public/:fileId',
  '/api/v1/file/public/:fileId/:versionId',
  '/api/v1/file/users/me',
  '/api/v1/notifications',
  '/api/v1/notifications/:id',
  '/api/v1/notifications/:id/read',
  '/api/v1/notifications/read-all',
  '/api/v1/notifications/unread-count',
  '/api/v1/users/me/notification-preferences',
  '/api/v1/users/me/theme',
  '/api/v1/admin/access-logs',
  '/api/v1/admin/captcha/configs/:id/activate',
  '/api/v1/admin/captcha/configs/:id/generate-batch',
  '/api/v1/admin/captcha/configs/:id/preview',
  '/api/v1/admin/captcha/metrics',
  '/api/v1/admin/captcha/pools',
  '/api/v1/admin/captcha/templates',
  '/api/v1/admin/captcha/templates/:id/configs',
  '/api/v1/admin/dashboard',
  '/api/v1/admin/system-settings',
  '/api/v1/user-roles',
  '/api/v1/user-roles/:id',
  '/api/v1/users',
  '/api/v1/users/:id',
  '/api/v1/users/:id/reset-password',
  '/api/v1/users/:id/unlock',
  '/api/v1/health',
  '/api/v1/health/live',
  '/api/v1/health/ready',
);
const isMethod = choice('GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS', 'OTHER');
export const requestMethod = (value: string) => (isMethod(value) ? value : 'OTHER');
export const isService = choice('backend', 'auth-service');
export const isLevel = choice('trace', 'debug', 'info', 'warn', 'error', 'fatal');
const isOutcome = choice(
  'success',
  'denied',
  'quota_blocked',
  'quota_unavailable',
  'deadline',
  'cancelled',
  'peer_rejected',
  'transport_unavailable',
  'invalid_reply',
  'refresh_unknown',
  'internal',
);
const isRpc = choice(
  'Login',
  'RefreshTokens',
  'Logout',
  'ForgotPassword',
  'ResetPassword',
  'ChangePassword',
  'LogoutAll',
);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isFlag = (v: unknown): v is boolean => typeof v === 'boolean';
export const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
export const correlationId = (v: unknown) => (isUuid(v) ? v : randomUUID());
export const isInstant = (v: unknown): v is string =>
  typeof v === 'string' && v.length === 24 && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
export const elapsedMs = (start: number) => Math.max(0, Math.round(performance.now() - start));
const workerCode = choice(
  'WORKER_ENABLED',
  'CONSUMER_READY',
  'CONSUMER_PAUSED',
  'CONSUMER_DISABLED',
  'KEY_UNAVAILABLE',
  'TICK_COMPLETED',
  'TICK_FAILED',
  'ENQUEUE_FAILED',
  'WORKER_UNAVAILABLE',
);
const base = {
  v: (v: unknown): v is 1 => v === 1,
  time: isInstant,
  level: isLevel,
  service: isService,
  boot_id: isUuid,
  seq: (v: unknown): v is number => isCount(v) && v > 0,
};
const variants = {
  http_complete: {
    code: choice('HTTP_COMPLETE'),
    request_id: isUuid,
    method: isMethod,
    route: isRoute,
    status: (v: unknown): v is number => isCount(v) && v >= 100 && v <= 599,
    outcome: isOutcome,
    duration_ms: isCount,
  },
  rpc_complete: {
    code: choice('RPC_COMPLETE', 'ACCOUNT_LOCKED'),
    request_id: isUuid,
    call_id: isUuid,
    rpc: isRpc,
    side: choice('client', 'server'),
    outcome: isOutcome,
    duration_ms: isCount,
  },
  quota: {
    code: choice('AUTH_QUOTA'),
    operation: choice('login', 'forgot'),
    outcome: choice('success', 'quota_blocked', 'quota_unavailable'),
    duration_ms: isCount,
  },
  worker: { code: workerCode, duration_ms: isCount },
  heartbeat: {
    code: choice('HEARTBEAT'),
    accepting: isFlag,
    consumer: choice('disabled', 'paused', 'ready'),
    tick_age_ms: (v: unknown): v is number | null => v === null || isCount(v),
    active_count: isCount,
    dropped_count: isCount,
  },
  lifecycle: {
    code: choice('LIFECYCLE'),
    phase: choice('startup', 'ready', 'drain', 'close', 'exit'),
    outcome: choice('success', 'failed', 'timeout', 'started'),
    duration_ms: isCount,
    active_count: isCount,
    dropped_count: isCount,
    budget_ms: isCount,
  },
  diagnostic: {
    code: choice(
      'NEST_DIAGNOSTIC',
      'SDK_DIAGNOSTIC',
      'RPC_DIAGNOSTIC',
      'DATABASE_POOL_CONNECTION_LOST',
      'DEPENDENCY_UNAVAILABLE',
      'RUNTIME_FAILURE',
      'INVALID_EVENT',
      'DATABASE_UNAVAILABLE',
      'AUTH_PERSISTENCE_FAILURE',
      'AUTH_OPERATION_FAILED',
      'AUTH_RECOVERY_INTENT_FAILED',
      'AUTH_PASSWORD_VERIFY_FAILED',
    ),
  },
};
type Shape<T> = { [K in keyof T]: T[K] extends (v: unknown) => v is infer R ? R : never };
export type ApplicationEvent = {
  [K in keyof typeof variants]: { event: K } & Shape<(typeof variants)[K]>;
}[keyof typeof variants];
export type WireEvent = Shape<typeof base> & ApplicationEvent;
export type Service = WireEvent['service'];
export type RpcName = Extract<ApplicationEvent, { event: 'rpc_complete' }>['rpc'];
export type Outcome = Extract<ApplicationEvent, { event: 'rpc_complete' }>['outcome'];
export type WorkerCode = Extract<ApplicationEvent, { event: 'worker' }>['code'];

/** Never access a getter, spread an untrusted object, or let inherited toJSON methods reach Pino. */
function project(value: unknown, wire: boolean) {
  try {
    if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return;
    const event: unknown = Object.getOwnPropertyDescriptor(value, 'event')?.value;
    if (typeof event !== 'string' || !Object.hasOwn(variants, event)) return;
    const fields: Record<string, (v: unknown) => boolean> = variants[event as keyof typeof variants];
    const expected = wire ? { ...fields, ...base } : fields;
    if (Reflect.ownKeys(value).length !== Object.keys(expected).length + 1) return;
    const output: Record<string, unknown> = { event };
    for (const [name, check] of Object.entries(expected)) {
      const field = Object.getOwnPropertyDescriptor(value, name);
      if (!field || !Object.hasOwn(field, 'value') || !check(field.value)) return;
      output[name] = field.value;
    }
    return output;
  } catch {
    return;
  }
}
export const projectEvent = (input: unknown) => project(input, false) as ApplicationEvent | undefined;
export const readEvent = (input: unknown) => project(input, true) as WireEvent | undefined;
