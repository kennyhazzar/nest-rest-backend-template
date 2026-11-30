const { test } = require('node:test');
const assert = require('node:assert/strict');
const argon2 = require('argon2');
const swc = require('@swc/core');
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
