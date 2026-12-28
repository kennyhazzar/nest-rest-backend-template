// @ts-check
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once, getEventListeners, EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const { withRequiredChild, runNode, stopChild, trackChild } = require('./processes.cjs');
const { waitFor } = require('./readiness.cjs');
const { runWithContext } = require('./environment.cjs');
const { archivePipe } = require('./restore.cjs');

test('archive timeout waits for close even if the child ignores termination', async () => {
  const child = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"],
    { windowsHide: true },
  );
  let closed = false;
  child.once('close', () => {
    closed = true;
  });
  try {
    await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
    await assert.rejects(archivePipe(child, new AbortController().signal, undefined, 50), /DISPOSABLE_DUMP_FAILED/);
    assert(closed);
    if (process.platform !== 'win32') assert.equal(child.signalCode, 'SIGKILL');
  } finally {
    if (!closed) {
      const done = once(child, 'close');
      child.kill('SIGKILL');
      await done;
    }
  }
});

for (const mode of ['abort', 'broken pipe']) {
  test('restore waits for child close after ' + mode, async () => {
    const processCode = mode === 'abort' ? 'setInterval(()=>{},1000)' : 'process.stdin.destroy();process.exit(2)';
    const child = spawn(process.execPath, ['-e', processCode], { windowsHide: true });
    let closed = false;
    child.once('close', () => {
      closed = true;
    });
    const controller = new AbortController();
    const operation = archivePipe(child, controller.signal, Buffer.alloc(1024 * 1024));
    if (mode === 'abort') controller.abort();
    await assert.rejects(operation, /DISPOSABLE_RESTORE_FAILED/);
    assert(closed);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });
}

const fixtureCode = [
  'process.on("message", value => { if (value === "exit") process.exit(23); });',
  'process.on("SIGTERM", () => process.exit(0));',
  'process.send("ready");',
  'setInterval(() => {}, 1000);',
].join('\n');

/** @param {import('node:test').TestContext} t @param {string} [code] */
function childFixture(t, code = fixtureCode) {
  const child = trackChild(
    spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true }),
  );
  const ready = once(child, 'message');
  t.after(async () => {
    await stopChild(child);
  });
  return { child, ready };
}

test('required child failure before readiness aborts the pending probe', { timeout: 15000 }, async (t) => {
  const { child, ready } = childFixture(t);
  const parent = new AbortController();
  await assert.rejects(
    withRequiredChild(child, 'auth before readiness', parent.signal, async (signal) => {
      await ready;
      child.send('exit');
      await waitFor(() => new Promise(() => {}), 'not ready', 10000, signal);
    }),
    /auth before readiness unexpectedly exited.*23/,
  );
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
});

test('unexpected required exit stops the active test child and fails the run', { timeout: 15000 }, async (t) => {
  const { child, ready } = childFixture(t);
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  await assert.rejects(
    withRequiredChild(child, 'active auth', new AbortController().signal, async (signal) => {
      await ready;
      child.send('exit');
      await runNode(['-e', 'setInterval(() => {}, 1000);'], process.env, 10000, children, signal);
    }),
    /active auth unexpectedly exited.*23/,
  );
  assert.equal(children.length, 1);
  assert(children.every((worker) => worker.exitCode !== null || worker.signalCode !== null));
});

test('a later PASS cannot erase a latched required infrastructure failure', { timeout: 15000 }, async (t) => {
  const { child, ready } = childFixture(t);
  let reportedPass = false;
  await assert.rejects(
    withRequiredChild(child, 'auth before PASS', new AbortController().signal, async (signal) => {
      await ready;
      const aborted = once(signal, 'abort');
      child.send('exit');
      await aborted;
      reportedPass = true;
      return 'Jest PASS';
    }),
    /auth before PASS unexpectedly exited/,
  );
  assert.equal(reportedPass, true);
});

test('unexpected clean exit is still an infrastructure failure', { timeout: 15000 }, async (t) => {
  const { child, ready } = childFixture(
    t,
    'process.on("message",()=>process.exit(0));process.send("ready");setInterval(()=>{},1000);',
  );
  await assert.rejects(
    withRequiredChild(child, 'clean exit auth', new AbortController().signal, async (signal) => {
      await ready;
      const aborted = once(signal, 'abort');
      child.send('exit');
      await aborted;
      return 'PASS';
    }),
    /clean exit auth unexpectedly exited: code=0/,
  );
});

test('unexpected signal termination after readiness fails the run', { timeout: 15000 }, async (t) => {
  const { child, ready } = childFixture(t);
  await assert.rejects(
    withRequiredChild(child, 'signalled auth', new AbortController().signal, async (signal) => {
      await ready;
      const aborted = once(signal, 'abort');
      child.kill('SIGTERM');
      await aborted;
      return 'PASS';
    }),
    /signalled auth unexpectedly exited/,
  );
});

test('test failure remains the primary failure with a live required child', { timeout: 15000 }, async (t) => {
  const { child, ready } = childFixture(t);
  await assert.rejects(
    withRequiredChild(child, 'live auth', new AbortController().signal, async (signal) => {
      await ready;
      await runNode(['-e', 'process.exit(19)'], process.env, 10000, [], signal);
    }),
    /Node child failed: exit=19/,
  );
  assert(child.exitCode !== null || child.signalCode !== null);
});

test('controlled teardown closes the required child without changing PASS', { timeout: 15000 }, async (t) => {
  const { child, ready } = childFixture(t);
  const parent = new AbortController();
  const result = await withRequiredChild(child, 'successful auth', parent.signal, async () => {
    await ready;
    return 'PASS';
  });
  assert.equal(result, 'PASS');
  assert(child.exitCode !== null || child.signalCode !== null);
  assert.equal(child.listenerCount('exit'), 0);
  assert.equal(child.listenerCount('error'), 0);
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
});

test('whole-run cancellation keeps its reason and terminates both owned processes', { timeout: 15000 }, async (t) => {
  const { child, ready } = childFixture(t);
  const parent = new AbortController();
  const reason = new Error('operator cancelled the fixture');
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  await assert.rejects(
    withRequiredChild(child, 'cancelled auth', parent.signal, async (signal) => {
      await ready;
      const running = runNode(['-e', 'setInterval(() => {}, 1000);'], process.env, 10000, children, signal);
      parent.abort(reason);
      await running;
    }),
    (error) => error === reason,
  );
  assert.equal(children.length, 1);
  assert([...children, child].every((owned) => owned.exitCode !== null || owned.signalCode !== null));
});

test('exit observed at test completion still fails before the teardown boundary', { timeout: 15000 }, async (t) => {
  const { child, ready } = childFixture(t);
  await assert.rejects(
    withRequiredChild(child, 'completion race', new AbortController().signal, async () => {
      await ready;
      const exit = once(child, 'exit');
      child.send('exit');
      await exit;
      return 'PASS at the same completion boundary';
    }),
    /completion race unexpectedly exited/,
  );
});

test('spawn failure is reported and does not leave a live child or listeners', { timeout: 15000 }, async () => {
  const child = spawn(path.join(os.tmpdir(), 'm0-f-nonexistent-binary-' + process.pid), [], { windowsHide: true });
  await assert.rejects(
    withRequiredChild(child, 'missing auth', new AbortController().signal, (signal) =>
      waitFor(() => new Promise(() => {}), 'missing process', 10000, signal),
    ),
    /missing auth spawn error.*ENOENT/,
  );
  assert.equal(child.listenerCount('error'), 0);
});

test('test child deadline terminates it and reports a failure instead of PASS', { timeout: 15000 }, async () => {
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  await assert.rejects(runNode(['-e', 'setInterval(() => {}, 1000);'], process.env, 100, children), /exceeded/);
  assert(children.every((child) => child.exitCode !== null || child.signalCode !== null));
});

test('fixture cleanup failure retains the original test failure and removes signal listeners', async () => {
  const primary = new Error('original Jest failure');
  const cleanup = new Error('owned cleanup failed');
  const controller = new AbortController();
  const signals = new EventEmitter();
  await assert.rejects(
    runWithContext(
      {
        signal: controller.signal,
        abort: () => controller.abort(),
        cleanup: async () => {
          throw cleanup;
        },
        children: [],
      },
      async () => {
        throw primary;
      },
      signals,
      () => {},
    ),
    (error) => {
      assert(error instanceof AggregateError);
      assert.equal(error.cause, primary);
      assert.deepEqual(error.errors, [primary, cleanup]);
      return true;
    },
  );
  assert.equal(signals.listenerCount('SIGINT'), 0);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});
