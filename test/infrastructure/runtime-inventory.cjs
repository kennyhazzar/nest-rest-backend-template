// @ts-check
// Sent to node -e in the tested container. No host files, lockfile or scanner are mounted.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash, X509Certificate: Certificate } = require('node:crypto');
const { createRequire } = require('node:module');
const assert = require('node:assert/strict');

/** @param {string} file */
function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function packages() {
  const root = path.resolve('node_modules');
  /** @type {Record<string, string>} */
  const links = Object.create(null);
  const physical = [];
  // Trivy also inventories the project manifest and sample manifests shipped inside packages.
  const project = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const auxiliary = [{ name: String(project.name), version: String(project.version) }];
  // Traverse real directories only. Recursive readdir also visits pnpm's directory links on Node 22.
  const directories = [root];
  for (const directory of directories) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) directories.push(file);
      if (entry.isSymbolicLink()) {
        const target = fs.realpathSync(file);
        assert(target.startsWith(root + '/'), 'Package link outside installation');
        links[path.relative('/app', file)] = path.relative('/app', target);
      } else if (entry.isFile() && entry.name === 'package.json') {
        const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!/\/node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(file)) {
          if (pkg.name && pkg.version) auxiliary.push({ name: String(pkg.name), version: String(pkg.version) });
          continue;
        }
        const bundled = pkg.bundleDependencies ?? pkg.bundledDependencies;
        physical.push({
          dir: path.relative('/app', entry.parentPath),
          name: String(pkg.name),
          version: String(pkg.version),
          bundled: /** @type {string[]} */ (bundled === true ? Object.keys(pkg.dependencies) : (bundled ?? [])),
        });
      }
    }
  }
  return { links, physical, auxiliary };
}

/** @param {'auth'|'backend'} role @param {string[]} cmd @param {string[]} assets */
async function inventory(role, cmd, assets) {
  assert.equal(process.cwd(), '/app');
  assert.equal(process.getuid?.(), 1000);
  assert.equal(process.getgid?.(), 1000);
  assert.equal(process.platform, 'linux');
  assert.match(fs.readFileSync('/etc/alpine-release', 'utf8'), /^3\.25\./);
  const ca = new Certificate(fs.readFileSync('/etc/ssl/certs/ca-certificates.crt'));
  assert(ca.raw.length);
  await require('node:dns/promises').lookup('postgres');
  for (const file of [
    'libs',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '/usr/local/lib/node_modules',
    '/usr/lib/node_modules',
  ])
    assert(!fs.existsSync(file));
  assert(!fs.existsSync('/opt') || !fs.readdirSync('/opt').some((n) => n.startsWith('yarn-')));
  for (const tool of ['npm', 'npx', 'yarn', 'yarnpkg', 'corepack', 'pnpm', 'pnpx']) {
    for (const dir of (process.env.PATH ?? '').split(':')) assert(!fs.existsSync(path.join(dir, tool)));
  }
  const argon = require('argon2');
  const input = Buffer.from('local-runtime-check');
  assert(await argon.verify(await argon.hash(input, { memoryCost: 8192, timeCost: 1 }), input));
  // Follow BullMQ's actual pnpm links. The JS fallback can round-trip even when the native addon is broken.
  const fromBull = createRequire(require.resolve('bullmq'));
  const fromCodec = createRequire(fromBull.resolve('msgpackr'));
  const codec = fromBull('msgpackr');
  const native = fromCodec('msgpackr-extract');
  assert.equal(codec.isNativeAccelerationEnabled, true);
  const packer = new codec.Packr({ useRecords: false, encodeUndefinedAsNil: true });
  const probe = 'runtime-native-check';
  const packed = packer.pack(probe);
  assert.equal(native.extractStrings(packed.byteOffset, packed.byteOffset + packed.byteLength, packed.buffer), probe);
  assert.equal(packer.unpack(packed), probe);
  const app = role === 'backend' ? 'backend' : 'auth-service';
  const dist = 'dist/apps/' + app + '/';
  const main = dist + 'apps/' + app + '/src/main.js';
  assert(fs.statSync(main).isFile());
  const invalid = spawnSync('docker-entrypoint.sh', cmd, {
    env: { PATH: process.env.PATH, NODE_ENV: 'production', CONFIG_FILE: '/app/package.json' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert(
    invalid.status === 1 &&
      invalid.stderr ===
        JSON.stringify({
          v: 1,
          service: app,
          event: 'bootstrap_failed',
          code: role === 'auth' ? 'AUTH_SERVICE_BOOTSTRAP_FAILED' : 'BACKEND_BOOTSTRAP_FAILED',
        }) +
          '\n' &&
      !invalid.stdout,
  );
  const proto = dist + 'libs/contracts/auth/auth.proto';
  const definition = require('@grpc/proto-loader').loadSync(proto);
  assert('auth.AuthService' in definition);
  if (role === 'backend') {
    for (const dir of ['logs', 'upload']) fs.accessSync(dir, fs.constants.W_OK);
    for (const file of assets.filter((name) => name.endsWith('.hbs')))
      assert.equal(typeof require('handlebars').precompile(fs.readFileSync(file, 'utf8')), 'string');
    const source = dist + 'apps/backend/src/';
    assert.equal(typeof require('./' + source + 'utils/pino-pretty.cjs').default, 'function');
    assert.equal(typeof (await import('./' + source + 'utils/pino-gelf.mjs')).default, 'function');
    assert(fs.statSync(source + 'modules/mail/infrastructure/operator-cli.js').isFile());
    assert(fs.statSync(source + 'modules/migration/bootstrap-cli.js').isFile());
    assert(fs.statSync(source + 'operations/inspect-cli.js').isFile());
    const migration = dist + 'apps/backend/scripts/migrate.cjs';
    const probe = fs.mkdtempSync('/tmp/profile-');
    try {
      // Keep profile and role valid so a missing database, rather than a bad profile, stops the job.
      const file = probe + '/config.json';
      for (const profile of ['production', 'test']) {
        fs.writeFileSync(file, JSON.stringify({ role: 'migrate', host: { environment: profile } }));
        const failed = spawnSync('docker-entrypoint.sh', profile === 'production' ? ['node', migration] : cmd, {
          env: { PATH: process.env.PATH, CONFIG_FILE: file, NODE_ENV: profile, APP_PROFILE: profile },
          encoding: 'utf8',
          timeout: 15000,
        });
        assert(failed.status === 1 && failed.stderr.trim() === 'MIGRATION_DATABASE_CONFIG_INVALID' && !failed.stdout);
      }
    } finally {
      fs.rmSync(probe, { recursive: true });
    }
  }
  const apk = spawnSync('apk', ['info', '-v'], { encoding: 'utf8' });
  assert.equal(apk.status, 0);
  return {
    ...packages(),
    node: process.version,
    arch: process.arch,
    apk: apk.stdout.trim().split('\n').sort(),
    hashes: Object.fromEntries(assets.map((file) => [file, sha256(file)])),
  };
}

// The host supplies only trusted asset paths and the inspected image command.
if (process.argv[1] === 'backend' || process.argv[1] === 'auth') {
  inventory(process.argv[1], JSON.parse(process.argv[2]), JSON.parse(process.argv[3]))
    .then((result) => console.log(JSON.stringify(result)))
    .catch(() => {
      console.error('RUNTIME_INVENTORY_FAILED');
      process.exitCode = 1;
    });
}

module.exports = { inventory };
