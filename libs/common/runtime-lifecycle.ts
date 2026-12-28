import { AsyncLocalStorage } from 'node:async_hooks';

type Hook = () => void;
type CloseHook = () => void | Promise<void>;
type Phase = 'starting' | 'serving' | 'draining' | 'settling' | 'closing' | 'stopped' | 'failed';

export interface ShutdownResult {
  failed: boolean;
  timedOut: boolean;
  activeCount: number;
}

/** One owner per process. Nest teardown starts only after the drain barrier. */
export class RuntimeLifecycle {
  private phase: Phase = 'starting';
  private readonly admission = new AbortController();
  private readonly cancel = new AbortController();
  private readonly readyHooks: Hook[] = [];
  private readonly drainHooks: Hook[] = [];
  private readonly closeHooks: CloseHook[] = [];
  private readonly forceHooks: Hook[] = [];
  private readonly tasks = new Set<{ kind: string }>();
  private readonly parent = new AsyncLocalStorage<{ kind: string }>();
  private completion?: Promise<ShutdownResult>;
  private notifyIdle?: Hook;
  private started = Infinity;
  private forced = false;
  private failed = false;
  private expired = false;
  private budget = 25_000;

  get accepting() {
    return this.phase === 'serving';
  }
  get activeCount() {
    return this.tasks.size;
  }
  get drainingSignal() {
    return this.admission.signal;
  }
  get signal() {
    return this.cancel.signal;
  }
  get budgetMs() {
    return this.budget;
  }
  remaining() {
    return Math.max(0, this.started + this.budget - 10_000 - performance.now());
  }

  configure(sendMs: number, rpcMs: number) {
    if (this.phase !== 'starting' || ![sendMs, rpcMs].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 120_000))
      throw new Error('RUNTIME_BUDGET_INVALID');
    this.budget = Math.max(25_000, sendMs + 15_000, rpcMs + 15_000);
  }

  onServing(cb: Hook) {
    if (this.accepting) cb();
    else if (this.phase === 'starting') this.readyHooks.push(cb);
  }
  onDrain(cb: Hook) {
    if (this.admission.signal.aborted) this.invoke(cb);
    else this.drainHooks.push(cb);
  }
  onClose(cb: CloseHook) {
    this.closeHooks.push(cb);
  }
  onForce(cb: Hook) {
    if (this.forced) this.invoke(cb);
    else this.forceHooks.push(cb);
  }

  serve() {
    if (this.phase !== 'starting') return false;
    this.phase = 'serving';
    for (const cb of this.readyHooks.splice(0)) {
      if (!this.accepting) break;
      cb();
    }
    return this.accepting;
  }

  /** Call after the caller's synchronous admission check. Child tasks can outlive
   * the client connection, including audit writes and cancelled RPC responses. */
  async track<T>(kind: string, run: () => Promise<T>): Promise<T> {
    const parent = this.parent.getStore();
    if (
      this.phase === 'closing' ||
      this.phase === 'stopped' ||
      this.phase === 'failed' ||
      (this.drainingSignal.aborted && (!parent || !this.tasks.has(parent)))
    )
      throw new Error('RUNTIME_CLOSING');
    const task = { kind };
    this.tasks.add(task);
    try {
      return await this.parent.run(task, run);
    } finally {
      this.tasks.delete(task);
      if (!this.tasks.size) this.notifyIdle?.();
    }
  }

  private invoke(cb: Hook) {
    try {
      cb();
    } catch {
      this.failed = true;
    }
  }

  private force() {
    if (this.forced) return;
    this.forced = true;
    this.cancel.abort();
    for (const cb of this.forceHooks.splice(0)) this.invoke(cb);
  }

  private async until(work: Promise<unknown>, reserveMs: number) {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, this.started + this.budget - reserveMs - performance.now()));
    });
    try {
      return await Promise.race([
        limit,
        work.then(
          () => true,
          () => {
            this.failed = true;
            return true;
          },
        ),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  stop(close: CloseHook = () => undefined): Promise<ShutdownResult> {
    if (this.completion) return this.completion;
    this.started = performance.now();
    this.phase = 'draining';
    // Publish the promise before a callback can recursively ask for shutdown.
    this.completion = Promise.resolve().then(() => this.finish(close));
    this.admission.abort();
    this.readyHooks.length = 0;
    for (const cb of this.drainHooks.splice(0)) this.invoke(cb);
    return this.completion;
  }

  private async finish(close: CloseHook): Promise<ShutdownResult> {
    const idle = new Promise<void>((resolve) => {
      this.notifyIdle = resolve;
      if (!this.tasks.size) resolve();
    });
    if (!(await this.until(idle, 10_000))) {
      this.expired = true;
      this.cancel.abort();
    }
    this.phase = 'settling';
    if (this.tasks.size && !(await this.until(idle, 5_000))) this.force();
    this.notifyIdle = undefined;
    this.phase = 'closing';
    // Wake blocked clients while their owners are still alive. The same
    // watchdog also covers a gRPC tryShutdown awaiting a disconnected peer.
    const watch = setTimeout(() => this.force(), Math.max(0, this.started + this.budget - 5_000 - performance.now()));
    try {
      const cleanup = Promise.allSettled(this.closeHooks.splice(0).map(async (cb) => cb()));
      const completed = cleanup.then((results) => {
        if (results.some((s) => s.status === 'rejected')) this.failed = true;
      });
      if (!(await this.until(completed, 3_000))) {
        this.expired = true;
        this.force();
      }
      if (!(await this.until(Promise.resolve().then(close), 1_000))) {
        this.expired = true;
        this.force();
      }
    } finally {
      clearTimeout(watch);
    }
    const failed = this.failed || this.expired || this.tasks.size > 0;
    this.phase = failed ? 'failed' : 'stopped';
    return { failed, timedOut: this.expired, activeCount: this.tasks.size };
  }
}
