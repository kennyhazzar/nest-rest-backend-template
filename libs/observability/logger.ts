import { randomUUID } from 'node:crypto';
import { writeSync } from 'node:fs';
import type { Writable } from 'node:stream';
import { setLogger } from '@grpc/grpc-js';
import type { LoggerService } from '@nestjs/common';
import pino, { type Level } from 'pino';
import { elapsedMs, isLevel, projectEvent, type ApplicationEvent, type Service, type WorkerCode } from './events';

const maximumBytes = 256 * 1024;
const reserve = 16 * 1024;
type Lifecycle = Extract<ApplicationEvent, { event: 'lifecycle' }>;
type Status = { accepting: boolean; activeCount: number };
type Consumer = Extract<ApplicationEvent, { event: 'heartbeat' }>['consumer'];

/** Writes are byte-bounded, including writes handed to Node but awaiting callbacks. */
class Output {
  private queue: string[] = [];
  private pending = 0;
  private blocked = false;
  private failed = false;
  private waiters = new Set<(ok: boolean) => void>();
  dropped = 0;
  constructor(private readonly stream: Writable) {
    stream.on('error', this.fail);
  }

  private fail = () => {
    this.failed = true;
    this.queue = [];
    this.finish(false);
  };
  private finish(ok: boolean) {
    for (const done of this.waiters) done(ok);
  }
  write(line: string, priority: boolean) {
    const size = Buffer.byteLength(line);
    if (this.failed || size > 4096 || this.pending + size > maximumBytes - (priority ? 0 : reserve)) {
      this.dropped++;
      return;
    }
    this.pending += size;
    this.queue.push(line);
    this.pump();
  }
  private pump = () => {
    while (!this.blocked && this.queue.length) {
      const line = this.queue.shift()!;
      try {
        this.blocked = !this.stream.write(line, (error) => {
          if (error) return this.fail();
          this.pending -= Buffer.byteLength(line);
          if (!this.pending) this.finish(true);
        });
        if (this.blocked)
          this.stream.once('drain', () => {
            this.blocked = false;
            this.pump();
          });
      } catch {
        this.fail();
      }
    }
  };
  async flush(limitMs: number): Promise<boolean> {
    if (this.failed || !this.pending) return !this.failed;
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), Math.max(0, limitMs));
      this.waiters.add(done);
    });
  }
}

export class Telemetry implements LoggerService {
  private readonly output: Output;
  private readonly logJson: pino.Logger;
  private readonly boot = randomUUID();
  private seq = 0;
  private active = false;
  private priority = false;
  private min = 30;
  private timer?: NodeJS.Timeout;
  private consumer: Consumer = 'disabled';
  private tickReference?: number;
  private restore?: () => void;

  constructor(
    private readonly service: Service,
    stream: Writable = process.stdout,
  ) {
    this.output = new Output(stream);
    this.logJson = pino(
      {
        base: null,
        timestamp: false,
        level: 'trace',
        formatters: { level: (level) => ({ level }) },
      },
      { write: (line) => this.output.write(line, this.priority) },
    );
  }
  /** Installed by service entrypoints only. Leave raw stdio methods and the test harness untouched. */
  install() {
    const original = {
      error: console.error,
      warn: console.warn,
      log: console.log,
      info: console.info,
      debug: console.debug,
      trace: console.trace,
    };
    this.restore = () => Object.assign(console, original);
    const sdk = (level: Level) => () => this.diagnostic('SDK_DIAGNOSTIC', level);
    Object.assign(console, {
      error: sdk('error'),
      warn: sdk('warn'),
      log: sdk('info'),
      info: sdk('info'),
      debug: sdk('debug'),
      trace: sdk('trace'),
    });
    process.once('uncaughtException', () => {
      try {
        writeSync(
          2,
          JSON.stringify({ ...this.envelope(), level: 'fatal', event: 'diagnostic', code: 'RUNTIME_FAILURE' }) + '\n',
        );
      } finally {
        process.exit(1);
      }
    });
  }
  configure(environment: string, level = 'info') {
    this.active = environment === 'production';
    if (!this.active) {
      this.restore?.();
      return;
    }
    this.min = isLevel(level) ? pino.levels.values[level] : Infinity;
    setLogger({
      error: () => this.diagnostic('RPC_DIAGNOSTIC', 'error'),
      info: () => this.diagnostic('RPC_DIAGNOSTIC', 'info'),
      debug: () => this.diagnostic('RPC_DIAGNOSTIC', 'debug'),
    });
  }
  private envelope() {
    return { v: 1, time: new Date().toISOString(), service: this.service, boot_id: this.boot, seq: ++this.seq };
  }
  private diagnostic(code: Extract<ApplicationEvent, { event: 'diagnostic' }>['code'], level: Level) {
    if (pino.levels.values[level] >= this.min || level === 'error' || level === 'fatal')
      this.emit({ event: 'diagnostic', code }, level);
  }
  log() {
    this.diagnostic('NEST_DIAGNOSTIC', 'info');
  }
  warn() {
    this.diagnostic('NEST_DIAGNOSTIC', 'warn');
  }
  error(value?: unknown) {
    // Retain only finite, reviewed Nest error codes. Ignore stack and context arguments.
    const code = typeof value === 'string' ? projectEvent({ event: 'diagnostic', code: value }) : undefined;
    this.diagnostic(code?.event === 'diagnostic' ? code.code : 'NEST_DIAGNOSTIC', 'error');
  }
  fatal() {
    this.diagnostic('NEST_DIAGNOSTIC', 'fatal');
  }
  debug() {
    this.diagnostic('NEST_DIAGNOSTIC', 'debug');
  }
  verbose() {
    this.diagnostic('NEST_DIAGNOSTIC', 'trace');
  }
  emit(input: ApplicationEvent, level: Level = 'info') {
    if (!this.active) return;
    const event = projectEvent(input);
    if (!event || !isLevel(level)) {
      this.priority = true;
      this.logJson.error({ ...this.envelope(), event: 'diagnostic', code: 'INVALID_EVENT' });
      return;
    }
    this.priority =
      event.event === 'heartbeat' || event.event === 'lifecycle' || level === 'error' || level === 'fatal';
    this.logJson[level]({ ...this.envelope(), ...event });
  }
  lifecycle(
    phase: Lifecycle['phase'],
    outcome: Lifecycle['outcome'],
    durationMs: number,
    activeCount = 0,
    budgetMs = 0,
  ) {
    this.emit({
      event: 'lifecycle',
      code: 'LIFECYCLE',
      phase,
      outcome,
      duration_ms: Math.round(durationMs),
      active_count: activeCount,
      dropped_count: this.output.dropped,
      budget_ms: Math.round(budgetMs),
    });
  }
  worker(code: WorkerCode, durationMs = 0) {
    // Measure from scheduler activation until the first success. A consumer reconnect
    // or failed reconciliation must never reset the age.
    if (code === 'WORKER_ENABLED') this.tickReference ??= performance.now();
    if (code === 'TICK_COMPLETED') this.tickReference = performance.now();
    if (code === 'CONSUMER_READY') this.consumer = 'ready';
    if (code === 'CONSUMER_PAUSED' || code === 'KEY_UNAVAILABLE' || code === 'WORKER_UNAVAILABLE')
      this.consumer = 'paused';
    if (code === 'CONSUMER_DISABLED') {
      this.consumer = 'disabled';
      this.tickReference = undefined;
    }
    this.emit({ event: 'worker', code, duration_ms: Math.round(durationMs) });
  }
  startHeartbeat(status: () => Status) {
    if (!this.active || this.timer) return;
    const beat = () => {
      const current = status();
      this.emit({
        event: 'heartbeat',
        code: 'HEARTBEAT',
        accepting: current.accepting,
        active_count: current.activeCount,
        consumer: this.consumer,
        tick_age_ms: this.tickReference === undefined ? null : elapsedMs(this.tickReference),
        dropped_count: this.output.dropped,
      });
    };
    this.timer = setInterval(beat, 15000).unref();
    beat();
  }
  flush(timeoutMs = 500) {
    clearInterval(this.timer);
    return this.output.flush(timeoutMs);
  }
  bootstrapFailed(): never {
    const code = this.service === 'backend' ? 'BACKEND_BOOTSTRAP_FAILED' : 'AUTH_SERVICE_BOOTSTRAP_FAILED';
    try {
      writeSync(2, JSON.stringify({ v: 1, service: this.service, event: 'bootstrap_failed', code }) + '\n');
    } finally {
      process.exit(1);
    }
  }
}

let installed: Telemetry | undefined;
export function installTelemetry(service: Service) {
  installed = new Telemetry(service);
  installed.install();
  return installed;
}
export function recordEvent(input: ApplicationEvent) {
  installed?.emit(input);
}
export function workerSignal(code: WorkerCode, durationMs?: number) {
  installed?.worker(code, durationMs);
}
