const { randomBytes } = require('node:crypto');
const { join } = require('node:path');
const { writeFileSync, readFileSync, chmodSync } = require('node:fs');
const { issueAuthority } = require('./tls-fixture.cjs');
const { waitFor, tcpReady } = require('./readiness.cjs');
/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Context */

/** @param {string} source @param {string} target */
function mount(source, target) {
  return ['--mount', 'type=bind,source=' + source + ',target=' + target + ',readonly'];
}

/** PG still accepts the original loopback control connection. Production clients use ssl=true and an isolated CA.
 * @param {string} directory
 */
function pgServer(directory) {
  const ca = issueAuthority(directory, 'db-ca');
  const cert = ca.issue('pg', ['postgres', 'localhost'], 'serverAuth');
  return {
    caFile: ca.caFile,
    args: [...mount(cert.certFile, '/tls/server.crt'), ...mount(cert.keyFile, '/tls/server.key'), '--entrypoint', 'sh'],
    command: [
      '-ec',
      'cp /tls/server.key /tmp/pg.key; chown postgres /tmp/pg.key; chmod 600 /tmp/pg.key; exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tls/server.crt -c ssl_key_file=/tmp/pg.key',
    ],
  };
}

/** @param {Context} ctx @param {string} redisImage @param {string} minioImage @param {string} mailImage */
async function secureServices(ctx, redisImage, minioImage, mailImage) {
  const ca = issueAuthority(ctx.tempDir, 'io-ca');
  const caFile = ca.caFile;
  const namespace = ctx.runId;
  const password = () => randomBytes(24).toString('hex');
  const secrets = {
    worker: password(),
    publisher: password(),
    captcha: password(),
    purge: password(),
    quota: password(),
    denied: password(),
  };
  const common = ' +ping +info +select +client|setinfo +client|setname +quit';
  const acl = [
    'user worker on >' +
      secrets.worker +
      ' ~bull:mail-v2:* &bull:mail-v2:* +@all -@admin -@dangerous +client|list' +
      common,
    'user publisher on >' + secrets.publisher + ' ~bull:mail-v2:* &bull:mail-v2:* +@all -@admin -@dangerous' + common,
    'user denied on >' +
      secrets.denied +
      ' ~bull:mail-v2:* &bull:mail-v2:* +@all -@admin -@dangerous' +
      common +
      ' -select',
    'user captcha on >' + secrets.captcha + ' ~captcha:* +get +multi +exec +sadd +spop +scard +expire' + common,
    'user purge on >' +
      secrets.purge +
      ' ~bull:mail:* ~bull:notifications:* ~bull:captcha-generation:* ~bull:m3-cutover-owner &bull:* +@all -@admin -@dangerous +client|list +scan' +
      common,
  ];
  /** @param {string} name @param {string[]} users */
  async function redis(name, users) {
    const files = ca.issue(name, [name, 'localhost'], 'serverAuth');
    const rules = join(ctx.tempDir, name + '.acl');
    writeFileSync(rules, ['user default off', ...users].join('\n') + '\n', { mode: 0o644, flag: 'wx' });
    const container = await ctx.addContainer(
      name,
      redisImage,
      [
        '--tmpfs',
        '/data:rw',
        ...mount(files.certFile, '/fixture.crt'),
        ...mount(files.keyFile, '/fixture.key'),
        ...mount(caFile, '/ca.crt'),
        ...mount(rules, '/acl'),
        '--entrypoint',
        'sh',
      ],
      [6379],
      [
        '-ec',
        'cp /fixture.key /tmp/redis.key; chown redis /tmp/redis.key; chmod 600 /tmp/redis.key; exec docker-entrypoint.sh redis-server --port 0 --tls-port 6379 --tls-cert-file /fixture.crt --tls-key-file /tmp/redis.key --tls-ca-cert-file /ca.crt --tls-auth-clients no --aclfile /acl --maxmemory-policy noeviction --save ""',
      ],
    );
    await waitFor((signal) => tcpReady(container.ports['6379'], signal), 'TLS Redis', 30000, ctx.signal);
    return container;
  }
  const broker = await redis('broker', acl);
  const quota = await redis('quota', [
    'user quota on >' + secrets.quota + ' ~quota:v1:' + namespace + ':* +eval +time +get +set +pttl' + common,
  ]);
  const smtp = ca.issue('smtp', ['smtp', 'localhost'], 'serverAuth');
  chmodSync(smtp.keyFile, 0o444);
  const mail = await ctx.addContainer(
    'smtp',
    mailImage,
    [
      ...mount(smtp.certFile, '/tls.crt'),
      ...mount(smtp.keyFile, '/tls.key'),
      '--env',
      'MP_SMTP_TLS_CERT=/tls.crt',
      '--env',
      'MP_SMTP_TLS_KEY=/tls.key',
    ],
    [1025, 8025],
  );
  await waitFor((signal) => tcpReady(mail.ports['1025'], signal), 'TLS SMTP', 30000, ctx.signal);

  const bucket = ctx.config.s3.bucket;
  const leaf = ca.issue('objects', ['objects', 'localhost', bucket + '.localhost', bucket + '.objects'], 'serverAuth');
  const accessKey = 'm51' + randomBytes(12).toString('hex'),
    secretKey = password();
  const policyFile = join(ctx.tempDir, 's3-policy.json');
  const arn = 'arn:aws:s3:::' + bucket;
  writeFileSync(
    policyFile,
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: ['s3:GetBucketVersioning', 's3:GetBucketLocation'], Resource: [arn] },
        {
          Effect: 'Allow',
          Action: ['s3:ListBucket', 's3:ListBucketVersions'],
          Resource: [arn],
          Condition: { StringLike: { 's3:prefix': [namespace + '/captcha/*'] } },
        },
        // This MinIO release checks DeleteObject even when a VersionId is supplied.
        {
          Effect: 'Allow',
          Action: ['s3:GetObject', 's3:GetObjectVersion', 's3:PutObject', 's3:DeleteObject', 's3:DeleteObjectVersion'],
          Resource: [arn + '/' + namespace + '/captcha/owner-v2', arn + '/' + namespace + '/captcha/v2/*'],
        },
      ],
    }),
    { mode: 0o644, flag: 'wx' },
  );
  const objects = await ctx.addContainer(
    'objects',
    minioImage,
    [
      '--tmpfs',
      '/data:rw',
      '--tmpfs',
      '/root/.mc:rw',
      ...mount(leaf.certFile, '/certs/public.crt'),
      ...mount(leaf.keyFile, '/certs/private.key'),
      ...mount(caFile, '/ca.crt'),
      ...mount(policyFile, '/policy.json'),
      '--env',
      'MINIO_ROOT_USER=root' + password(),
      '--env',
      'MINIO_ROOT_PASSWORD=' + password(),
      '--env',
      'APP_ACCESS=' + accessKey,
      '--env',
      'APP_SECRET=' + secretKey,
      '--env',
      'BUCKET=' + bucket,
      '--env',
      'MINIO_DOMAIN=localhost',
    ],
    [9000],
    ['server', '--certs-dir', '/certs', '/data'],
  );
  const caBytes = readFileSync(caFile);
  await waitFor(
    (signal) =>
      new Promise((resolve, reject) => {
        const req = require('node:https').get(
          {
            hostname: '127.0.0.1',
            port: objects.ports['9000'],
            path: '/minio/health/ready',
            servername: 'localhost',
            ca: caBytes,
            agent: false,
            signal,
          },
          (res) => {
            res.on('error', reject);
            res.on('end', () => (res.statusCode === 200 ? resolve(undefined) : reject(new Error('MinIO not ready'))));
            res.resume();
          },
        );
        req.on('error', reject);
      }),
    'TLS MinIO',
    30000,
    ctx.signal,
  );
  await ctx.docker(
    [
      'exec',
      objects.id,
      'sh',
      '-ec',
      [
        'mkdir -p /root/.mc/certs/CAs',
        'cp /ca.crt /root/.mc/certs/CAs/ca.crt',
        'mc alias set local https://localhost:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD"',
        'mc mb local/"$BUCKET"',
        'mc version enable local/"$BUCKET"',
        'mc admin user add local "$APP_ACCESS" "$APP_SECRET"',
        'mc admin policy create local object-test /policy.json',
        'mc admin policy attach local object-test --user "$APP_ACCESS"',
      ].join('\n'),
    ],
    30000,
  );
  /** @param {boolean} host */
  function config(host) {
    /** @param {keyof typeof secrets} username */
    const connection = (username) => ({
      username,
      password: secrets[username],
      host: host ? 'localhost' : username === 'quota' ? 'quota' : 'broker',
      port: host ? (username === 'quota' ? quota : broker).ports['6379'] : 6379,
      tls: true,
      caFile: host ? caFile : '/run/secrets/template/io-ca.crt',
    });
    return {
      redis: {
        worker: connection('worker'),
        publisher: connection('publisher'),
        captcha: connection('captcha'),
        ...(host ? { purge: connection('purge'), denied: connection('denied') } : {}),
      },
      throttle: { namespace, redis: connection('quota'), ttl: 60000, limit: 100 },
      mailer: {
        host: host ? 'localhost' : 'smtp',
        port: host ? mail.ports['1025'] : 1025,
        secure: false,
        requireTLS: true,
        from: 'sender@example.test',
        caFile: host ? caFile : '/run/secrets/template/io-ca.crt',
      },
      s3: {
        ...ctx.config.s3,
        endpoint: host ? 'https://localhost:' + objects.ports['9000'] : 'https://objects:9000',
        accessKey,
        secretKey,
        caFile: host ? caFile : '/run/secrets/template/io-ca.crt',
      },
    };
  }
  // Only after the old application pair is gone. Keep exact object versions
  // while removing the writer's credentials and retiring its entire broker.
  async function replaceWriters() {
    const newId = 'writer' + randomBytes(12).toString('hex');
    const newSecret = password();
    try {
      await ctx.docker([
        'exec',
        '--env',
        'NEXT_ID=' + newId,
        '--env',
        'NEXT_SECRET=' + newSecret,
        objects.id,
        'sh',
        '-ec',
        'mc admin user disable local "$APP_ACCESS"; mc admin user add local "$NEXT_ID" "$NEXT_SECRET"; mc admin policy attach local object-test --user "$NEXT_ID"',
      ]);
    } catch {
      throw new Error('FIXTURE_REVOKE_FAILED');
    }
    const next = { worker: password(), publisher: password(), captcha: password() };
    const users = acl
      .slice(0, 4)
      .filter((rule) => !rule.startsWith('user denied '))
      .map((rule) =>
        rule
          .replace(secrets.worker, next.worker)
          .replace(secrets.publisher, next.publisher)
          .replace(secrets.captcha, next.captcha),
      );
    const replacement = await redis('newbroker', users);
    const settings = (/** @type {boolean} */ host) => {
      const current = config(host);
      for (const purpose of /** @type {const} */ (['worker', 'publisher', 'captcha'])) {
        Object.assign(current.redis[purpose], {
          password: next[purpose],
          host: host ? 'localhost' : 'newbroker',
          port: host ? replacement.ports['6379'] : 6379,
        });
      }
      current.s3.accessKey = newId;
      current.s3.secretKey = newSecret;
      return current;
    };
    return settings;
  }
  return { config, caFile, quota, replaceWriters };
}
module.exports = { pgServer, secureServices, mount };
