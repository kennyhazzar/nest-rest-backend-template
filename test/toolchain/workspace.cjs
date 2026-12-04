const { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const project = path.resolve(__dirname, '../..');

/** @param {import('node:test').TestContext} t */
function workspace(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'nest-toolchain-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(
    path.join(project, 'node_modules'),
    path.join(root, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  for (const dir of ['apps/backend/src', 'apps/auth-service/src', 'libs', 'scripts', 'test']) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  for (const name of [
    'tsconfig.json',
    'tsconfig.tools.json',
    'tsconfig.test.json',
    'apps/backend/tsconfig.app.json',
    'apps/auth-service/tsconfig.app.json',
  ]) {
    cpSync(path.join(project, name), path.join(root, name));
  }
  return root;
}

/** @param {string} root @param {string} file @param {string} contents */
function write(root, file, contents) {
  const dest = path.join(root, file);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, contents);
}

/** @param {string} root @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
function node(root, args, env = process.env) {
  const child = spawnSync(process.execPath, args, {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 90_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  if (child.status === null) throw new Error('Child terminated by ' + child.signal);
  return { code: child.status, output: child.stdout + child.stderr };
}

module.exports = { project, workspace, write, node };
