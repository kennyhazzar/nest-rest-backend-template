// @ts-check
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const yaml = require('js-yaml');
const { OWNER, OWNER_LABEL, RUN_LABEL, NONCE_LABEL, docker } = require('./ownership.cjs');

const ROOT = path.resolve(__dirname, '../..');
const SHA = /^sha256:[a-f0-9]{64}$/;
/** @typedef {'backend'|'auth'} Role */
/** @typedef {{tag:string,runId:string,hash:string,id?:string,digests?:ReturnType<typeof buildDigests>}} BuiltImage */
/** @typedef {{Id:string, Os:string, Architecture:string, Size:number,Config:{Labels:Record<string,string>,User:string,Cmd:string[],Entrypoint:string[],Env:string[]}}} Image */
/** @typedef {Awaited<ReturnType<typeof import('./runtime-inventory.cjs').inventory>>} Inventory */
/** @typedef {{dependencies?:Record<string,string>,optionalDependencies?:Record<string,string>}} Snapshot */
/** @typedef {{os?:string[],cpu?:string[],libc?:string[],peerDependenciesMeta?:Record<string,{optional?:boolean}>}} Metadata */
/** @typedef {{importers:{'.':{dependencies:Record<string,{version:string}>}},snapshots:Record<string,Snapshot>,packages:Record<string,Metadata>}} Lock */

/** @param {string} raw */
function buildDigests(raw) {
  /** @type {Record<string, unknown>} */
  const data = JSON.parse(raw);
  const configId = data?.['containerimage.config.digest'];
  const manifestDigest = data?.['containerimage.digest'];
  // The containerd exporter can omit the config digest. Resolve it from the saved OCI index in that case.
  assert(
    configId === undefined || (typeof configId === 'string' && SHA.test(configId)),
    'Invalid BuildKit config digest',
  );
  assert(typeof manifestDigest === 'string' && SHA.test(manifestDigest), 'Missing or invalid BuildKit manifest digest');
  return { configId, manifestDigest };
}

/** @param {BuiltImage} expected @param {Image} actual @param {string} [containerImage] @param {'cleanup'} [mode] */
function verifyIdentity(expected, actual, containerImage, mode) {
  const labels = actual.Config.Labels;
  assert(
    typeof actual.Id === 'string' && SHA.test(actual.Id) && (!expected.id || expected.id === actual.Id),
    'Image ID mismatch',
  );
  assert(containerImage === undefined || containerImage === actual.Id, 'Unexpected container image');
  assert(
    labels[OWNER_LABEL] === OWNER && labels[RUN_LABEL] === expected.runId && labels[NONCE_LABEL] === expected.hash,
    'Image ownership mismatch',
  );
  // An interrupted build can leave our labelled tag before BuildKit writes the metadata.
  if (mode === 'cleanup' && !expected.id && !expected.digests && containerImage === undefined) return;
  // The classic Docker store identifies images by config. The containerd store can use the OCI index.
  assert(
    expected.digests && (actual.Id === expected.digests.configId || actual.Id === expected.digests.manifestDigest),
    'BuildKit image ID mismatch',
  );
}

/** @param {BuiltImage} image @param {string} [container] @param {'cleanup'} [mode] */
async function inspectImage(image, container, mode) {
  /** @type {Image[]} */
  const [info] = JSON.parse(await docker(['image', 'inspect', image.tag]));
  const inUse = container
    ? await docker(['inspect', '--type', 'container', '--format', '{{.Image}}', container])
    : undefined;
  verifyIdentity(image, info, inUse, mode);
  return info;
}

/** @param {string[] | undefined} list @param {string} value */
function supports(list, value) {
  return !list || (!list.includes('!' + value) && (list.includes(value) || list.every((x) => x.startsWith('!'))));
}

/** Follow physical pnpm links alongside their exact peer-resolved production snapshots.
 * @param {Lock} lock @param {Pick<Inventory,'links'|'physical'|'arch'>} inventory */
function verifyPackages(lock, inventory) {
  const { links, physical, arch } = inventory;
  const packages = new Map(physical.map((pkg) => [pkg.dir, pkg]));
  const roots = lock.importers['.'].dependencies;
  const direct = /^node_modules\/((?:@[^/]+\/)?[^/]+)$/;
  for (const key of [...Object.keys(links), ...packages.keys()]) {
    const match = direct.exec(key);
    if (match) assert(Object.hasOwn(roots, match[1]), 'Non-production root package');
  }
  const reached = new Set();
  /** @param {string} parent @param {string} name @param {string} version @param {boolean} optional */
  function visit(parent, name, version, optional) {
    const ref = Object.hasOwn(lock.snapshots, name + '@' + version) ? name + '@' + version : version;
    const key = ref.split('(')[0];
    const meta = lock.packages[key];
    const snapshot = lock.snapshots[ref];
    assert(meta && snapshot, 'Unknown lockfile snapshot');
    // pnpm places a package and its dependency links in the same virtual node_modules.
    const packagePath = parent
      ? path.posix.join(parent.slice(0, parent.lastIndexOf('/node_modules/') + '/node_modules/'.length), name)
      : 'node_modules/' + name;
    const dir = links[packagePath] ?? packagePath;
    const pkg = packages.get(dir);
    if (optional && !pkg) return;
    assert(pkg && pkg.name + '@' + pkg.version === key, 'Missing or mismatched runtime dependency');
    assert(
      supports(meta.os, 'linux') && supports(meta.cpu, arch) && supports(meta.libc, 'musl'),
      'Unexpected package platform',
    );
    if (reached.has(dir)) return;
    reached.add(dir);
    for (const [dep, v] of Object.entries(snapshot.dependencies ?? {}))
      visit(dir, dep, v, !!meta.peerDependenciesMeta?.[dep]?.optional);
    for (const [dep, v] of Object.entries(snapshot.optionalDependencies ?? {})) visit(dir, dep, v, true);
    for (const dep of pkg.bundled) {
      const nested = dir + '/node_modules/' + dep;
      assert(packages.get(nested)?.name === dep, 'Missing bundled package');
      reached.add(nested);
    }
  }
  for (const [name, root] of Object.entries(roots)) {
    assert(links['node_modules/' + name], 'Missing production link');
    visit('', name, root.version, false);
  }
  for (const pkg of physical) {
    assert(reached.has(pkg.dir), 'Unreachable package in production image');
    assert(
      !/^(?:@types\/)?mjml(?:-|$)|^(?:npm|npx|corepack|pnpm|yarn|jest|typescript|webpack|oxlint|@swc\/cli|@nestjs\/cli)$/.test(
        pkg.name,
      ),
      'Forbidden package in runtime',
    );
    if (['parse5', 'domutils', 'http-cache-semantics'].includes(pkg.name)) {
      const [major, minor, patch] = pkg.version.split('.').map(Number);
      const minimum = pkg.name === 'parse5' ? [8, 1, 1] : pkg.name === 'domutils' ? [4, 1, 0] : [4, 3, 0];
      assert(
        /^\d+\.\d+\.\d+$/.test(pkg.version) &&
          (major > minimum[0] ||
            (major === minimum[0] && (minor > minimum[1] || (minor === minimum[1] && patch >= minimum[2])))),
        'Unpatched runtime dependency',
      );
    }
  }
  return physical.map(({ name, version }) => ({ name, version }));
}

/** @param {Role} role */
function expectedAssets(role) {
  const app = role === 'backend' ? 'backend' : 'auth-service';
  const dist = 'dist/apps/' + app + '/';
  /** @type {Record<string,string>} */
  const hashes = {};
  const sources = ['package.json', 'libs/contracts/auth/auth.proto'];
  if (role === 'backend') {
    for (const dir of ['apps/backend/scripts', 'drizzle/migrations', 'drizzle/migrations/meta']) {
      for (const file of fs.readdirSync(path.join(ROOT, dir))) {
        if (/\.(cjs|sql|json)$/.test(file)) sources.push(dir + '/' + file);
      }
    }
    for (const locale of ['en', 'ru'])
      for (const ns of ['common', 'notification', 'user', 'validation'])
        sources.push('apps/backend/src/i18n/' + locale + '/' + ns + '.json');
    for (const template of ['welcome', 'notification', 'reset-password', 'magic-link-login'])
      sources.push('apps/backend/src/options/templates/' + template + '.hbs');
  }
  for (const file of sources) {
    const destination = /^(libs\/|apps\/backend\/(?:src|scripts)\/)/.test(file) ? dist + file : file;
    hashes[destination] = createHash('sha256')
      .update(fs.readFileSync(path.join(ROOT, file)))
      .digest('hex');
  }
  return hashes;
}

/** @param {Role} role @param {BuiltImage} image @param {string} container @param {AbortSignal} signal */
async function inspectRuntime(role, image, container, signal) {
  const info = await inspectImage(image, container);
  assert(image.id && image.digests);
  const identity = { role, imageId: info.Id, ...image.digests };
  assert(info.Os === 'linux' && ['amd64', 'arm64'].includes(info.Architecture), 'Unsupported image platform');
  assert(info.Config.User === 'node' && info.Config.Env.includes('NODE_ENV=production'), 'Invalid runtime defaults');
  assert.deepEqual(info.Config.Entrypoint, ['docker-entrypoint.sh']);
  const hashes = expectedAssets(role);
  const script = fs.readFileSync(path.join(__dirname, 'runtime-inventory.cjs'), 'utf8');
  /** @type {Inventory} */
  const inventory = JSON.parse(
    await docker(
      [
        'exec',
        container,
        'node',
        '-e',
        script,
        role,
        JSON.stringify(info.Config.Cmd),
        JSON.stringify(Object.keys(hashes)),
      ],
      90000,
      signal,
    ),
  );
  assert.equal(inventory.node, fs.readFileSync(path.join(ROOT, '.nvmrc'), 'utf8').trim());
  assert.equal(inventory.arch, info.Architecture === 'amd64' ? 'x64' : 'arm64');
  assert.deepEqual(inventory.hashes, hashes);
  const lock = /** @type {Lock} */ (yaml.load(fs.readFileSync(path.join(ROOT, 'pnpm-lock.yaml'), 'utf8')));
  const packages = verifyPackages(lock, inventory);
  const platform = info.Os + '/' + info.Architecture;
  assert(
    inventory.apk.length > 0 && inventory.apk.every((pkg) => /^[a-zA-Z0-9_.+~-]+$/.test(pkg)),
    'Unexpected APK metadata',
  );
  const inventorySha256 = createHash('sha256')
    .update(JSON.stringify(packages.map((p) => p.name + '@' + p.version).sort()))
    .digest('hex');
  console.log(
    JSON.stringify({
      ...identity,
      platform,
      bytes: info.Size,
      node: inventory.node,
      apk: inventory.apk,
      count: packages.length,
      inventorySha256,
    }),
  );
  return { ...identity, platform, packages, auxiliary: inventory.auxiliary, apk: inventory.apk, signal };
}

/** @param {string} imageId @param {AbortSignal} signal @param {(archivePath:string)=>Promise<void>} scan */
async function scanArchive(imageId, signal, scan) {
  assert(SHA.test(imageId));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-image-'));
  const archivePath = path.join(dir, 'image.tar');
  let scanned = false;
  try {
    await docker(['image', 'save', '--output', archivePath, imageId], 180000, signal);
    const file = fs.lstatSync(archivePath);
    assert(file.isFile() && file.size > 0 && file.nlink === 1);
    await scan(archivePath);
    scanned = true;
  } finally {
    try {
      fs.rmSync(archivePath, { force: true });
      fs.rmdirSync(dir);
    } catch {
      if (scanned) throw new Error('Image archive cleanup failed');
      console.error('Image archive cleanup failed after scan failure');
    }
  }
}

module.exports = { buildDigests, verifyIdentity, inspectImage, verifyPackages, inspectRuntime, scanArchive };
