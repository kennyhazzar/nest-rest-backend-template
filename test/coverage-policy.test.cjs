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
