// @ts-check
const { createHash, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '../..');

// Official Docker Hub and GHCR v0.77.0 index. Its linux/amd64 config records
// the verified upstream tag revision 4443afacf0ed5869ea54462418ba06d9aaecdc0d.
const TRIVY_IMAGE = 'aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36';
const OWNER = 'template.security.run';
const imageHash = /^sha256:[0-9a-f]{64}$/;
const DAY = 86_400_000;

/** @typedef {{name:string,version:string}} Package */
/** @typedef {{role:'backend'|'auth',imageId:string,configId?:string,manifestDigest:string,archivePath:string,packages:Package[],auxiliary:Package[],platform:string,apk:string[],signal?:AbortSignal}} Scan */
/** @param {unknown} value @param {string} code @returns {asserts value} */
function check(value, code) {
  if (!value) throw new Error('IMAGE_SECURITY_' + code);
}

/** @param {unknown} value @returns {Record<string,unknown>} */
function record(value) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'FORMAT');
  return /** @type {Record<string,unknown>} */ (value);
}

/** @param {unknown} values */
function rows(values) {
  check(Array.isArray(values) && values.length, 'EMPTY');
  return values.map(record);
}

/** @param {string} raw */
function parseReport(raw) {
  try {
    return record(JSON.parse(raw));
  } catch {
    throw new Error('IMAGE_SECURITY_JSON');
  }
}

/** @param {string} raw @param {number} [now] */
function validateDatabase(raw, now = Date.now()) {
  const db = parseReport(raw);
  check(db.Version === 2 && typeof db.UpdatedAt === 'string' && typeof db.NextUpdate === 'string', 'DATABASE');
  const updated = Date.parse(db.UpdatedAt);
  const next = Date.parse(db.NextUpdate);
  check(
    Number.isFinite(updated) &&
      Number.isFinite(next) &&
      next > updated &&
      updated <= now + 5 * 60_000 &&
      now - updated <= DAY,
    'STALE_DATABASE',
  );
  return new Date(updated).toISOString();
}

/** @param {unknown} name @param {unknown} version */
function component(name, version) {
  check(typeof name === 'string' && name && typeof version === 'string' && version, 'COMPONENT');
  return name + '@' + version;
}

/** Follow only hash-verified descriptors in a local OCI archive. No paths are extracted to disk.
 * @param {string} digest @param {string} platform @param {(entry:string)=>Promise<string>} read
 */
async function archiveConfig(digest, platform, read) {
  /** @param {unknown} id */
  async function descriptor(id) {
    check(typeof id === 'string' && imageHash.test(id), 'DESCRIPTOR');
    const raw = await read('blobs/sha256/' + id.slice(7));
    check('sha256:' + createHash('sha256').update(raw).digest('hex') === id, 'DESCRIPTOR_HASH');
    return parseReport(raw);
  }
  let manifest = await descriptor(digest);
  if (manifest.manifests) {
    const matches = rows(manifest.manifests).filter((entry) => {
      if (!entry.platform) return false;
      const p = record(entry.platform);
      return p.os === 'linux' && platform === 'linux/' + p.architecture;
    });
    check(matches.length === 1, 'DESCRIPTOR_PLATFORM');
    manifest = await descriptor(matches[0].digest);
  }
  const configId = record(manifest.config).digest;
  const config = await descriptor(configId);
  check(
    typeof configId === 'string' && config.os === 'linux' && platform === 'linux/' + config.architecture,
    'PLATFORM',
  );
  return configId;
}

/** Each tested image consumes its own decisions. Only Medium findings on Node packages are eligible.
 * @param {unknown} ledger @param {Pick<Scan, 'role'|'platform'>} image
 */
function imageDecisions(ledger, image) {
  /** @type {Map<string,string>} */
  const decisions = new Map();
  check(Array.isArray(ledger), 'LEDGER');
  for (const raw of ledger) {
    const { roles, platform, severity, reason, reviewBy, findings } = record(raw);
    check(typeof reason === 'string' && reason.trim() && severity === 'MEDIUM', 'LEDGER');
    check(platform === 'linux/amd64' || platform === 'linux/arm64', 'LEDGER');
    check(
      Array.isArray(roles) &&
        roles.length &&
        new Set(roles).size === roles.length &&
        roles.every((role) => role === 'backend' || role === 'auth'),
      'LEDGER',
    );
    check(
      typeof reviewBy === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(reviewBy) &&
        Number.isFinite(Date.parse(reviewBy)) &&
        new Date(reviewBy).toISOString().slice(0, 10) === reviewBy,
      'LEDGER',
    );
    for (const { id, package: name, version } of rows(findings)) {
      check(typeof id === 'string' && /^CVE-\d{4}-\d{4,}$/.test(id), 'LEDGER');
      check(typeof name === 'string' && /^(?:@[a-z\d_.-]+\/)?[a-z\d_.-]+$/.test(name), 'LEDGER');
      check(typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version), 'LEDGER');
      if (image.platform !== platform || !roles.includes(image.role)) continue;
      const key = id + ':' + component(name, version);
      check(!decisions.has(key), 'LEDGER');
      decisions.set(key, reviewBy);
    }
  }
  return decisions;
}

/** Check both independent outputs against the physical inventory. No scanner strings go to stdout.
 * @param {Omit<Scan, 'archivePath'|'signal'> & {configId:string}} image @param {string} json @param {string} sbom
 * @param {unknown} [ledger] @param {string} [today]
 */
function validateReports(image, json, sbom, ledger = [], today = new Date().toISOString().slice(0, 10)) {
  const report = parseReport(json);
  const metadata = record(report.Metadata);
  const config = record(metadata.ImageConfig);
  check(report.SchemaVersion === 2 && report.ArtifactType === 'container_image', 'SCHEMA');
  // Trivy identifies the config. Docker's local store can identify the enclosing OCI index.
  check(
    imageHash.test(image.configId) &&
      imageHash.test(image.manifestDigest) &&
      (image.imageId === image.configId || image.imageId === image.manifestDigest) &&
      metadata.ImageID === image.configId,
    'ID',
  );
  check(
    (image.platform === 'linux/amd64' || image.platform === 'linux/arm64') &&
      config.os === 'linux' &&
      image.platform === 'linux/' + config.architecture,
    'PLATFORM',
  );
  check(record(metadata.OS).Family === 'alpine', 'OS');
  const packages = [];
  const apk = new Set();
  const decisions = imageDecisions(ledger, image);
  const required = image.packages.map((p) => component(p.name, p.version));
  const counts = { UNKNOWN: 0, LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
  const findings = [];
  for (const result of rows(report.Results)) {
    const nodePackages = new Set();
    const target =
      result.Class === 'os-pkgs' && result.Type === 'alpine'
        ? apk
        : result.Class === 'lang-pkgs' && result.Type === 'node-pkg'
          ? packages
          : undefined;
    if (target) {
      for (const pkg of rows(result.Packages)) {
        const key = component(pkg.Name, pkg.Version);
        if (target === apk) apk.add(key);
        else {
          packages.push(key);
          nodePackages.add(key);
        }
      }
    }
    if (result.Vulnerabilities !== undefined) {
      check(Array.isArray(result.Vulnerabilities), 'FINDINGS');
      for (const item of result.Vulnerabilities) {
        const { Severity, VulnerabilityID, PkgName, InstalledVersion } = record(item);
        check(typeof Severity === 'string' && Object.hasOwn(counts, Severity), 'SEVERITY');
        check(
          typeof VulnerabilityID === 'string' &&
            /^(?:CVE-\d{4}-\d{4,}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})$/.test(VulnerabilityID),
          'VULNERABILITY',
        );
        check(
          typeof PkgName === 'string' && /^(?:@[a-z\d_.-]+\/)?[a-z\d_.+-]+$/i.test(PkgName),
          'VULNERABILITY_PACKAGE',
        );
        check(
          typeof InstalledVersion === 'string' && /^\d[a-z\d_.+~-]*$/i.test(InstalledVersion),
          'VULNERABILITY_VERSION',
        );
        counts[/** @type {keyof typeof counts} */ (Severity)]++;
        const pkg = component(PkgName, InstalledVersion);
        const key = VulnerabilityID + ':' + pkg;
        const reviewBy = decisions.get(key);
        const reviewed =
          Severity === 'MEDIUM' &&
          nodePackages.has(pkg) &&
          required.includes(pkg) &&
          reviewBy !== undefined &&
          today <= reviewBy &&
          decisions.delete(key);
        findings.push({
          severity: Severity,
          id: VulnerabilityID,
          package: PkgName,
          version: InstalledVersion,
          reviewed,
        });
      }
    }
  }
  check(apk.size && packages.length && image.packages.length, 'INVENTORY');
  const scannedApk = [...apk].map((key) => key.replace('@', '-')).sort();
  check(
    image.apk.length === scannedApk.length && [...image.apk].sort().every((pkg, i) => pkg === scannedApk[i]),
    'APK',
  );
  const bom = parseReport(sbom);
  const root = record(record(bom.metadata).component);
  check(bom.bomFormat === 'CycloneDX' && root.type === 'container', 'SBOM');
  const ids = rows(root.properties).filter((p) => p.name === 'aquasecurity:trivy:ImageID');
  check(ids.length === 1 && ids[0].value === image.configId, 'SBOM_ID');
  const components = rows(bom.components);
  const names = [];
  for (const c of components) {
    if (c.type === 'library')
      names.push(component(c.group ? String(c.group) + '/' + String(c.name) : c.name, c.version));
  }
  check(
    components.some((c) => c.type === 'operating-system' && c.name === 'alpine'),
    'SBOM_OS',
  );
  // Trivy merges some identical example manifests. Require every installed package and
  // every distinct auxiliary name/version, and never permit more copies than physically exist.
  const auxiliary = image.auxiliary.map((p) => component(p.name, p.version));
  /** @param {string[]} actual @param {string[]} mandatory @param {string} code */
  function compare(actual, mandatory, code) {
    const remaining = new Map();
    for (const key of actual) remaining.set(key, (remaining.get(key) ?? 0) + 1);
    for (const key of mandatory) {
      check(remaining.get(key) > 0, code);
      remaining.set(key, remaining.get(key) - 1);
    }
    for (const key of new Set(auxiliary)) check(remaining.get(key) > 0, code);
    for (const key of auxiliary) if (remaining.get(key)) remaining.set(key, remaining.get(key) - 1);
    check(
      [...remaining.values()].every((count) => count === 0),
      code,
    );
  }
  compare(packages, required, 'PACKAGE');
  compare(names, [...required, ...apk], 'SBOM_PACKAGE');
  // Image findings require an explicit review. An npm path decision never waives
  // a result from a different feed or an operating-system vulnerability.
  return {
    osPackages: apk.size,
    nodePackages: image.packages.length,
    auxiliaryManifests: image.auxiliary.length,
    components: components.length,
    counts,
    findings,
    staleDecisions: decisions.size,
    blocked: decisions.size > 0 || findings.some((finding) => !finding.reviewed),
  };
}

/** @typedef {{imageId:string,configId:string,blocked:boolean}} ScanResult */
/** @param {Map<string,ScanResult>} scans */
function validatePair(scans) {
  const backend = scans.get('backend');
  const auth = scans.get('auth');
  check(
    scans.size === 2 && auth && backend && auth.imageId !== backend.imageId && auth.configId !== backend.configId,
    'PAIR',
  );
  check(!auth.blocked && !backend.blocked, 'FINDINGS');
}

/** @param {string} file */
async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** @param {NodeJS.ProcessEnv} source */
function dockerEnvironment(source) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const key of [
    'PATH',
    'SystemRoot',
    'USERPROFILE',
    'HOME',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'LOCALAPPDATA',
    'APPDATA',
    'XDG_RUNTIME_DIR',
  ]) {
    if (source[key]) env[key] = source[key];
  }
  return env;
}

/** Wait for stdio close, even on cancellation. Never emit stderr, stdout on failures, or raw spawn errors.
 * @param {string[]} args @param {string} cwd @param {number} timeout @param {AbortSignal} [signal] @param {string} [binary]
 * @returns {Promise<string>}
 */
function docker(args, cwd, timeout, signal, binary = 'docker') {
  return new Promise((resolve, reject) => {
    check(!signal?.aborted, 'CANCELLED');
    const child = spawn(binary, args, {
      cwd,
      env: dockerEnvironment(process.env),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let failed = false;
    const stop = () => {
      failed = true;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(stop, timeout);
    signal?.addEventListener('abort', stop, { once: true });
    child.once('error', () => {
      failed = true;
    });
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > 96 * 1024 * 1024) stop();
      else chunks.push(chunk);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (failed || code !== 0 || signal?.aborted) reject(new Error('IMAGE_SECURITY_COMMAND'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    if (signal?.aborted) stop();
  });
}

/** @param {string|undefined} dir */
function evidenceDirectory(dir) {
  if (!dir) return;
  check(!process.env.CI && !process.env.GITHUB_ACTIONS && path.isAbsolute(dir), 'EVIDENCE');
  const resolved = path.resolve(fs.realpathSync(path.dirname(dir)), path.basename(dir));
  const relative = path.relative(fs.realpathSync(ROOT), resolved);
  check(relative.startsWith('..' + path.sep) || path.isAbsolute(relative), 'EVIDENCE');
  fs.mkdirSync(resolved, { mode: 0o700 });
  return resolved;
}

/** @param {AbortSignal} [signal] */
async function prepareImageSecurity(signal) {
  const ledger = JSON.parse(fs.readFileSync(path.join(__dirname, 'image-risks.json'), 'utf8'));
  const evidence = evidenceDirectory(process.env.M5_SBOM_DIRECTORY);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'template-trivy-'));
  const cache = path.join(dir, 'cache');
  const config = path.join(dir, 'config');
  const database = path.join(cache, 'db', 'trivy.db');
  const metadata = path.join(cache, 'db', 'metadata.json');
  /** @type {Map<string,ScanResult>} */
  const scans = new Map();
  const close = async () => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  try {
    fs.mkdirSync(cache, { mode: 0o700 });
    fs.mkdirSync(config, { mode: 0o700 });
    // Resolve only the local transport. An empty Docker config excludes proxy
    // credentials and implicit environment injection from the user's profile.
    const host = (
      await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], dir, 20000, signal)
    ).trim();
    check(/^(?:unix|npipe):\/\/\//.test(host), 'ENDPOINT');
    const cli = ['--host', host, '--config', config];
    const revision = (
      await docker(
        [
          ...cli,
          'image',
          'inspect',
          '--format',
          '{{index .Config.Labels "org.opencontainers.image.revision"}}',
          TRIVY_IMAGE,
        ],
        dir,
        20000,
        signal,
      )
    ).trim();
    check(revision === '4443afacf0ed5869ea54462418ba06d9aaecdc0d', 'TOOL');
    /** @param {string[]} args @param {string} [archive] @param {AbortSignal} [abort] */
    async function trivy(args, archive, abort = signal) {
      const id = randomUUID();
      const name = 'template-trivy-' + id;
      const bind = 'type=bind,source=';
      const flags = [
        'run',
        '--rm',
        '--pull=never',
        '--name',
        name,
        '--label',
        OWNER + '=' + id,
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--read-only',
        '--tmpfs',
        '/tmp:rw,noexec,nosuid,size=2g',
        '--workdir',
        '/tmp',
        '--user',
        (process.getuid?.() ?? 0) + ':' + (process.getgid?.() ?? 0),
        '--mount',
        bind + cache + ',target=/cache' + (archive ? ',readonly' : ''),
      ];
      if (archive) flags.push('--network=none', '--mount', bind + archive + ',target=/input.tar,readonly');
      try {
        return await docker(
          [
            ...cli,
            ...flags,
            TRIVY_IMAGE,
            'image',
            '--cache-dir',
            '/cache',
            '--no-progress',
            '--skip-version-check',
            '--disable-telemetry',
            '--timeout',
            '5m',
            ...args,
          ],
          dir,
          330000,
          abort,
        );
      } catch {
        // A killed client can leave a daemon-side process. Select just our random, labelled container by ID.
        try {
          const orphan = (
            await docker(
              [
                ...cli,
                'container',
                'ls',
                '--all',
                '--quiet',
                '--no-trunc',
                '--filter',
                'name=^/' + name + '$',
                '--filter',
                'label=' + OWNER + '=' + id,
              ],
              dir,
              15000,
            )
          ).trim();
          if (orphan) {
            check(/^[0-9a-f]{64}$/.test(orphan), 'CLEANUP');
            await docker([...cli, 'container', 'rm', '--force', orphan], dir, 30000);
          }
        } catch {
          console.error('IMAGE_SECURITY_CLEANUP');
        }
        throw new Error(archive ? 'IMAGE_SECURITY_SCAN' : 'IMAGE_SECURITY_UPDATE');
      }
    }

    await trivy(['--download-db-only']);
    const dbUpdated = validateDatabase(fs.readFileSync(metadata, 'utf8'));
    check(fs.statSync(database).size > 0, 'DATABASE');
    const dbSha256 = await hashFile(database);
    const commit = gitHead();
    fs.writeFileSync(path.join(cache, 'empty-ignore'), '', { flag: 'wx', mode: 0o600 });
    return {
      close,
      /** @param {Scan} image */
      async scanImage(image) {
        const { role, imageId, archivePath } = image;
        check((role === 'backend' || role === 'auth') && !scans.has(role) && imageHash.test(imageId), 'ROLE');
        check(path.isAbsolute(archivePath) && fs.lstatSync(archivePath).isFile(), 'ARCHIVE');
        const archiveSha256 = await hashFile(archivePath);
        const configId =
          image.configId ??
          (await archiveConfig(imageId, image.platform, (entry) =>
            docker(['-xOf', archivePath, entry], dir, 30000, image.signal, 'tar'),
          ));
        const common = [
          '--input',
          '/input.tar',
          '--offline-scan',
          '--skip-db-update',
          '--skip-java-db-update',
          '--cache-backend',
          'memory',
          '--ignorefile',
          '/cache/empty-ignore',
          '--pkg-types',
          'os,library',
        ];
        const json = await trivy(
          [...common, '--scanners', 'vuln', '--list-all-pkgs', '--format', 'json'],
          archivePath,
          image.signal,
        );
        const sbom = await trivy([...common, '--format', 'cyclonedx'], archivePath, image.signal);
        check((await hashFile(archivePath)) === archiveSha256, 'ARCHIVE_CHANGED');
        const result = validateReports({ ...image, configId }, json, sbom, ledger);
        const sbomSha256 = createHash('sha256').update(sbom).digest('hex');
        scans.set(role, { imageId, configId, blocked: result.blocked });
        if (evidence) fs.writeFileSync(path.join(evidence, role + '.cdx.json'), sbom, { flag: 'wx', mode: 0o600 });
        console.log(
          JSON.stringify({
            role,
            imageId,
            configId,
            manifestDigest: image.manifestDigest,
            commit,
            platform: image.platform,
            archiveSha256,
            sbomSha256,
            trivy: '0.77.0',
            dbUpdated,
            dbSha256,
            ...result,
          }),
        );
      },
      async verifyPair() {
        validatePair(scans);
        check(
          validateDatabase(fs.readFileSync(metadata, 'utf8')) === dbUpdated && (await hashFile(database)) === dbSha256,
          'DATABASE_CHANGED',
        );
      },
    };
  } catch (error) {
    await close().catch(() => console.error('IMAGE_SECURITY_CLEANUP'));
    throw error;
  }
}

function gitHead() {
  const commit = require('node:child_process')
    .execFileSync(
      'git',
      ['-c', 'safe.directory=' + ROOT.replaceAll('\\', '/'), '--no-optional-locks', 'rev-parse', 'HEAD'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    )
    .trim();
  check(/^[0-9a-f]{40}$/.test(commit), 'COMMIT');
  return commit;
}

module.exports = {
  archiveConfig,
  TRIVY_IMAGE,
  prepareImageSecurity,
  validateReports,
  validateDatabase,
  validatePair,
  dockerEnvironment,
  docker,
};
