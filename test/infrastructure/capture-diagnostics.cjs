// @ts-check
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { SERVICES, writeContainerState } = require('./diagnostics.cjs');
const { docker } = require('./ownership.cjs');
const ROOT = path.resolve(__dirname, '../..');
const execute = promisify(execFile);
// Request only four scalars. Docker Error, Env and Health.Log never enter CI records.
const STATE_FORMAT =
  '{"status":{{json .State.Status}},"exitCode":{{json .State.ExitCode}},"oomKilled":{{json .State.OOMKilled}},"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}"none"{{end}}}';

/** Explicit local opt-in only. CI refuses it; the real destination must be outside the repository.
 * @param {string} runId @param {NodeJS.ProcessEnv} [env] */
function localRawDirectory(runId, env = process.env) {
  const requested = env.M0_LOCAL_RAW_DIAGNOSTICS_DIR;
  if (requested === undefined) return;
  if (env.CI !== undefined || !path.isAbsolute(requested))
    throw new Error('Local raw diagnostics require an explicit external directory outside CI');
  const parent = fs.realpathSync(requested);
  const relative = path.relative(ROOT, parent);
  if (!relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)))
    throw new Error('Local raw diagnostics must stay outside the repository');
  if (!/^m0-[a-f0-9]{20}$/.test(runId)) throw new Error('Invalid local diagnostics run');
  return fs.mkdtempSync(path.join(parent, 'm0-local-raw-' + runId + '-'));
}

/** @param {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} context
 * @param {import('./diagnostics.cjs').Operation} operation */
async function captureContainerDiagnostics(context, operation) {
  const rawDirectory = localRawDirectory(context.runId);
  for (const [role, resource] of Object.entries(context.containers)) {
    if (!SERVICES.some((service) => service === role) || role === 'runner')
      throw new Error('Unknown diagnostics service');
    let state;
    try {
      state = JSON.parse(await docker(['inspect', '--format', STATE_FORMAT, resource.id || resource.name], 5000));
    } catch {
      /* A fixed STATE_UNAVAILABLE record preserves this fact. */
    }
    writeContainerState('docker', context.runId, role, state, operation);
    if (rawDirectory) {
      const logs = await execute('docker', ['logs', '--tail', '80', resource.id || resource.name], {
        timeout: 10000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      fs.writeFileSync(path.join(rawDirectory, role + '.raw.log'), logs.stdout + '\n' + logs.stderr, {
        flag: 'wx',
        mode: 0o600,
      });
    }
  }
  if (rawDirectory) console.error('Explicit local raw diagnostics captured outside the repository: ' + rawDirectory);
}

module.exports = { STATE_FORMAT, localRawDirectory, captureContainerDiagnostics };
