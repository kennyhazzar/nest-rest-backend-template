const assert = require('node:assert/strict');
const { cpSync, readFileSync, rmSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { project, workspace, write, node } = require('./workspace.cjs');
const { verifyTypedRun } = require('../../scripts/lint.cjs');

/** @param {import('node:test').TestContext} t */
function lintProject(t) {
  const root = workspace(t);
  for (const name of ['scripts/lint.cjs', '.oxlintrc.json', '.prettierrc']) {
    cpSync(path.join(project, name), path.join(root, name));
  }
  write(root, 'apps/backend/src/start.ts', 'export const start = 1;\n');
  return root;
}

/** @param {string} root @param {string[]} [args] */
function lint(root, args = []) {
  return node(root, ['scripts/lint.cjs', ...args]);
}

test('standalone lint discovers newly added nested TS, MTS and CTS files and leaves their bytes unchanged', (t) => {
  const root = lintProject(t);
  const names = ['libs/new path/entry.ts', 'test/new/test.mts', 'apps/backend/src/new/tool.cts'];
  for (const name of names) write(root, name, 'export const added = 1;\n');
  const result = lint(root);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /verified 4 canonical files/);
  for (const name of names) assert.equal(readFileSync(path.join(root, name), 'utf8'), 'export const added = 1;\n');
});

test('missing minified and unexpectedly ignored files make the canonical command fail with the missing paths', (t) => {
  const root = lintProject(t);
  const config = JSON.parse(readFileSync(path.join(root, '.oxlintrc.json'), 'utf8'));
  config.ignorePatterns.push('**/ignored.ts');
  write(root, '.oxlintrc.json', JSON.stringify(config));
  const names = ['libs/real.min.ts', 'libs/real-min.ts', 'libs/real_min.ts', 'test/nested/ignored.ts'];
  for (const name of names) write(root, name, 'export const sample = 1;\n');
  const result = lint(root);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /Oxlint discovery/);
  for (const name of names) assert(result.output.includes('missing: ' + name), result.output);
});

test('discovered TypeScript outside the root project fails even when its code is valid', (t) => {
  const root = lintProject(t),
    name = 'libs/outside.ts';
  const cfg = JSON.parse(readFileSync(path.join(root, 'tsconfig.json'), 'utf8'));
  cfg.exclude.push(name);
  write(root, 'tsconfig.json', JSON.stringify(cfg));
  write(root, name, 'export const value = 1;\n');
  const result = lint(root);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /Outside the root TypeScript project/);
  assert(result.output.includes(name));
});

test('a type-only violation passes syntax lint, fails the typed gate, and preserves mixed fix semantics', (t) => {
  const root = lintProject(t),
    name = 'libs/action.ts';
  const bad = 'export const value=1;\nPromise.resolve(value);\n';
  write(root, name, bad);
  const syntax = node(root, [
    'node_modules/oxlint/bin/oxlint',
    '-c',
    '.oxlintrc.json',
    '--max-warnings',
    '0',
    'apps',
    'libs',
    'test',
  ]);
  assert.equal(syntax.code, 0, syntax.output);
  const result = lint(root);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /typescript\(no-floating-promises\)/);
  assert.equal(readFileSync(path.join(root, name), 'utf8'), bad);
  const fixed = lint(root, ['--fix']);
  assert.notEqual(fixed.code, 0);
  assert.match(fixed.output, /typescript\(no-floating-promises\)/);
  assert.equal(readFileSync(path.join(root, name), 'utf8'), 'export const value = 1;\nPromise.resolve(value);\n');
  write(root, name, 'export const value=1;\nvoid Promise.resolve(value);\n');
  assert.notEqual(lint(root).code, 0);
  const valid = lint(root, ['--fix']);
  assert.equal(valid.code, 0, valid.output);
  assert.equal(lint(root).code, 0);
});

test('one file cannot lose typed rules through overrides, inherited config or a disabled root rule', (t) => {
  const root = lintProject(t);
  const name = 'libs/nested/consumer.ts';
  write(root, 'libs/provider.ts', 'export function read() { return Promise.resolve(1); }\n');
  write(root, name, "import { read } from '../provider';\nread();\n");
  assert.match(lint(root).output, /typescript\(no-floating-promises\)/);
  const policy = JSON.parse(readFileSync(path.join(root, '.oxlintrc.json'), 'utf8'));
  const override = { files: [name], rules: { 'typescript/no-floating-promises': 'off' } };
  write(root, 'shared-policy.json', JSON.stringify({ overrides: [override] }));
  for (const extra of [{ overrides: [override] }, { extends: ['./shared-policy.json'] }]) {
    write(root, '.oxlintrc.json', JSON.stringify({ ...policy, ...extra }));
    const result = lint(root);
    assert.notEqual(result.code, 0);
    assert.match(result.output, /single root rule policy/);
  }
  for (const prefix of ['', '@typescript-eslint/', 'typescript-eslint/']) {
    const rules = { ...policy.rules, [prefix + 'no-floating-promises']: 'off' };
    write(root, '.oxlintrc.json', JSON.stringify({ ...policy, rules }));
    const alias = lint(root);
    assert.notEqual(alias.code, 0);
    assert.match(alias.output, /Missing required type-aware rule: no-floating-promises/);
  }
  policy.rules['typescript/no-floating-promises'] = 'off';
  write(root, '.oxlintrc.json', JSON.stringify(policy));
  const disabled = lint(root);
  assert.notEqual(disabled.code, 0);
  assert.match(disabled.output, /Missing required type-aware rule: no-floating-promises/);
});

test('an unused scoped disable directive remains an ordinary zero-tolerance warning', (t) => {
  const root = lintProject(t);
  write(root, 'libs/unused.ts', '// eslint-disable-next-line no-var\nexport const value = 1;\n');
  const result = lint(root);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /Unused eslint-disable directive/);
  assert.doesNotMatch(result.output, /failed to return an ordinary lint result/);
});

test('a parser failure in one file prevents the fix formatter from rewriting a sibling', (t) => {
  const root = lintProject(t);
  write(root, 'libs/broken.ts', 'export const broken = ;\n');
  const sibling = 'libs/sibling.ts';
  const before = 'export const sibling=1\n';
  write(root, sibling, before);
  const result = lint(root, ['--fix']);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /Unexpected token/);
  assert.match(result.output, /failed to return an ordinary lint result/);
  assert.equal(readFileSync(path.join(root, sibling), 'utf8'), before);
});

test('an unreadable Oxlint configuration prevents the fix formatter from touching source', (t) => {
  const root = lintProject(t),
    name = 'libs/format.ts';
  write(root, name, 'export const value=1;\n');
  rmSync(path.join(root, '.oxlintrc.json'));
  const r = lint(root, ['--fix']);
  assert.notEqual(r.code, 0);
  assert.equal(readFileSync(path.join(root, name), 'utf8'), 'export const value=1;\n');
});

test('typed execution requires completed assignment and the exact per-file visit inventory', () => {
  const files = new Set(['libs/one.ts', 'libs/two.mts']);
  const prefix = '2026/01/01 10:11:12.123456 ';
  const assigned = 'Done assigning files to programs. Total programs: 1. Unmatched files: 0';
  const make = (a, names, complete) =>
    [a, ...names.map((n) => path.join(project, n)), ...(complete ? ['Linting Complete'] : [])]
      .map((m) => prefix + m)
      .join('\n');
  assert.doesNotThrow(() => verifyTypedRun(files, make(assigned, [...files], true)));
  assert.throws(
    () => verifyTypedRun(files, make(assigned, ['libs/one.ts', 'libs/other.ts'], true)),
    /missing: libs\/two.mts/,
  );
  assert.throws(() => verifyTypedRun(files, make(assigned, [...files], false)), /did not complete/);
  assert.throws(
    () => verifyTypedRun(files, make(assigned.replace('Unmatched files: 0', 'Unmatched files: 1'), [...files], true)),
    /did not complete/,
  );
  assert.throws(() => verifyTypedRun(files, ''), /did not complete/);
});
