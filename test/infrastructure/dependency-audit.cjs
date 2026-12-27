// @ts-check
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const scopes = /** @type {const} */ (['full', 'prod']);
const severities = /** @type {const} */ (['info', 'low', 'moderate', 'high', 'critical']);
const ghsa = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/;
const packageName = /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/i;
const version = /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/;

/** @typedef {'full'|'prod'} Scope */
/** @typedef {{scope:Scope, id:string, package:string, version:string, severity:string, paths:number, pathsSha256:string}} Finding */
/** @typedef {{status:number|null, stdout:string}} AuditRun */
/** @typedef {{id:string, package:string, version:string, severity:string, full:string, prod?:string}} Risk */

/** Do not include registry responses, arbitrary strings or command output in errors.
 * @param {unknown} value @returns {asserts value}
 */
function check(value) {
  if (!value) throw new Error('Invalid audit evidence');
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function record(value) {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return /** @type {Record<string, unknown>} */ (value);
}

/** pnpm truncates findings at 100 paths. Bind those decisions to all matching
 * reverse edges too, without enumerating exponentially many paths or loops.
 * @param {unknown} lockfile @param {Scope} scope @param {string} target
 */
function ancestorEdges(lockfile, scope, target) {
  const lock = record(lockfile);
  const snapshots = record(lock.snapshots);
  const importer = record(record(lock.importers)['.']);
  /** @type {Map<string,string[][]>} */
  const parents = new Map();
  const reachable = new Set(['.']);
  for (const parent of reachable) {
    const node = parent === '.' ? importer : record(snapshots[parent]);
    const sections = ['dependencies', 'optionalDependencies'];
    if (parent === '.' && scope === 'full') sections.push('devDependencies');
    for (const section of sections) {
      for (const [alias, value] of Object.entries(record(node[section] ?? {}))) {
        const version = parent === '.' ? record(value).version : value;
        check(typeof version === 'string');
        const key = alias + '@' + version;
        const child = Object.hasOwn(snapshots, key) ? key : version;
        check(Object.hasOwn(snapshots, child));
        reachable.add(child);
        const edges = parents.get(child) ?? [];
        edges.push([parent, section, alias, child]);
        parents.set(child, edges);
      }
    }
  }
  const ancestors = new Set([...reachable].filter((key) => key.split('(')[0] === target));
  check(ancestors.size);
  const result = [];
  for (const key of ancestors) {
    for (const edge of parents.get(key) ?? []) {
      ancestors.add(edge[0]);
      result.push(JSON.stringify(edge));
    }
  }
  return result.sort();
}

/** @param {Scope} scope @param {AuditRun} run */
function validateAudit(scope, run) {
  const report = record(/** @type {unknown} */ (JSON.parse(run.stdout)));
  check(Object.keys(report).sort().join(',') === 'advisories,metadata');
  const metadata = record(report.metadata);
  const counters = record(metadata.vulnerabilities);
  check(Object.keys(counters).length === severities.length);
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'totalDependencies']) {
    const n = metadata[key];
    check(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
  }
  check(metadata.dependencies && metadata.totalDependencies);
  check(scope === 'prod' ? metadata.devDependencies === 0 : metadata.devDependencies);
  const advisories = Object.entries(record(report.advisories));
  check(run.status === (advisories.length ? 1 : 0));
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
  /** @type {Finding[]} */
  const rows = [];
  let lock;
  for (const [number, raw] of advisories) {
    const a = record(raw);
    const { severity, module_name: name, github_advisory_id: id } = a;
    check(/^\d+$/.test(number) && String(a.id) === number);
    check(typeof name === 'string' && packageName.test(name));
    check(typeof id === 'string' && ghsa.test(id));
    check(typeof severity === 'string' && Object.hasOwn(counts, severity));
    counts[/** @type {keyof typeof counts} */ (severity)]++;
    check(Array.isArray(a.findings) && a.findings.length);
    for (const rawFinding of a.findings) {
      const f = record(rawFinding);
      check(typeof f.version === 'string' && version.test(f.version));
      check(Array.isArray(f.paths) && f.paths.length);
      const paths = [...new Set(f.paths)].sort();
      for (const entry of paths) {
        check(typeof entry === 'string' && entry.startsWith('.>') && entry.endsWith('>' + name));
        check(
          entry
            .slice(2)
            .split('>')
            .every((segment) => packageName.test(segment)),
        );
      }
      let digestInput = JSON.stringify(paths);
      if (f.paths.length >= 100) {
        lock ??= require('js-yaml').load(readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8'));
        digestInput = JSON.stringify([paths, ancestorEdges(lock, scope, name + '@' + f.version)]);
      }
      rows.push({
        scope,
        id,
        package: name,
        version: f.version,
        severity,
        paths: paths.length,
        pathsSha256: createHash('sha256').update(digestInput).digest('hex'),
      });
    }
  }
  check(severities.every((level) => counters[level] === counts[level]));
  return { counts, rows };
}

/** @param {Pick<Finding,'scope'|'id'|'package'|'version'|'severity'|'pathsSha256'>} row */
function identity(row) {
  return [row.scope, row.id, row.package, row.version, row.severity, row.pathsSha256].join(':');
}

/** @param {unknown} ledger @param {string} today */
function reviewedPaths(ledger, today) {
  const approved = new Set();
  check(Array.isArray(ledger));
  for (const raw of ledger) {
    const decision = record(raw);
    check(typeof decision.reason === 'string' && decision.reason.trim());
    const date = decision.reviewBy;
    check(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date));
    check(new Date(date).toISOString().slice(0, 10) === date && today <= date);
    check(Array.isArray(decision.findings) && decision.findings.length);
    for (const finding of decision.findings) {
      const { id, package: name, severity, version: release, full, prod } = /** @type {Risk} */ (record(finding));
      check(typeof id === 'string' && ghsa.test(id) && typeof name === 'string' && packageName.test(name));
      check(typeof release === 'string' && version.test(release));
      check(severity === 'moderate' || severity === 'low');
      for (const scope of scopes) {
        if (scope === 'prod' && prod === undefined) continue;
        const pathsSha256 = scope === 'prod' ? prod : full;
        check(typeof pathsSha256 === 'string' && /^[a-f0-9]{64}$/.test(pathsSha256));
        const key = identity({ scope, id, package: name, version: release, severity, pathsSha256 });
        check(!approved.has(key));
        approved.add(key);
      }
    }
  }
  return approved;
}

/** @param {(scope:Scope)=>AuditRun} audit @param {unknown} ledger
 * @param {(data:string)=>void} log @param {string} [today]
 */
function evaluateAudits(audit, ledger, log, today = new Date().toISOString().slice(0, 10)) {
  let passed = true;
  let approved = new Set();
  try {
    approved = reviewedPaths(ledger, today);
  } catch {
    log('Security decisions missing, invalid or expired');
    passed = false;
  }
  for (const scope of scopes) {
    try {
      const { counts, rows } = validateAudit(scope, audit(scope));
      log(JSON.stringify({ scope, counts }));
      for (const row of rows) {
        const reviewed = approved.delete(identity(row));
        if (!reviewed) passed = false;
        log(JSON.stringify({ ...row, reviewed }));
      }
    } catch {
      passed = false;
      log(scope + ' audit failed or returned invalid data');
    }
  }
  if (approved.size) log('Stale decisions: ' + approved.size);
  return passed && approved.size === 0;
}

function main() {
  const pnpm = process.env.npm_execpath;
  check(pnpm && path.isAbsolute(pnpm));
  /** @param {string[]} args */
  function run(args) {
    const result = spawnSync(process.execPath, [String(pnpm), ...args], {
      cwd: root,
      timeout: 180_000,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    check(!result.error && !result.signal);
    return { status: result.status, stdout: result.stdout };
  }
  const manager = require('../../package.json').packageManager;
  const actual = run(['--version']);
  check(actual.status === 0 && manager.startsWith('pnpm@' + actual.stdout.trim() + '+sha512.'));
  const ledger = JSON.parse(readFileSync(path.join(__dirname, 'security-risks.json'), 'utf8'));
  return evaluateAudits(
    (scope) =>
      run(['audit', ...(scope === 'prod' ? ['--prod'] : []), '--json', '--registry=https://registry.npmjs.org']),
    ledger,
    console.log,
  );
}

if (require.main === module) {
  try {
    if (!main()) process.exitCode = 1;
  } catch {
    console.error('Cannot verify pinned pnpm or security policy');
    process.exitCode = 1;
  }
}

module.exports = { evaluateAudits, validateAudit, ancestorEdges };
