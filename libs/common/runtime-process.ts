import { installTelemetry, type Telemetry } from '../observability/logger';
import { RuntimeLifecycle } from './runtime-lifecycle';

type Start = (
  lifecycle: RuntimeLifecycle,
  telemetry: Telemetry,
  own: (close: () => Promise<void>) => void,
) => Promise<void>;

/** Executable service entrypoints only. CLI and Jest own their lifetimes separately. */
export async function runService(service: 'backend' | 'auth-service', start: Start) {
  const lifecycle = new RuntimeLifecycle();
  const telemetry = installTelemetry(service);
  let closeApp: (() => Promise<void>) | undefined;
  const started = performance.now();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const since = performance.now();
    const budget = lifecycle.budgetMs;
    const drain = lifecycle.stop(() => closeApp?.());
    const report = (phase: 'drain' | 'close' | 'exit', outcome: 'success' | 'started' | 'timeout' | 'failed') =>
      telemetry.lifecycle(phase, outcome, performance.now() - since, lifecycle.activeCount, budget);
    report('drain', 'started');
    let exitReported = false;
    // Keep this armed even after app.close to catch leaked handles.
    setTimeout(() => {
      if (!exitReported) report('exit', 'timeout');
      process.exit(1);
    }, budget).unref();
    void drain
      .then(async (result) => {
        report('close', result.timedOut ? 'timeout' : result.failed ? 'failed' : 'success');
        const flushed = await telemetry.flush();
        process.exitCode = flushed && !result.failed && !process.exitCode ? 0 : 1;
        // Only a quiescent event loop proves the service released all handles.
        process.once('beforeExit', () => {
          exitReported = true;
          report('exit', process.exitCode ? 'failed' : 'success');
          void telemetry.flush().then((ok) => {
            if (!ok) process.exitCode = 1;
          });
        });
      })
      .catch(() => {
        process.exitCode = 1;
      });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    await lifecycle.track('startup', () =>
      start(lifecycle, telemetry, (close) => {
        closeApp = close;
      }),
    );
    if (lifecycle.serve()) {
      telemetry.lifecycle('ready', 'success', performance.now() - started, lifecycle.activeCount, lifecycle.budgetMs);
      telemetry.startHeartbeat(() => ({ accepting: lifecycle.accepting, activeCount: lifecycle.activeCount }));
    }
  } catch (error) {
    if (stopping && error === lifecycle.drainingSignal.reason) return;
    process.exitCode = 1;
    if (!stopping) {
      // A broken profile must produce just the bounded bootstrap diagnostic.
      const watchdog = setTimeout(() => telemetry.bootstrapFailed(), lifecycle.budgetMs).unref();
      await lifecycle.stop(() => closeApp?.());
      clearTimeout(watchdog);
    }
    telemetry.bootstrapFailed();
  }
}
