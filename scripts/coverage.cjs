const { spawnSync } = require('node:child_process');
const { readFileSync, writeFileSync, mkdirSync } = require('node:fs');
const path = require('node:path');
const { summarize, regressions, components, metrics } = require('./coverage-policy.cjs');
const root = path.resolve(__dirname, '..');
const strict = process.argv.includes('--strict');
const record = process.argv.includes('--record-baseline');
const output = path.join(root, 'coverage');
const baselinePath = path.join(root, 'test/coverage-baseline.json');
if (record && (process.env.CI || strict)) {
  throw new Error('Baseline recording is an explicit local review operation, unavailable in CI/strict mode');
}
const result = spawnSync(
  process.execPath,
  [
    '--experimental-vm-modules',
    path.join(root, 'node_modules/jest/bin/jest.js'),
    '--config',
    'test/jest-coverage.cjs',
    '--runInBand',
    '--coverage',
    '--coverageReporters=text-summary',
    '--coverageReporters=json-summary',
    '--coverageReporters=lcov',
    '--coverageReporters=html',
  ],
  { cwd: root, stdio: 'inherit', timeout: 180000 },
);
if (result.error || result.status !== 0) {
  console.error(result.error || 'Jest failed with exit ' + result.status);
  process.exit(result.status || 1);
}
/** @type {Record<string,import('./coverage-policy.cjs').Coverage>} */
const raw = JSON.parse(readFileSync(path.join(output, 'coverage-summary.json'), 'utf8'));
const actual = summarize(raw);
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'components.json'), JSON.stringify(actual, null, 2) + '\n');
for (const component of components) {
  console.log(component + ': ' + metrics.map((name) => name + '=' + actual[component][name].pct + '%').join(' '));
}
if (record) {
  writeFileSync(
    baselinePath,
    JSON.stringify({ schemaVersion: 1, objective: { lines: 85, branches: 85 }, components: actual }, null, 2) + '\n',
  );
  console.log('Recorded component baseline. Review this change; the strict 85% objective remains unmet.');
} else {
  /** @type {{schemaVersion:number,components:typeof actual}} */
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  if (baseline.schemaVersion !== 1) throw new Error('Unsupported coverage baseline schema');
  const errors = strict
    ? components.flatMap((component) =>
        /** @type {const} */ (['lines', 'branches']).flatMap((metric) =>
          actual[component][metric].pct < 85
            ? [component + '.' + metric + ': ' + actual[component][metric].pct + '% < 85%']
            : [],
        ),
      )
    : regressions(actual, baseline.components);
  if (errors.length) {
    console.error((strict ? 'Strict 85% target' : 'Component coverage regression') + ' FAILED:\n' + errors.join('\n'));
    process.exitCode = 1;
  } else console.log((strict ? 'Strict 85% target' : 'Component regression gate') + ' PASS');
}
