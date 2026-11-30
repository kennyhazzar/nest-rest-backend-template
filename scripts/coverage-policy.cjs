/** @typedef {{total:number, covered:number, skipped?:number, pct:number}} Metric */
/** @typedef {{statements:Metric, branches:Metric, functions:Metric, lines:Metric}} Coverage */
/** @typedef {'backend'|'auth-service'|'libs'} Component */
const metrics = /** @type {const} */ (['statements', 'branches', 'functions', 'lines']);
const components = /** @type {const} */ (['backend', 'auth-service', 'libs']);
/** @returns {Coverage} */
function empty() {
  return {
    statements: { total: 0, covered: 0, pct: 0 },
    branches: { total: 0, covered: 0, pct: 0 },
    functions: { total: 0, covered: 0, pct: 0 },
    lines: { total: 0, covered: 0, pct: 0 },
  };
}
/** @param {Record<string,Coverage>} summary */
function summarize(summary) {
  /** @type {Record<Component,Coverage>} */
  const result = { backend: empty(), 'auth-service': empty(), libs: empty() };
  for (const [file, value] of Object.entries(summary)) {
    if (file === 'total') continue;
    const normalized = '/' + file.replaceAll('\\', '/');
    const component = components.find((name) =>
      normalized.includes(name === 'libs' ? '/libs/' : '/apps/' + name + '/src/'),
    );
    if (!component) throw new Error('Unclassified coverage file: ' + file);
    for (const metric of metrics) {
      const entry = value[metric];
      if (!entry || !Number.isInteger(entry.total) || !Number.isInteger(entry.covered)) {
        throw new Error('Invalid ' + metric + ' coverage for ' + file);
      }
      result[component][metric].total += entry.total;
      result[component][metric].covered += entry.covered;
    }
  }
  for (const component of components) {
    if (result[component].lines.total === 0) throw new Error('Coverage scope missing ' + component);
    for (const metric of metrics) {
      const entry = result[component][metric];
      entry.pct = entry.total === 0 ? 100 : Math.floor((10000 * entry.covered) / entry.total) / 100;
    }
  }
  return result;
}
/** @param {Record<Component,Coverage>} actual @param {Record<Component,Coverage>} baseline */
function regressions(actual, baseline) {
  const errors = [];
  for (const component of components) {
    for (const metric of metrics) {
      const floor = baseline[component]?.[metric]?.pct;
      if (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0 || floor > 100) {
        errors.push('Invalid baseline: ' + component + '.' + metric);
      } else if (actual[component][metric].pct < floor) {
        errors.push(component + '.' + metric + ': ' + actual[component][metric].pct + '% < baseline ' + floor + '%');
      }
    }
  }
  return errors;
}
module.exports = { summarize, regressions, components, metrics };
