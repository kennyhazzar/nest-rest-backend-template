// @ts-check
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const imageRisks = require('./image-risks.json');
const { evaluateAudits, validateAudit, ancestorEdges } = require('./dependency-audit.cjs');
const {
  archiveConfig,
  validateReports,
  validateDatabase,
  validatePair,
  dockerEnvironment,
  docker,
  TRIVY_IMAGE,
} = require('./image-security.cjs');

const marker = 'private-fixture-marker';
const id = 'GHSA-1111-2222-3333';
const version = '1.2.3';

test('capped pnpm routes also include every ancestor in the scoped graph, including cycles', () => {
  const lock = {
    importers: { '.': { dependencies: { a: { version: '1' } }, devDependencies: { b: { version: '1' } } } },
    snapshots: {
      'a@1': { dependencies: { fixture: version } },
      'b@1': { optionalDependencies: { other: 'fixture@' + version } },
      'fixture@1.2.3': { dependencies: { a: '1' } },
    },
  };
  const target = 'fixture@' + version;
  const full = ancestorEdges(lock, 'full', target);
  const prod = ancestorEdges(lock, 'prod', target);
  assert.equal(full.length, 5);
  assert.equal(prod.length, 3);
  const changed = structuredClone(lock);
  Object.assign(changed.importers['.'].dependencies, { b: { version: '1' } });
  assert.notDeepEqual(ancestorEdges(changed, 'prod', target), prod);
  assert.throws(() => ancestorEdges(lock, 'full', 'missing@1'));
});
const direct = '.>fixture';
const indirect = '.>@app/indirect>fixture';
const today = '2027-01-15';
const fingerprint = createHash('sha256')
  .update(JSON.stringify([indirect, direct]))
  .digest('hex');
const decision = { id, package: 'fixture', version, severity: 'moderate', full: fingerprint, prod: fingerprint };
const ledger = [{ reason: 'Tested specific paths', reviewBy: today, findings: [decision] }];

/** @param {'full'|'prod'} scope */
function report(scope, severity = 'moderate', paths = [direct, indirect, direct]) {
  return {
    advisories: {
      1: {
        id: 1,
        github_advisory_id: id,
        module_name: 'fixture',
        severity,
        findings: [{ version, paths }],
        overview: marker,
      },
    },
    metadata: {
      dependencies: 2,
      devDependencies: scope === 'full' ? 1 : 0,
      optionalDependencies: 0,
      totalDependencies: scope === 'full' ? 3 : 2,
      vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, [severity]: 1 },
    },
  };
}

/** @param {unknown} data */
function run(data, status = 1) {
  return { status, stdout: JSON.stringify(data) };
}

/** @param {'full'|'prod'} scope */
function clean(scope) {
  const { metadata } = report(scope);
  metadata.vulnerabilities.moderate = 0;
  return run({ advisories: {}, metadata }, 0);
}

/** @param {'full'|'prod'} scope */
function known(scope) {
  return run(report(scope));
}

function output(line = '') {
  assert(!line.includes(marker));
}

test('a clean audit requires real full and production graphs, empty findings and exit zero', () => {
  assert.equal(evaluateAudits(clean, [], output, today), true);
  assert.throws(() => validateAudit('full', clean('prod')));
  assert.throws(() => validateAudit('prod', clean('full')));
  for (const sample of [
    run({}),
    { ...known('full'), status: null },
    run(report('full'), 0),
    { ...clean('full'), status: 1 },
    run({ error: marker }, 1),
  ]) {
    assert.throws(() => validateAudit('full', sample));
  }
  const inconsistent = report('full');
  inconsistent.metadata.vulnerabilities.high = 1;
  assert.throws(() => validateAudit('full', run(inconsistent)));
});

test('both audits run after a registry or payload failure, with no free text in logs', () => {
  for (const raw of ['', marker, '{', 'null', '[]']) {
    const scopes = [];
    assert.equal(
      evaluateAudits(
        (scope) => {
          scopes.push(scope);
          return scope === 'full' ? { status: 1, stdout: raw } : clean(scope);
        },
        [],
        output,
        today,
      ),
      false,
    );
    assert.deepEqual(scopes, ['full', 'prod']);
  }
});

test('accepted identities bind to unique sorted paths, scope, version and review deadline', () => {
  assert.equal(evaluateAudits(known, ledger, output, today), true);
  assert.equal(
    evaluateAudits((s) => run(report(s, 'moderate', [indirect, direct])), ledger, output, today),
    true,
  );
  assert.equal(
    evaluateAudits((s) => run(report(s, 'moderate', [direct])), ledger, output, today),
    false,
  );
  assert.equal(
    evaluateAudits((s) => (s === 'prod' ? clean(s) : known(s)), ledger, output, today),
    false,
  );
  assert.equal(evaluateAudits(known, ledger, output, '2027-01-16'), false);
  assert.equal(evaluateAudits(clean, ledger, output, today), false);
  assert.equal(evaluateAudits(known, [], output, today), false);
  for (const change of [
    { prod: undefined },
    { version: '1.2.4' },
    { id: 'GHSA-1111-2222-3334' },
    { package: 'other' },
  ]) {
    assert.equal(
      evaluateAudits(known, [{ ...ledger[0], findings: [{ ...decision, ...change }] }], output, today),
      false,
    );
  }
  const extra = report('prod');
  extra.advisories[1].findings.push({ version: '1.3.0', paths: [direct] });
  assert.equal(
    evaluateAudits((s) => (s === 'prod' ? run(extra) : known(s)), ledger, output, today),
    false,
  );
});

test('new Low/Moderate and all High/Critical fail, including a proposed High exception', () => {
  for (const severity of ['low', 'moderate', 'high', 'critical']) {
    assert.equal(
      evaluateAudits((s) => run(report(s, severity)), [], output, today),
      false,
    );
    if (severity === 'high' || severity === 'critical') {
      const invalid = [{ ...ledger[0], findings: [{ ...decision, severity }] }];
      assert.equal(
        evaluateAudits((s) => run(report(s, severity)), invalid, output, today),
        false,
      );
    }
  }
});

const now = Date.parse('2027-01-15T12:00:00Z');
const db = { Version: 2, UpdatedAt: '2027-01-15T10:00:00Z', NextUpdate: '2027-01-15T16:00:00Z' };
test('scanner has an immutable digest and requires fresh, valid database metadata', () => {
  assert.match(TRIVY_IMAGE, /^aquasec\/trivy:\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/);
  assert.equal(validateDatabase(JSON.stringify(db), now), '2027-01-15T10:00:00.000Z');
  for (const patch of [
    { Version: 1 },
    { UpdatedAt: '2027-01-14T10:00:00Z' },
    { UpdatedAt: '2027-01-15T13:00:00Z' },
    { NextUpdate: db.UpdatedAt },
  ]) {
    assert.throws(() => validateDatabase(JSON.stringify({ ...db, ...patch }), now));
  }
  assert.throws(() => validateDatabase(marker, now), { message: 'IMAGE_SECURITY_JSON' });
});

const imageId = 'sha256:' + '1'.repeat(64);
const authId = 'sha256:' + '2'.repeat(64);
/** @type {Parameters<typeof validateReports>[0]} */
const image = {
  role: 'backend',
  imageId,
  configId: imageId,
  manifestDigest: 'sha256:' + '3'.repeat(64),
  auxiliary: [],
  packages: [{ name: '@app/fixture', version }],
  platform: 'linux/amd64',
  apk: ['musl-1.2.0-r0'],
};
const os = { Class: 'os-pkgs', Type: 'alpine', Packages: [{ Name: 'musl', Version: '1.2.0-r0' }] };
const node = { Class: 'lang-pkgs', Type: 'node-pkg', Packages: [{ Name: '@app/fixture', Version: version }] };
const scan = {
  SchemaVersion: 2,
  ArtifactType: 'container_image',
  Metadata: { ImageID: imageId, OS: { Family: 'alpine' }, ImageConfig: { os: 'linux', architecture: 'amd64' } },
  Results: [os, node],
};
const sbom = {
  bomFormat: 'CycloneDX',
  metadata: { component: { type: 'container', properties: [{ name: 'aquasecurity:trivy:ImageID', value: imageId }] } },
  components: [
    { type: 'operating-system', name: 'alpine' },
    { type: 'library', name: 'musl', version: '1.2.0-r0' },
    { type: 'library', group: '@app', name: 'fixture', version },
  ],
};
const json = JSON.stringify(scan);
const bom = JSON.stringify(sbom);

test('OCI descriptor chain must identify exactly one matching, unmodified config', async () => {
  const contents = new Map();
  /** @param {unknown} data */
  function store(data) {
    const raw = JSON.stringify(data);
    const hash = createHash('sha256').update(raw).digest('hex');
    contents.set('blobs/sha256/' + hash, raw);
    return 'sha256:' + hash;
  }
  /** @param {string} entry */
  const read = async (entry) => contents.get(entry);
  const platform = { os: 'linux', architecture: 'amd64' };
  const digest = store(platform);
  const manifest = store({ config: { digest } });
  const entry = { platform, digest: manifest };
  const index = store({ manifests: [entry, { platform: { os: 'unknown', architecture: 'unknown' } }] });
  assert.equal(await archiveConfig(manifest, image.platform, read), digest);
  assert.equal(await archiveConfig(index, image.platform, read), digest);
  await assert.rejects(archiveConfig(index, 'linux/arm64', read), /DESCRIPTOR_PLATFORM/);
  await assert.rejects(
    archiveConfig(store({ manifests: [entry, entry] }), image.platform, read),
    /DESCRIPTOR_PLATFORM/,
  );
  await assert.rejects(archiveConfig('../escape', image.platform, read), /DESCRIPTOR/);
  contents.set('blobs/sha256/' + digest.slice(7), '{}');
  await assert.rejects(archiveConfig(index, image.platform, read), /DESCRIPTOR_HASH/);
});

test('both SBOM and vulnerability inventory must include the same image, OS and physical packages', () => {
  const result = validateReports(image, json, bom);
  assert.equal(result.blocked, false);
  assert.equal(result.osPackages, 1);
  assert.equal(result.nodePackages, 1);
  validateReports({ ...image, imageId: image.manifestDigest }, json, bom);
  assert.throws(() => validateReports({ ...image, imageId: authId }, json, bom), /_ID/);
  assert.throws(() => validateReports({ ...image, configId: authId }, json, bom), /_ID/);
  const extra = { Name: 'benchmark', Version: '1.0.0' };
  const extraScan = JSON.stringify({ ...scan, Results: [os, { ...node, Packages: [...node.Packages, extra] }] });
  const extraBom = JSON.stringify({
    ...sbom,
    components: [...sbom.components, { type: 'library', name: extra.Name, version: extra.Version }],
  });
  assert.throws(() => validateReports(image, extraScan, extraBom), /PACKAGE/);
  assert.throws(() => validateReports(image, json, extraBom), /SBOM_PACKAGE/);
  const auxiliary = [{ name: extra.Name, version: extra.Version }];
  validateReports({ ...image, auxiliary }, extraScan, extraBom);
  validateReports({ ...image, auxiliary: [...auxiliary, ...auxiliary] }, extraScan, extraBom);
  assert.throws(() => validateReports({ ...image, auxiliary }, json, bom), /PACKAGE/);
  assert.throws(
    () => validateReports({ ...image, packages: [...image.packages, ...image.packages] }, json, bom),
    /PACKAGE/,
  );
  for (const raw of [
    marker,
    '',
    '{}',
    JSON.stringify({ ...sbom, components: [] }),
    bom.replace(imageId, authId),
    bom.replace('musl', 'other'),
    bom.replace('fixture', 'other'),
    bom.replace('alpine', 'other'),
  ]) {
    assert.throws(() => validateReports(image, json, raw));
  }
  for (const raw of [
    marker,
    '',
    '{}',
    JSON.stringify({ ...scan, Results: [node] }),
    JSON.stringify({ ...scan, Results: [os] }),
    json.replace(imageId, authId),
    json.replace('amd64', 'arm64'),
    json.replace('fixture', 'other'),
  ]) {
    assert.throws(() => validateReports(image, raw, bom));
  }
  assert.throws(() => validateReports({ ...image, platform: 'linux/arm64' }, json, bom), /PLATFORM/);
  validateReports({ ...image, platform: 'linux/arm64' }, json.replace('amd64', 'arm64'), bom);
  assert.throws(() => validateReports({ ...image, packages: [] }, json, bom), /INVENTORY/);
  for (const apk of [[], ['musl-1.2.0-r0', 'extra-1.0'], ['musl-1.2.0-r1']]) {
    assert.throws(() => validateReports({ ...image, apk }, json, bom), /APK/);
  }
});

test('one image never satisfies the pair and findings are counted even outside the primary targets', () => {
  const scans = new Map([['backend', { imageId, configId: imageId, blocked: false }]]);
  assert.throws(() => validatePair(scans), /PAIR/);
  scans.set('auth', { imageId, configId: authId, blocked: false });
  assert.throws(() => validatePair(scans), /PAIR/);
  scans.set('auth', { imageId: authId, configId: imageId, blocked: false });
  assert.throws(() => validatePair(scans), /PAIR/);
  scans.set('auth', { imageId: authId, configId: authId, blocked: false });
  validatePair(scans);
  for (const Severity of ['HIGH', 'CRITICAL', 'UNKNOWN', 'LOW', 'MEDIUM']) {
    const results = [
      os,
      node,
      {
        Class: 'lang-pkgs',
        Type: 'other',
        Vulnerabilities: [
          { VulnerabilityID: id, Severity, Title: marker, PkgName: '@app/fixture', InstalledVersion: version },
        ],
      },
    ];
    const finding = validateReports(image, JSON.stringify({ ...scan, Results: results }), bom);
    assert.deepEqual(finding.findings, [{ severity: Severity, id, package: '@app/fixture', version, reviewed: false }]);
    output(JSON.stringify(finding));
    scans.set('backend', { imageId, configId: imageId, blocked: finding.blocked });
    assert.throws(() => validatePair(scans), /FINDINGS/);
  }
  for (const Vulnerabilities of [
    'broken',
    [{}],
    [{ Severity: 'unknown', VulnerabilityID: id }],
    [{ Severity: 'LOW', VulnerabilityID: marker, PkgName: 'x', InstalledVersion: version }],
  ]) {
    const raw = JSON.stringify({ ...scan, Results: [os, { ...node, Vulnerabilities }] });
    assert.throws(() => validateReports(image, raw, bom));
  }
});

const risk = { id: 'CVE-2026-123456', package: '@app/fixture', version };
const imageDecision = {
  reason: 'Reviewed fixture usage',
  reviewBy: '2027-01-31',
  roles: ['backend'],
  platform: 'linux/amd64',
  severity: 'MEDIUM',
  findings: [risk],
};

/** @param {typeof risk} entry */
function vulnerability(entry) {
  return { VulnerabilityID: entry.id, PkgName: entry.package, InstalledVersion: entry.version, Severity: 'MEDIUM' };
}
const medium = vulnerability(risk);

/** @param {(typeof medium)[]} Vulnerabilities */
function nodeReport(Vulnerabilities, Packages = node.Packages) {
  return JSON.stringify({ ...scan, Results: [os, { ...node, Packages, Vulnerabilities }] });
}

/** @param {{blocked:boolean, findings:{reviewed:boolean}[]}} result */
function assertUnreviewed(result) {
  assert.equal(result.blocked, true);
  assert.equal(result.findings[0].reviewed, false);
}

test('one image decision covers one exact Node finding through its UTC review date', () => {
  const approvals = [imageDecision];
  const raw = nodeReport([medium]);
  const reviewed = validateReports(image, raw, bom, approvals, '2027-01-31');
  assert.equal(reviewed.blocked, false);
  assert.equal(reviewed.staleDecisions, 0);
  assert.equal(reviewed.counts.MEDIUM, 1);
  assert.deepEqual(reviewed.findings, [{ ...risk, severity: 'MEDIUM', reviewed: true }]);
  assertUnreviewed(validateReports(image, raw, bom, approvals, '2027-02-01'));
  assertUnreviewed(validateReports(image, raw, bom));
  const duplicate = validateReports(image, nodeReport([medium, medium]), bom, approvals, today);
  assert.equal(duplicate.blocked, true);
  assert.equal(duplicate.counts.MEDIUM, 2);
  assert.equal(duplicate.findings.filter((finding) => finding.reviewed).length, 1);
  const stale = validateReports(image, json, bom, approvals, today);
  assert.equal(stale.blocked, true);
  assert.equal(stale.staleDecisions, 1);

  assertUnreviewed(validateReports({ ...image, role: 'auth' }, raw, bom, approvals, today));
  const arm = { ...image, platform: 'linux/arm64' };
  const armReport = raw.replace('amd64', 'arm64');
  assertUnreviewed(validateReports(arm, armReport, bom, approvals, today));
  const both = [...approvals, { ...imageDecision, platform: arm.platform }];
  assert.equal(validateReports(arm, armReport, bom, both, today).blocked, false);
  for (const change of [{ id: 'CVE-2026-123457' }, { package: '@app/other' }, { version: '1.2.4' }]) {
    const changed = [{ ...imageDecision, findings: [{ ...risk, ...change }] }];
    assertUnreviewed(validateReports(image, raw, bom, changed, today));
  }
  for (const Severity of ['LOW', 'HIGH', 'CRITICAL', 'UNKNOWN']) {
    assertUnreviewed(validateReports(image, nodeReport([{ ...medium, Severity }]), bom, approvals, today));
  }
});

test('a Node decision requires the affected package in the same Node target and the installed inventory', () => {
  const Vulnerabilities = [medium];
  for (const Results of [
    [{ ...os, Vulnerabilities }, node],
    [os, node, { ...node, Type: 'other', Vulnerabilities }],
    [os, node, { ...node, Class: 'other', Vulnerabilities }],
  ]) {
    assertUnreviewed(validateReports(image, JSON.stringify({ ...scan, Results }), bom, [imageDecision], today));
  }
  const other = { name: risk.package, version: '1.2.4' };
  const otherNode = { ...node, Packages: [{ Name: other.name, Version: other.version }] };
  const extraBom = JSON.stringify({ ...sbom, components: [...sbom.components, { type: 'library', ...other }] });
  const wrongTarget = JSON.stringify({ ...scan, Results: [os, node, { ...otherNode, Vulnerabilities }] });
  assertUnreviewed(validateReports({ ...image, auxiliary: [other] }, wrongTarget, extraBom, [imageDecision], today));
  const auxiliaryOnly = { ...image, packages: [other], auxiliary: image.packages };
  const raw = JSON.stringify({ ...scan, Results: [os, { ...node, Vulnerabilities }, otherNode] });
  assertUnreviewed(validateReports(auxiliaryOnly, raw, extraBom, [imageDecision], today));
});

test('malformed, overlapping or overbroad image decisions fail closed', () => {
  for (const change of [
    { reason: ' ' },
    { reviewBy: '2027-02-30' },
    { reviewBy: '2027-1-31' },
    { roles: [] },
    { roles: ['backend', 'backend'] },
    { roles: ['other'] },
    { platform: '*' },
    { severity: 'HIGH' },
    { severity: 'LOW' },
    { findings: [] },
    { findings: [{ ...risk, id: '*' }] },
    { findings: [{ ...risk, package: '*' }] },
    { findings: [{ ...risk, version: '*' }] },
    { findings: [risk, risk] },
  ]) {
    assert.throws(() => validateReports(image, nodeReport([medium]), bom, [{ ...imageDecision, ...change }], today));
  }
  const overlapping = [imageDecision, { ...imageDecision, roles: ['auth', 'backend'] }];
  assert.throws(() => validateReports(image, nodeReport([medium]), bom, overlapping, today));
});

test('both reviewed images require all seven findings, including distinct versions of the same CVE', () => {
  // Keep the observed Trivy input independent of the decisions being tested.
  const risks = [
    { id: 'CVE-2026-137058', package: 'cron-parser', version: '4.9.0' },
    { id: 'CVE-2026-118773', package: 'glob', version: '10.5.0' },
    { id: 'CVE-2026-137201', package: 'semver', version: '7.8.5' },
    ...['9.0.9', '10.2.5'].flatMap((release) => [
      { id: 'CVE-2026-118764', package: 'minimatch', version: release },
      { id: 'CVE-2026-140006', package: 'minimatch', version: release },
    ]),
  ];
  const unique = new Map(risks.map((r) => [r.package + '@' + r.version, { name: r.package, version: r.version }]));
  const packages = [...image.packages, ...unique.values()];
  const Packages = packages.map((p) => ({ Name: p.name, Version: p.version }));
  const components = [...unique.values()].map((p) => ({ type: 'library', ...p }));
  const inventory = JSON.stringify({ ...sbom, components: [...sbom.components, ...components] });
  const findings = risks.map(vulnerability);
  const raw = nodeReport(findings, Packages);
  const missing = nodeReport(findings.slice(1), Packages);
  for (const role of /** @type {const} */ (['backend', 'auth'])) {
    const target = { ...image, role, packages };
    const result = validateReports(target, raw, inventory, imageRisks, '2027-01-31');
    assert.equal(result.counts.MEDIUM, 7);
    assert.equal(result.blocked, false);
    assert.equal(result.staleDecisions, 0);
    const stale = validateReports(target, missing, inventory, imageRisks, today);
    assert.equal(stale.blocked, true);
    assert.equal(stale.staleDecisions, 1);
    const expired = validateReports(target, raw, inventory, imageRisks, '2027-02-01');
    assert.equal(expired.blocked, true);
    assert.equal(
      expired.findings.some((finding) => finding.reviewed),
      false,
    );
  }
});

test('scanner client does not inherit credentials, merge stderr, expose failed output or ignore timeout', async () => {
  assert.deepEqual(
    dockerEnvironment({
      PATH: 'local',
      CONFIG_FILE: marker,
      TRIVY_TOKEN: marker,
      HTTP_PROXY: marker,
      DATABASE_URL: marker,
    }),
    { PATH: 'local' },
  );
  const args = ['-e', 'console.error("' + marker + '");console.log("safe")'];
  assert.equal((await docker(args, __dirname, 10000, undefined, process.execPath)).trim(), 'safe');
  const failure = ['-e', 'console.log("' + marker + '");process.exitCode=1'];
  await assert.rejects(docker(failure, __dirname, 10000, undefined, process.execPath), {
    message: 'IMAGE_SECURITY_COMMAND',
  });
  const wait = ['-e', 'setInterval(()=>{},1000)'];
  await assert.rejects(docker(wait, __dirname, 80, undefined, process.execPath), { message: 'IMAGE_SECURITY_COMMAND' });
  await assert.rejects(docker(wait, __dirname, 10000, AbortSignal.abort(), process.execPath), {
    message: 'IMAGE_SECURITY_CANCELLED',
  });
});
