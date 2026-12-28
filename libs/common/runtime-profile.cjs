const { createHmac } = require('node:crypto');
const { readFileSync, existsSync } = require('node:fs');
const { isAbsolute, resolve } = require('node:path');
const { parse } = require('dotenv');
const yaml = require('js-yaml');

/** @typedef {'backend'|'auth-service'|'bootstrap'|'migrate'|'operator'|'inspect'} Role */
/** @typedef {'purge'|'decision'|'check'|'snapshot'|'verify-restore'} Action */
/** @typedef {Record<string,unknown>} Fields */

const text = 'string',
  flag = 'boolean',
  number = 'integer',
  list = 'list';
const envHost = { environment: text };
const db = { host: text, port: number, username: text, password: text, db: text, ssl: flag, 'caFile?': text };
const redis = { host: text, port: number, username: text, password: text, tls: flag, 'caFile?': text };
const tls = { caFile: text, certFile: text, keyFile: text };
const token = { token: text, expires: 'duration', jwtAlgorithm: text };
const cookie = {
  'name?': text,
  'httpOnly?': flag,
  'secure?': flag,
  'sameSite?': text,
  'path?': text,
  'maxAgeSeconds?': number,
};
const payload = { activeKeyId: text, keys: 'keyring' };
const common = {
  role: text,
  host: envHost,
  database: db,
};
const services = {
  ...common,
  database: { ...db, 'poolMax?': number },
  jwt: { algorithm: 'legacyHmac', access: token, refresh: token },
  auth: {
    mode: text,
    trustedOrigins: list,
    csrf: { enabled: flag, 'preauthMaxAgeSeconds?': number },
    'cookies?': { 'accessToken?': cookie, 'refreshToken?': cookie, 'csrf?': cookie, 'csrfSeed?': cookie },
  },
  captcha: {
    pepperId: text,
    storageNamespace: text,
    hashPepper: text,
    'issuanceEnabled?': flag,
    'generationEnabled?': flag,
    'challengeTtlSeconds?': number,
    'proofTtlSeconds?': number,
    'maxAttemptsPerChallenge?': number,
  },
};

/** @param {Role} role @param {Action|undefined} action @returns {Fields} */
function schema(role, action) {
  switch (role) {
    case 'migrate':
      return common;
    case 'bootstrap':
      return { ...common, 'admin?': { email: text, password: text } };
    case 'inspect':
      if (action === 'snapshot') return { ...common, inspection: { action: text } };
      if (action !== 'verify-restore') throw new Error('CONFIG_ROLE_INVALID');
      return {
        ...common,
        inspection: { action: text, manifestFile: text },
        s3: {
          endpoint: text,
          bucket: text,
          region: text,
          accessKey: text,
          secretKey: text,
          forcePathStyle: flag,
          'caFile?': text,
        },
      };
    case 'operator': {
      const { password: unused, ...endpoint } = db;
      if (action !== 'decision' && action !== 'purge' && action !== 'check') throw new Error('CONFIG_ROLE_INVALID');
      return {
        ...common,
        database: endpoint,
        operator: { serviceLogins: list },
        ...(action === 'decision' ? { delivery: { payload } } : {}),
        ...(action === 'purge' ? { delivery: { workersEnabled: flag }, redis: { purge: redis } } : {}),
      };
    }
    case 'auth-service':
      return {
        ...services,
        host: { ...envHost, origin: text },
        delivery: { payload },
        grpc: {
          authService: { bindHost: text, port: number, sharedSecret: text, tls: { ...tls, clientDnsName: text } },
        },
      };
    case 'backend':
      return {
        ...services,
        log: { level: 'logLevel', 'colorize?': flag },
        'settings?': { 'language?': text, 'locale?': text, 'country?': text },
        host: { ...envHost, origin: text, hostname: text, port: number, trustedProxies: 'proxies' },
        'swagger?': { enabled: flag },
        'cors?': { enabled: flag, 'credentials?': flag, 'methods?': list, 'allowedHeaders?': list },
        security: { encryptionKey: text },
        grpc: { authService: { url: text, sharedSecret: text, deadlineMs: number, tls } },
        redis: { worker: redis, publisher: redis, captcha: redis },
        throttle: { namespace: text, redis, 'ttl?': number, 'limit?': number },
        delivery: { payload, workersEnabled: flag },
        mailer: {
          'provider?': text,
          host: text,
          port: number,
          secure: flag,
          requireTLS: flag,
          'user?': text,
          'pass?': text,
          from: text,
          'caFile?': text,
          'connectionTimeoutMs?': number,
          'greetingTimeoutMs?': number,
          'socketTimeoutMs?': number,
          'sendTimeoutMs?': number,
        },
        s3: {
          accessKey: text,
          secretKey: text,
          bucket: text,
          region: text,
          endpoint: text,
          forcePathStyle: flag,
          signedUrlExpires: number,
          'caFile?': text,
        },
        'retention?': 'retention',
      };
    default:
      throw new Error('CONFIG_ROLE_INVALID');
  }
}

/** @returns {never} */
function invalid() {
  throw new Error('CONFIG_FORMAT_INVALID');
}
/** @param {unknown} value @returns {Fields} */
function fields(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    return invalid();
  return /** @type {Fields} */ (value);
}

// Resolve only integer literals as numbers. Float conversion can silently round a fraction to an integer.
const exactSchema = new yaml.Schema(yaml.JSON_SCHEMA.tags.filter((tag) => tag !== yaml.floatJsonTag));
const yamlOptions = { schema: exactSchema, maxAliases: 0, maxTotalMergeKeys: 0, maxDepth: 16 };
/** @param {unknown} value @param {unknown} rule @param {NodeJS.ProcessEnv} env @returns {unknown} */
function decode(value, rule, env) {
  if (typeof rule === 'object') {
    const record = fields(value);
    /** @type {Fields} */
    const output = {};
    for (const [key, type] of Object.entries(fields(rule))) {
      const field = key.replace(/\?$/, '');
      if (Object.hasOwn(record, field)) output[field] = decode(record[field], type, env);
      else if (key === field) return invalid();
    }
    if (Object.keys(record).length !== Object.keys(output).length) return invalid();
    return output;
  }
  if (rule === 'list' || rule === 'proxies') {
    if (rule === 'proxies' && value === false) return false;
    if (!Array.isArray(value) || !value.length) return invalid();
    return value.map((item) => decode(item, text, env));
  }
  let raw = value;
  if (typeof value === 'string' && value.includes('$' + '{')) {
    const match = /^\$\{([A-Z][A-Z0-9_]*)(?:(:-|:\?)([^{}]*))?\}$/.exec(value);
    if (!match) return invalid();
    raw = (Object.hasOwn(env, match[1]) && env[match[1]]) || (match[2] === ':-' ? match[3] : undefined);
    if (typeof raw !== 'string' || !raw) return invalid();
    if (rule === number) raw = /^(0|[1-9]\d*)$/.test(raw) ? Number(raw) : invalid();
    if (rule === flag) raw = raw === 'true' ? true : raw === 'false' ? false : invalid();
    if (rule === 'keyring') {
      // JSON syntax is mandatory. The YAML JSON schema additionally rejects duplicate map keys.
      const source = String(raw);
      fields(JSON.parse(source));
      raw = yaml.load(source, yamlOptions);
    }
  }
  if (rule === 'keyring' || rule === 'retention') {
    const entries = Object.entries(fields(raw));
    if (entries.some(([key]) => ['__proto__', 'prototype', 'constructor', '<<'].includes(key))) return invalid();
    return Object.fromEntries(
      entries.map(([key, v]) => [key, decode(v, rule === 'keyring' ? text : number, raw === value ? env : {})]),
    );
  }
  if (rule === number || (rule === 'duration' && typeof raw === 'number'))
    return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : invalid();
  if (rule === flag) return typeof raw === 'boolean' ? raw : invalid();
  if (rule === 'legacyHmac') {
    if (typeof raw !== 'string' || !raw.trim()) return invalid();
    // Probe the same provider as the password verifier before opening any database connection.
    createHmac(raw, Buffer.alloc(0)).digest();
  }
  if (
    rule === 'logLevel' &&
    (typeof raw !== 'string' || !['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'].includes(raw))
  )
    return invalid();
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : invalid();
}

/** @param {Role} role @param {Action|undefined} action @param {NodeJS.ProcessEnv} env */
function checkEnvironment(role, action, env) {
  for (const name of Object.keys(env)) {
    if (
      /^(DEBUG|NODE_DEBUG(?:_NATIVE)?|GRPC_(?:NODE_)?(?:TRACE|VERBOSITY)|NODE_TLS_REJECT_UNAUTHORIZED|SSLKEYLOGFILE)$/i.test(
        name,
      )
    )
      throw new Error('CONFIG_ENV_CONFLICT');
    if (
      /^(PG[A-Z_]+|NODE_TLS_REJECT_UNAUTHORIZED|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|SSL_CERT_FILE|SSL_CERT_DIR|NODE_OPTIONS|GRPC_DEFAULT_SSL_ROOTS_FILE_PATH|MINIO_ROOT_.+|SWAGGER_.+)$/.test(
        name,
      ) ||
      (role !== 'bootstrap' && /^ADMIN_/.test(name)) ||
      (role !== 'backend' && /^(MAILER_|S3_|APP_ENCRYPTION_KEY|QUOTA_)/.test(name)) ||
      (role !== 'backend' && role !== 'auth-service' && /^(JWT_|CAPTCHA_|AUTH_RPC_)/.test(name)) ||
      (role !== 'operator' && name === 'M3_OPERATOR_DSN') ||
      (role === 'inspect' && /^(POSTGRES_|AWS_|PG$)/i.test(name)) ||
      (name.startsWith('INSPECT_') &&
        (role !== 'inspect' || !name.startsWith(action === 'snapshot' ? 'INSPECT_SNAPSHOT_' : 'INSPECT_RECOVERY_'))) ||
      (role === 'operator' && name === 'POSTGRES_PASSWORD') ||
      ((role !== 'operator' || action !== 'purge') && name.startsWith('REDIS_PURGE_')) ||
      (role !== 'backend' &&
        name.startsWith('REDIS_') &&
        !(role === 'operator' && action === 'purge' && name.startsWith('REDIS_PURGE_'))) ||
      (role !== 'backend' && role !== 'auth-service' && action !== 'decision' && name.startsWith('DELIVERY_'))
    )
      throw new Error('CONFIG_ENV_CONFLICT');
  }
}

/** Local, explicitly selected test/development compatibility only.
 * @param {string} source @param {NodeJS.ProcessEnv} env @returns {Fields}
 */
function parseLocal(source, env) {
  const substituted = source.replace(/\$\{([A-Z0-9_]+)(?:(:-|:\?)([^}]*))?\}/gi, (_, name, operator, fallback) => {
    if (env[name]) return env[name];
    if (operator === ':?') throw new Error(fallback || 'CONFIG_VARIABLE_REQUIRED');
    return operator === ':-' ? fallback || '' : '';
  });
  return fields(yaml.load(substituted) || {});
}

/** @param {Role} role @param {Action} [action] @returns {Fields} */
function readProfile(role, action) {
  const { APP_PROFILE: profile, NODE_ENV: mode, CONFIG_FILE: filename } = process.env;
  if (!profile || profile !== mode || !['development', 'test', 'production'].includes(profile))
    throw new Error('CONFIG_PROFILE_MISMATCH');
  const prod = profile === 'production';
  if (role === 'inspect' && !prod) throw new Error('CONFIG_PROFILE_MISMATCH');
  if (prod && (!filename || !isAbsolute(filename))) throw new Error('CONFIG_PROFILE_MISMATCH');
  const file = resolve(filename || (mode === 'test' ? 'config.test.yaml' : 'config.yaml'));
  if (prod) checkEnvironment(role, action, process.env);
  let input;
  try {
    const source = readFileSync(file, 'utf8');
    if (prod) input = fields(yaml.load(source, yamlOptions));
    else {
      const env = { ...process.env };
      if (profile === 'development')
        for (const path of ['.env.local', '.env', 'docker/.env']) {
          if (existsSync(path))
            for (const [k, v] of Object.entries(parse(readFileSync(path)))) {
              if (!Object.hasOwn(env, k) && !['APP_PROFILE', 'NODE_ENV', 'CONFIG_FILE'].includes(k)) env[k] = v;
            }
        }
      input = parseLocal(source, env);
    }
  } catch {
    throw new Error('CONFIG_FORMAT_INVALID');
  }
  if (fields(input.host).environment !== profile) throw new Error('CONFIG_PROFILE_MISMATCH');
  if ((prod || input.role !== undefined) && input.role !== role) throw new Error('CONFIG_ROLE_INVALID');
  if (role === 'inspect' && fields(input.inspection).action !== action) throw new Error('CONFIG_ROLE_INVALID');
  if (!prod) return input;
  if (role === 'migrate' && !input.database) throw new Error('MIGRATION_DATABASE_CONFIG_INVALID');
  try {
    const env =
      role === 'inspect'
        ? Object.fromEntries(
            Object.keys(process.env)
              .filter((name) => name.startsWith('INSPECT_'))
              .map((name) => [name, process.env[name]]),
          )
        : process.env;
    return fields(decode(input, schema(role, action), env));
  } catch {
    throw new Error('CONFIG_FORMAT_INVALID');
  }
}

module.exports = { readProfile, parseLocal };
