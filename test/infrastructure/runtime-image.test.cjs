// @ts-check
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { OWNER, OWNER_LABEL, RUN_LABEL, NONCE_LABEL } = require('./ownership.cjs');
const { buildDigests, verifyIdentity, verifyPackages } = require('./runtime-image.cjs');

const first = 'sha256:' + '1'.repeat(64);
const other = 'sha256:' + '2'.repeat(64);
const metadata = { 'containerimage.config.digest': first, 'containerimage.digest': other };
const digests = buildDigests(JSON.stringify(metadata));
const pending = { tag: 'local:example', runId: 'local-example', hash: 'test-proof' };
const expected = { ...pending, id: first, digests };
const labels = { [OWNER_LABEL]: OWNER, [RUN_LABEL]: expected.runId, [NONCE_LABEL]: expected.hash };
const info = {
  Id: first,
  Os: 'linux',
  Architecture: 'amd64',
  Size: 1,
  Config: { Labels: labels, User: 'node', Cmd: [], Entrypoint: [], Env: [] },
};

test('BuildKit identifies the image by digest even if the exporter omits its config digest', () => {
  assert.deepEqual(buildDigests(JSON.stringify({ ...metadata, provenance: 'private' })), {
    configId: first,
    manifestDigest: other,
  });
  for (const key of Object.keys(metadata)) {
    for (const value of [undefined, null, [first], first.slice(0, -1), other + '0', other.toUpperCase()]) {
      if (key === 'containerimage.config.digest' && value === undefined) {
        const indexOnly = buildDigests(JSON.stringify({ 'containerimage.digest': other }));
        verifyIdentity({ ...pending, digests: indexOnly }, { ...info, Id: other });
        assert.throws(() => verifyIdentity({ ...pending, digests: indexOnly }, info), /BuildKit/);
      } else assert.throws(() => buildDigests(JSON.stringify({ ...metadata, [key]: value })), /BuildKit/);
    }
  }
});

test('Docker may identify either the config or OCI index, then the ID is pinned to the running container', () => {
  const built = { ...pending, digests };
  verifyIdentity(built, info);
  verifyIdentity(built, { ...info, Id: other });
  verifyIdentity({ ...built, id: other }, { ...info, Id: other }, other);
  assert.throws(() => verifyIdentity(built, { ...info, Id: 'sha256:' + '3'.repeat(64) }), /BuildKit/);
  assert.throws(() => verifyIdentity({ ...built, id: other }, { ...info, Id: other }, first), /container image/);
  assert.throws(() => verifyIdentity(expected, { ...info, Id: other }, other), /ID mismatch/);
});

test('only cleanup may inspect a still-owned tag left by an interrupted build without metadata', () => {
  assert.throws(() => verifyIdentity(pending, info), /BuildKit/);
  verifyIdentity(pending, info, undefined, 'cleanup');
  assert.throws(() => verifyIdentity(pending, info, first, 'cleanup'), /BuildKit/);
  assert.throws(() => verifyIdentity({ ...pending, id: first }, info, undefined, 'cleanup'), /BuildKit/);
  assert.throws(() => verifyIdentity({ ...pending, runId: 'foreign' }, info, undefined, 'cleanup'), /ownership/);
});

test('only the built and owned image may be scanned or cleaned', () => {
  verifyIdentity(expected, info, first);
  assert.throws(() => verifyIdentity(expected, info, other), /container image/);
  assert.throws(() => verifyIdentity(expected, { ...info, Id: other }), /ID mismatch/);
  for (const key of [OWNER_LABEL, RUN_LABEL, NONCE_LABEL]) {
    const changed = { ...info.Config, Labels: { ...labels, [key]: 'unrelated' } };
    assert.throws(() => verifyIdentity(expected, { ...info, Config: changed }), /ownership/);
  }
});

test('Docker smoke retains the primary failure and fails on a broken scanner teardown alone', async (t) => {
  assert(!require.cache[require.resolve('./docker-smoke.cjs')], 'Load the runner only with fixtures mocked');
  const primary = new Error('Deliberate fixture failure');
  let failWork = true;
  t.mock.method(require('./environment.cjs'), 'withEnvironment', async () => {
    if (failWork) throw primary;
  });
  const close = t.mock.fn(async () => {
    throw new Error('Untrusted scanner cleanup detail');
  });
  t.mock.method(require('./image-security.cjs'), 'prepareImageSecurity', async () => ({ close }));
  const write = t.mock.method(require('./diagnostics.cjs'), 'writeFailure', () => 'fixture');
  const logged = t.mock.method(console, 'error', () => {});
  const before = ['SIGINT', 'SIGTERM'].map((name) => process.listenerCount(name));
  const { runDockerSmoke } = require('./docker-smoke.cjs');
  t.after(() => {
    delete require.cache[require.resolve('./docker-smoke.cjs')];
  });
  await assert.rejects(runDockerSmoke({ security: true }), (error) => {
    assert(error instanceof AggregateError);
    assert.equal(error.cause, primary);
    assert.equal(error.errors[0], primary);
    assert.match(error.errors[1].message, /Owned image cleanup failed/);
    assert.doesNotMatch(error.errors[1].message, /Untrusted/);
    return true;
  });
  assert.equal(write.mock.calls[0].arguments[1], primary);
  failWork = false;
  await assert.rejects(runDockerSmoke({ security: true }), /Owned image cleanup failed/);
  assert.equal(write.mock.calls[1].arguments[4], 'cleanup');
  assert.equal(close.mock.callCount(), 2);
  assert.doesNotMatch(JSON.stringify(logged.mock.calls.map((call) => call.arguments)), /Untrusted/);
  assert.deepEqual(
    ['SIGINT', 'SIGTERM'].map((name) => process.listenerCount(name)),
    before,
  );
});

function fixture() {
  const project = 'node_modules/.pnpm/root/node_modules/';
  const folder = 'node_modules/.pnpm/cross/node_modules/cross-env';
  /** @type {import('./runtime-image.cjs').Lock} */
  const lock = {
    importers: { '.': { dependencies: { '@app/runtime': { version: '1.0.0(peer@1.2.0)' } } } },
    packages: { '@app/runtime@1.0.0': {}, 'cross-env@10.1.0': {}, 'optional@1.0.0': { os: ['darwin'] } },
    snapshots: {
      '@app/runtime@1.0.0(peer@1.2.0)': {
        dependencies: { bin: 'cross-env@10.1.0' },
        optionalDependencies: { optional: '1.0.0' },
      },
      'cross-env@10.1.0': {},
      'optional@1.0.0': {},
    },
  };
  /** @type {Record<string,string>} */
  const links = { 'node_modules/@app/runtime': project + '@app/runtime', [project + 'bin']: folder };
  const physical = [
    { dir: project + '@app/runtime', name: '@app/runtime', version: '1.0.0', bundled: [] },
    { dir: folder, name: 'cross-env', version: '10.1.0', bundled: [] },
  ];
  return { lock, project, inventory: { links, physical, arch: /** @type {const} */ ('x64') } };
}

test('the production graph includes scoped roots, aliases and resolved peers, but excludes dev links', () => {
  const { lock, inventory } = fixture();
  assert.equal(verifyPackages(lock, inventory).length, 2);
  inventory.links['node_modules/cross-env'] = inventory.physical[1].dir;
  assert.throws(() => verifyPackages(lock, inventory), /Non-production root/);
});

test('runtime inspection rejects missing links, wrong versions and unreferenced physical packages', () => {
  const { lock, inventory, project } = fixture();
  const { links, physical } = inventory;
  const dep = physical[1];
  links[project + 'bin'] = 'missing';
  assert.throws(() => verifyPackages(lock, inventory), /Missing or mismatched/);
  links[project + 'bin'] = dep.dir;
  dep.version = '0.1.0';
  assert.throws(() => verifyPackages(lock, inventory), /Missing or mismatched/);
  dep.version = '10.1.0';
  physical.push({ ...dep, dir: 'node_modules/.pnpm/stale/node_modules/cross-env' });
  assert.throws(() => verifyPackages(lock, inventory), /Unreachable/);
});

test('a present optional package must match the runtime platform', () => {
  const { lock, inventory, project } = fixture();
  inventory.physical.push({ dir: project + 'optional', name: 'optional', version: '1.0.0', bundled: [] });
  assert.throws(() => verifyPackages(lock, inventory), /Unexpected package platform/);
});

test('a reachable package is still rejected if it reintroduces MJML, toolchains or affected versions', () => {
  for (const [name, version] of [
    ['mjml-core', '5.4.1'],
    ['webpack', '5.113.0'],
    ['npm', '10.9.9'],
    ['parse5', '8.1.0'],
    ['domutils', '3.2.2'],
    ['http-cache-semantics', '4.2.0'],
  ]) {
    const { lock, inventory } = fixture();
    Object.assign(inventory.physical[1], { name, version });
    const ref = name + '@' + version;
    lock.snapshots['@app/runtime@1.0.0(peer@1.2.0)'].dependencies = { bin: ref };
    lock.snapshots[ref] = {};
    lock.packages[ref] = {};
    assert.throws(() => verifyPackages(lock, inventory), /Forbidden package|Unpatched/);
  }
});
