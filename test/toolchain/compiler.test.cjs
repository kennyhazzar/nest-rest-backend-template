const assert = require('node:assert/strict');
const { cpSync, readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const { project, workspace, node, write } = require('./workspace.cjs');
const manifest = JSON.parse(readFileSync(path.join(project, 'package.json'), 'utf8'));

/** Execute the compiler and options actually selected by each public package script. @param {string} root @param {string} scope */
function typecheck(root, scope) {
  const [runner, ...args] = manifest.scripts['typecheck:' + scope].split(' ');
  assert.equal(runner, 'node');
  const compiler = scope === 'tools' ? 'typescript' : 'typescript-native';
  assert.equal(args[0], 'node_modules/' + compiler + '/bin/tsc');
  return node(root, args);
}

test('typecheck commands select the pinned native compiler and the legacy compiler API', () => {
  for (const [name, version] of [
    ['typescript-native', '7.0.2'],
    ['typescript', '6.0.3'],
  ]) {
    const result = node(project, ['node_modules/' + name + '/bin/tsc', '--version']);
    assert.equal(result.code, 0, result.output);
    assert.equal(result.output.trim(), 'Version ' + version);
  }
  for (const consumer of ['@nestjs/cli', 'ts-jest']) {
    const fromConsumer = createRequire(require.resolve(consumer + '/package.json'));
    const api = fromConsumer('typescript');
    assert.equal(api.version, '6.0.3');
    assert.equal(typeof api.createProgram, 'function');
    assert.equal(typeof api.transpileModule, 'function');
  }
});

test('each native typecheck scope rejects an invalid assignment in its own project', (t) => {
  const root = workspace(t);
  for (const [scope, name] of [
    ['backend', 'apps/backend/src/check.ts'],
    ['auth-service', 'apps/auth-service/src/check.ts'],
    ['test', 'test/check.ts'],
  ]) {
    write(root, name, 'export const number: number = "wrong";\n');
    const invalid = typecheck(root, scope);
    assert.notEqual(invalid.code, 0);
    assert.match(invalid.output.replaceAll('\\', '/'), new RegExp(name.replaceAll('.', '\\.') + '.*TS2322'));
    write(root, name, 'export const number: number = 1;\n');
    const valid = typecheck(root, scope);
    assert.equal(valid.code, 0, valid.output);
  }
});

test('the canonical tooling compiler enforces JSDoc arrow overloads in application, library and test JavaScript', (t) => {
  const root = workspace(t);
  const fixture = path.join(__dirname, 'fixtures', 'jsdoc-overload.cjs.txt');
  const dests = ['apps/backend/src/overload.cjs', 'libs/overload.js', 'test/overload.mjs'];
  for (const name of dests) cpSync(fixture, path.join(root, name));
  const result = typecheck(root, 'tools');
  assert.notEqual(result.code, 0);
  for (const name of dests)
    assert.match(result.output.replaceAll('\\', '/'), new RegExp(name.replaceAll('.', '\\.') + '.*TS2769'));
  const valid = readFileSync(fixture, 'utf8').replace('identity(true)', 'identity(1)');
  for (const name of dests) write(root, name, valid);
  const ok = typecheck(root, 'tools');
  assert.equal(ok.code, 0, ok.output);
});
