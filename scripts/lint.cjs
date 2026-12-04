const { spawnSync } = require('node:child_process');
const { readFileSync, readdirSync, realpathSync, statSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const modules = path.join(root, 'node_modules');
const roots = ['apps', 'libs', 'test'];
const configFile = '.oxlintrc.json';
const oxlint = path.join(modules, 'oxlint/bin/oxlint');
const oxOptions = ['-c', configFile, '--disable-nested-config'];
const sourceExtension = /\.(?:ts|mts|cts)$/;
const requiredTypedRules = [
  'await-thenable',
  'no-array-delete',
  'no-base-to-string',
  'no-duplicate-type-constituents',
  'no-floating-promises',
  'no-for-in-array',
  'no-implied-eval',
  'no-misused-promises',
  'no-unnecessary-type-assertion',
  'no-unsafe-enum-comparison',
  'no-unsafe-unary-minus',
  'only-throw-error',
  'prefer-promise-reject-errors',
  'restrict-plus-operands',
  'restrict-template-expressions',
];

function readRulePolicy() {
  const config = JSON.parse(readFileSync(path.join(root, configFile), 'utf8'));
  if (config.overrides?.length || config.extends?.length)
    throw new Error('Canonical lint requires a single root rule policy without overrides or extends');
  if (!config.plugins?.includes('typescript')) throw new Error('Canonical lint requires the TypeScript plugin');
  // Oxlint normalizes aliases and applies their precedence before printing the effective rules.
  const effective = JSON.parse(output([oxlint, ...oxOptions, '--type-aware', '--print-config'])).rules;
  for (const name of requiredTypedRules) {
    const rule = effective?.['typescript/' + name];
    const level = Array.isArray(rule) ? rule[0] : rule;
    if (!['warn', 'deny'].includes(level)) throw new Error('Missing required type-aware rule: ' + name);
  }
  return config.rules;
}

/** @param {string} file */
function relative(file) {
  return path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
}

function canonicalFiles() {
  /** @type {Set<string>} */
  const files = new Set();
  /** @param {string} dir @param {Set<string>} ancestors */
  function visit(dir, ancestors) {
    const real = realpathSync(dir);
    if (ancestors.has(real)) throw new Error('Directory cycle in lint scope: ' + dir);
    const parents = new Set(ancestors).add(real);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      const kind = entry.isSymbolicLink() ? statSync(full) : entry;
      if (entry.isSymbolicLink()) {
        const target = relative(realpathSync(full));
        if (target === '..' || target.startsWith('../') || path.isAbsolute(target)) {
          throw new Error('Lint path points outside the project: ' + relative(full));
        }
      }
      if (kind.isDirectory()) visit(full, parents);
      else if (kind.isFile() && sourceExtension.test(entry.name)) files.add(relative(full));
    }
  }
  for (const dir of roots) visit(path.join(root, dir), new Set());
  if (!files.size) throw new Error('Empty canonical lint scope');
  return files;
}

/** @param {string} stage @param {Set<string>} expected @param {Set<string>} actual */
function sameFiles(stage, expected, actual) {
  const missing = [...expected].filter((file) => !actual.has(file));
  const extra = [...actual].filter((file) => !expected.has(file));
  if (missing.length || extra.length) {
    throw new Error(
      [stage, ...missing.sort().map((p) => '  missing: ' + p), ...extra.sort().map((p) => '  unexpected: ' + p)].join(
        '\n',
      ),
    );
  }
}

/** @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
function invoke(args, env = process.env) {
  const child = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (child.error) throw child.error;
  if (child.status === null) throw new Error('Tool terminated by ' + child.signal);
  return { code: child.status, stdout: child.stdout, stderr: child.stderr };
}

/** @param {string[]} args */
function output(args) {
  const result = invoke(args);
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || 'Tool failed to report its file inventory');
  return result.stdout;
}

/** @param {Set<string>} files */
function verifyInputs(files) {
  const listed = output([oxlint, ...oxOptions, '--debug', 'files', ...roots]);
  sameFiles(
    'Oxlint discovery differs from the canonical lint scope',
    files,
    new Set(listed.split(/\r?\n/).filter(Boolean).map(relative)),
  );
  const compiler = path.join(modules, 'typescript-native/bin/tsc');
  const config = JSON.parse(output([compiler, '--showConfig', '-p', 'tsconfig.json']));
  if (!Array.isArray(config.files) || !config.files.every((file) => typeof file === 'string'))
    throw new Error('Missing TypeScript root file inventory');
  const members = new Set(config.files.map(relative));
  const missing = [...files].filter((file) => !members.has(file));
  if (missing.length) throw new Error('Outside the root TypeScript project:\n' + missing.sort().join('\n'));
}

/**
 * The pinned Go engine reports each source it visits while linting real programs.
 * Keep this version-specific trace check together with the executable regression fixtures.
 * @param {Set<string>} files @param {string} trace
 */
function verifyTypedRun(files, trace) {
  const messages = trace
    .split(/\r?\n/)
    .map((line) => /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\.\d+ (.*)$/.exec(line)?.[1])
    .filter((message) => message !== undefined);
  const completed = messages.includes('Linting Complete');
  const assigned = messages.some((message) =>
    /^Done assigning files to programs\. Total programs: [1-9]\d*\. Unmatched files: 0$/.test(message),
  );
  if (!assigned || !completed)
    throw new Error('Type-aware lint did not complete with all files assigned to TypeScript projects');
  const visited = new Set(messages.filter((message) => path.isAbsolute(message)).map(relative));
  sameFiles('Type-aware engine processed a different file inventory', files, visited);
}

/**
 * @typedef {object} Diagnostic
 * @property {string} [filename]
 * @property {string} [severity]
 * @property {string} [code]
 * @property {string} [message]
 * @property {Array<{span?:{line?:number,column?:number}}>} [labels]
 */
/** @param {boolean} fix */
function lint(fix) {
  const policy = readRulePolicy();
  const files = canonicalFiles();
  verifyInputs(files);
  const fromEngine = createRequire(realpathSync(path.join(modules, 'oxlint-tsgolint/package.json')));
  const binary = 'tsgolint' + (process.platform === 'win32' ? '.exe' : '');
  const engine = fromEngine.resolve('@oxlint-tsgolint/' + process.platform + '-' + process.arch + '/' + binary);
  const options = [
    '--type-aware',
    '--max-warnings',
    '0',
    '--report-unused-disable-directives-severity',
    'warn',
    '--format',
    'json',
  ];
  if (fix) options.push('--fix');
  const result = invoke([oxlint, ...oxOptions, ...options, ...roots], {
    ...process.env,
    OXC_LOG: 'debug',
    OXLINT_TSGOLINT_PATH: engine,
  });
  // Fatal/configuration failures may write plain text instead of the JSON reporter.
  if (!result.stdout.trimStart().startsWith('{'))
    throw new Error(result.stdout.trim() || 'Oxlint did not produce its report');
  /** @type {{number_of_files:number, diagnostics:Diagnostic[]}} */
  const report = JSON.parse(result.stdout);
  if (!Array.isArray(report.diagnostics)) throw new Error('Invalid Oxlint diagnostics');
  const knownRules = new Set(
    Object.keys(policy).map((key) => {
      const [plugin, rule] = key.includes('/') ? key.split('/') : ['eslint', key];
      return plugin + '(' + rule + ')';
    }),
  );
  let ordinary = true;
  for (const diagnostic of report.diagnostics) {
    const file = diagnostic.filename ? relative(diagnostic.filename) : '';
    const span = diagnostic.labels?.[0]?.span;
    const knownFinding = diagnostic.code
      ? knownRules.has(diagnostic.code)
      : diagnostic.severity === 'warning' &&
        diagnostic.message === 'Unused eslint-disable directive (no problems were reported).';
    console.error(
      file +
        ':' +
        (span?.line ?? '?') +
        ':' +
        (span?.column ?? '?') +
        ' ' +
        diagnostic.message +
        (diagnostic.code ? ' [' + diagnostic.code + ']' : ''),
    );
    if (
      !files.has(file) ||
      !Number.isInteger(span?.line) ||
      !Number.isInteger(span?.column) ||
      !['error', 'warning'].includes(diagnostic.severity ?? '') ||
      !knownFinding
    )
      ordinary = false;
  }
  if (!ordinary || result.code !== (report.diagnostics.length ? 1 : 0))
    throw new Error('Oxlint failed to return an ordinary lint result');
  if (report.number_of_files !== files.size) throw new Error('Oxlint processed an unexpected number of files');
  verifyTypedRun(files, result.stderr);
  sameFiles('Canonical file inventory changed during lint', files, canonicalFiles());
  if (result.code && !fix) return result.code;
  const formatter = path.join(modules, 'prettier/bin/prettier.cjs');
  const formatted = invoke([formatter, fix ? '--write' : '--check', '{apps,libs,test}/**/*.{ts,mts,cts}']);
  process.stdout.write(formatted.stdout);
  process.stderr.write(formatted.stderr);
  if (!result.code && !formatted.code) console.log('Typed lint verified ' + files.size + ' canonical files.');
  return Math.max(result.code, formatted.code);
}

if (require.main === module) {
  try {
    process.exitCode = lint(process.argv.includes('--fix'));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

module.exports = { verifyTypedRun };
