// @ts-check
const { spawn } = require('node:child_process');
const { setImmediate: nextTurn } = require('node:timers/promises');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const closed = new WeakSet();
const tracked = new WeakSet();
/** @type {WeakMap<import('node:child_process').ChildProcess,Promise<void>>} */
const stopping = new WeakMap();

/** @param {import('node:child_process').ChildProcess} child */
function trackChild(child) {
  if (!tracked.has(child)) {
    tracked.add(child);
    if (
      (child.exitCode !== null || child.signalCode !== null) &&
      !child.connected &&
      (!child.stdout || child.stdout.destroyed) &&
      (!child.stderr || child.stderr.destroyed)
    )
      closed.add(child);
    child.once('close', () => closed.add(child));
  }
  return child;
}

/** Wait for stdio/IPC close as well as process exit; share one bounded stop.
 * @param {import('node:child_process').ChildProcess} child
 * @returns {Promise<void>}
 */
function stopChild(child) {
  if (closed.has(child)) return Promise.resolve();
  const existing = stopping.get(child);
  if (existing) return existing;
  trackChild(child);
  if (closed.has(child)) return Promise.resolve();
  const pending = new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(force);
      clearTimeout(deadline);
      resolve(undefined);
    };
    child.once('close', finish);
    const force = setTimeout(() => {
      if (!closed.has(child)) child.kill('SIGKILL');
    }, 3000);
    const deadline = setTimeout(() => {
      clearTimeout(force);
      child.removeListener('close', finish);
      reject(new Error(`Owned child ${child.pid ?? 'spawn failure'} did not close after SIGKILL`));
    }, 6000);
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  });
  stopping.set(child, pending);
  return pending;
}

/** @param {string[]} args @param {NodeJS.ProcessEnv} env @param {number} [timeout]
 * @param {import('node:child_process').ChildProcess[]} [children] @param {AbortSignal} [signal]
 */
async function runNode(args, env, timeout = 600_000, children, signal) {
  signal?.throwIfAborted();
  const child = trackChild(spawn(process.execPath, args, { cwd: ROOT, env, stdio: 'inherit', windowsHide: true }));
  children?.push(child);
  await new Promise((resolve, reject) => {
    /** @type {unknown} */
    let failure;
    const stop = () => {
      void stopChild(child).catch((error) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        child.removeListener('error', onError);
        child.removeListener('close', finish);
        reject(error);
      });
    };
    const abort = () => {
      failure ??= signal?.reason;
      stop();
    };
    const timer = setTimeout(() => {
      failure ??= new Error(`Child process exceeded ${timeout}ms`);
      stop();
    }, timeout);
    const onError = (/** @type {Error} */ reason) => {
      failure ??= reason;
    };
    const finish = (/** @type {number|null} */ code, /** @type {NodeJS.Signals|null} */ termination) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      child.removeListener('error', onError);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`Node child failed: exit=${code} signal=${termination}`));
      else resolve(undefined);
    };
    child.on('error', onError);
    child.once('close', finish);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/**
 * Required until work finishes, then deliberately stopped. An infrastructure
 * failure is latched even if work subsequently reports PASS. Cancellation keeps
 * its original reason; our own teardown signals are expected.
 * @template T
 * @param {import('node:child_process').ChildProcess} child @param {string} label
 * @param {AbortSignal} parent @param {(signal: AbortSignal) => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withRequiredChild(child, label, parent, work) {
  trackChild(child);
  const controller = new AbortController();
  let teardown = false;
  /** @type {Error | undefined} */
  let infrastructureFailure;
  /** @type {unknown} */
  let primary;
  const relay = () => controller.abort(parent.reason);
  const failed = (/** @type {Error} */ error) => {
    if (teardown || parent.aborted) return;
    infrastructureFailure ??= error;
    controller.abort(infrastructureFailure);
  };
  const exited = (/** @type {number|null} */ code, /** @type {NodeJS.Signals|null} */ signal) =>
    failed(new Error(`${label} unexpectedly exited: code=${code} signal=${signal}`));
  const errored = (/** @type {Error} */ error) =>
    failed(new Error(`${label} spawn error: ${error.message}`, { cause: error }));
  child.on('exit', exited);
  child.on('error', errored);
  parent.addEventListener('abort', relay, { once: true });
  try {
    parent.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null) exited(child.exitCode, child.signalCode);
    controller.signal.throwIfAborted();
    const result = await work(controller.signal);
    // Observe queued exit events before committing the successful-work boundary.
    await nextTurn();
    parent.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null) exited(child.exitCode, child.signalCode);
    if (infrastructureFailure) throw infrastructureFailure;
    return result;
  } catch (error) {
    primary = infrastructureFailure ?? (parent.aborted ? parent.reason : error);
    throw primary;
  } finally {
    teardown = true;
    controller.abort(new Error(`${label} controlled teardown`));
    try {
      await stopChild(child);
    } catch (error) {
      if (primary) throw new AggregateError([primary, error], `${label} failed and cleanup failed`, { cause: primary });
      throw error;
    } finally {
      parent.removeEventListener('abort', relay);
      child.removeListener('exit', exited);
      child.removeListener('error', errored);
    }
  }
}

module.exports = { runNode, stopChild, trackChild, withRequiredChild };
