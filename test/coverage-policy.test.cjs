const { test } = require('node:test');
const assert = require('node:assert/strict');
const { summarize, regressions } = require('../scripts/coverage-policy.cjs');
function coverage(covered = 1, total = 2) {
  const metric = { covered, total, pct: (100 * covered) / total };
  return { lines: { ...metric }, branches: { ...metric }, statements: { ...metric }, functions: { ...metric } };
}
/** @returns {Record<string,ReturnType<typeof coverage>>} */
function fixture() {
  return {
    'C:\\workspace\\apps\\backend\\src\\a.ts': coverage(),
    '/workspace/apps/auth-service/src/a.ts': coverage(),
    '/workspace/libs/auth/a.ts': coverage(),
  };
}
test('coverage aggregation is weighted, classifies Windows paths and requires all components', () => {
  const raw = { ...fixture(), '/workspace/apps/backend/src/b.ts': coverage(0, 8) };
  assert.equal(summarize(raw).backend.lines.pct, 10);
  const missing = fixture();
  delete missing['/workspace/libs/auth/a.ts'];
  assert.throws(() => summarize(missing), /Coverage scope missing libs/);
});
test('a component regression cannot be compensated by improvement in another component', () => {
  const baseline = summarize(fixture());
  const raw = fixture();
  raw['/workspace/apps/auth-service/src/a.ts'] = coverage(0, 2);
  raw['C:\\workspace\\apps\\backend\\src\\a.ts'] = coverage(2, 2);
  assert.match(regressions(summarize(raw), baseline).join('\n'), /auth-service.lines/);
  assert.deepEqual(regressions(baseline, baseline), []);
});

test('one missed auth branch trips the reviewed auth-service regression floor', () => {
  const { components: baseline } = require('./coverage-baseline.json');
  const actual = structuredClone(baseline);
  const branch = actual['auth-service'].branches;
  branch.covered--;
  branch.pct = Math.floor((10000 * branch.covered) / branch.total) / 100;
  const failures = regressions(actual, baseline);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /^auth-service\.branches:/);
});
