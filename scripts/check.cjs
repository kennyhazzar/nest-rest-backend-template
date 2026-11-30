const { spawnSync, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync, mkdirSync, writeFileSync, existsSync } = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const packageManager = process.env.npm_execpath;
if (!packageManager) throw new Error('Run this gate with pnpm check');
function snapshot() {
  const files = execFileSync(
    'git',
    [
      '-c',
      'safe.directory=' + root.replaceAll('\\', '/'),
      '--no-optional-locks',
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
    ],
    { cwd: root, encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean);
  return Object.fromEntries(
    files.map((file) => [
      file,
      existsSync(path.join(root, file))
        ? createHash('sha256')
            .update(readFileSync(path.join(root, file)))
            .digest('hex')
        : null,
    ]),
  );
}
const before = snapshot();
/** @type {Array<{command:string,exitCode:number|null,milliseconds:number}>} */
const results = [];
try {
  for (const script of ['typecheck', 'lint', 'format:check', 'build:all', 'test:infrastructure', 'test:coverage']) {
    const started = Date.now();
    const result = spawnSync(process.execPath, [packageManager, 'run', script], {
      cwd: root,
      stdio: 'inherit',
      timeout: 300000,
    });
    results.push({ command: 'pnpm run ' + script, exitCode: result.status, milliseconds: Date.now() - started });
    if (result.error || result.status !== 0) {
      console.error(result.error || 'Check failed: ' + script);
      process.exitCode = result.status || 1;
      break;
    }
  }
} finally {
  const after = snapshot();
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    console.error('Quality gates changed repository files; inspect git diff');
    process.exitCode = 1;
  }
  mkdirSync(path.join(root, '.tmp'), { recursive: true });
  writeFileSync(
    path.join(root, '.tmp/check-results.json'),
    JSON.stringify({ sourceUnchanged: JSON.stringify(before) === JSON.stringify(after), results }, null, 2) + '\n',
  );
}
