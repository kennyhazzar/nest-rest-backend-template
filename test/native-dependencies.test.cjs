const { test } = require('node:test');
const assert = require('node:assert/strict');
const argon2 = require('argon2');
const swc = require('@swc/core');
const { createRequire } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
test('installed native Argon2 hashes and verifies on this runtime', async () => {
  const hash = await argon2.hash('M0 native installation fixture', { memoryCost: 8192, timeCost: 1 });
  assert.equal(await argon2.verify(hash, 'M0 native installation fixture'), true);
  assert.equal(await argon2.verify(hash, 'wrong fixture'), false);
});
test('installed native SWC binding transforms TypeScript without changing the build pipeline', () => {
  const result = swc.transformSync('const answer: number = 42;', { jsc: { parser: { syntax: 'typescript' } } });
  assert.match(result.code, /answer = 42/);
  assert.doesNotMatch(result.code, /: number/);
});
test('Jest watcher uses its native platform prebuild without an install script', async (t) => {
  const jestRequire = createRequire(require.resolve('jest'));
  const coreRequire = createRequire(jestRequire.resolve('@jest/core'));
  const hasteRequire = createRequire(coreRequire.resolve('jest-haste-map'));
  const watcher = hasteRequire('@parcel/watcher');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-watcher-compat-'));
  t.after(() => {
    assert.equal(path.dirname(directory), fs.realpathSync(os.tmpdir()));
    assert(path.basename(directory).startsWith('backend-watcher-compat-'));
    assert(!fs.lstatSync(directory).isSymbolicLink());
    fs.rmSync(directory, { recursive: true });
  });
  const snapshot = path.join(directory, 'snapshot');
  await watcher.writeSnapshot(directory, snapshot);
  const file = path.join(directory, 'fixture.txt');
  fs.writeFileSync(file, 'watcher fixture');
  const events = await watcher.getEventsSince(directory, snapshot);
  assert(events.some((event) => event.path === file && event.type === 'create'));
});
