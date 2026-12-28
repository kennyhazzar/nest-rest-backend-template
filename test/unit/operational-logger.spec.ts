import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { LoggerService } from '@nestjs/common';
import { Telemetry } from '@libs/observability/logger';
import { type ApplicationEvent, projectEvent, readEvent } from '@libs/observability/events';
import { advance, delivery, type RuleState } from '@libs/observability/rules';

const marker = 'credential-' + randomUUID();

function capture(service: 'backend' | 'auth-service' = 'backend') {
  const output: string[] = [];
  const log = new Telemetry(
    service,
    new Writable({
      write(chunk, _encoding, done) {
        output.push(chunk.toString());
        done();
      },
    }),
  );
  return { log, output };
}

it.each(['backend', 'auth-service'] as const)(
  'encodes only projected %s events even for unrestricted Nest arguments',
  async (service) => {
    const { log, output } = capture(service);
    const nest: LoggerService = log;
    log.log();
    expect(output).toHaveLength(0);
    log.configure('production', 'trace');
    const getter = jest.fn(() => marker);
    const object = Object.defineProperty({ event: 'diagnostic' }, 'code', { get: getter });
    const hostile = { event: 'diagnostic', code: 'NEST_DIAGNOSTIC', toJSON: getter };
    for (const payload of [hostile, object, new Error(marker), null, marker, { event: 'constructor' }]) {
      nest.log(payload, marker);
      nest.error(payload, marker, marker);
      nest.warn(payload, marker);
      nest.debug?.(payload);
      nest.verbose?.(payload);
      nest.fatal?.(payload);
      expect(projectEvent(payload)).toBeUndefined();
      log.emit(payload as ApplicationEvent);
    }
    nest.error('AUTH_PERSISTENCE_FAILURE');
    expect(await log.flush()).toBe(true);
    expect(getter).not.toHaveBeenCalled();
    expect(output.length).toBeGreaterThan(30);
    expect(output.some((line) => line.includes(marker))).toBe(false);
    for (const [index, line] of output.entries()) {
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(4096);
      expect(JSON.stringify(JSON.parse(line)) + '\n').toBe(line);
      expect(readEvent(JSON.parse(line))).toMatchObject({ v: 1, service, event: 'diagnostic', seq: index + 1 });
    }
    expect(readEvent(JSON.parse(output.at(-1)!))?.code).toBe('AUTH_PERSISTENCE_FAILURE');
  },
);

it('keeps mandatory events during silent logging and emits heartbeat updates until flush', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick'] });
  try {
    const { log, output } = capture();
    log.configure('production', 'silent');
    log.log();
    log.warn();
    log.verbose();
    expect(output).toHaveLength(0);
    log.lifecycle('ready', 'success', 10);
    log.worker('CONSUMER_READY');
    log.worker('TICK_COMPLETED', 13);
    log.startHeartbeat(() => ({ accepting: true, activeCount: 2 }));
    log.startHeartbeat(() => ({ accepting: false, activeCount: 1 }));
    log.worker('KEY_UNAVAILABLE');
    jest.advanceTimersByTime(15000);
    log.error(marker);
    expect(await log.flush()).toBe(true);
    jest.advanceTimersByTime(15000);
    const beats = output.map((line) => readEvent(JSON.parse(line))).filter((event) => event?.event === 'heartbeat');
    expect(beats).toHaveLength(2);
    expect(beats[0]).toMatchObject({ tick_age_ms: 0, consumer: 'ready', active_count: 2 });
    expect(beats[1]).toMatchObject({ tick_age_ms: 15000, consumer: 'paused', dropped_count: 0 });
  } finally {
    jest.useRealTimers();
  }
});

it('alerts on a worker that has never completed a tick, then clears after two fresh healthy samples', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick'] });
  try {
    const { log, output } = capture();
    log.configure('production', 'silent');
    log.worker('CONSUMER_PAUSED');
    log.worker('WORKER_ENABLED');
    log.startHeartbeat(() => ({ accepting: true, activeCount: 0 }));
    for (let i = 0; i < 12; i++) {
      log.worker('TICK_FAILED');
      if (i === 5) log.worker('CONSUMER_READY');
      jest.advanceTimersByTime(5000);
    }
    log.worker('TICK_COMPLETED');
    jest.advanceTimersByTime(30000);
    log.worker('CONSUMER_DISABLED');
    jest.advanceTimersByTime(15000);
    expect(await log.flush()).toBe(true);
    const beats = output.map((line) => readEvent(JSON.parse(line))).filter((event) => event?.event === 'heartbeat');
    expect(beats.map((beat) => beat.tick_age_ms)).toEqual([0, 15000, 30000, 45000, 60000, 15000, 30000, null]);
    const healthy = {
      overdueMs: 0,
      publishedAgeMs: 0,
      parkedCount: 0,
      invalidPublications: 0,
      expiredLeases: 0,
      expiredPreparing: 0,
      expiredDispatching: 0,
    };
    let state: RuleState | undefined;
    const states = beats.slice(0, -1).map((beat, i) => {
      state = advance(state, delivery(healthy, beat.tick_age_ms ?? undefined, true), i * 15000, randomUUID()).state;
      return state.state;
    });
    expect(states).toEqual(['normal', 'normal', 'normal', 'pending', 'firing', 'firing', 'resolved']);
  } finally {
    jest.useRealTimers();
  }
});

it('reserves shutdown capacity under a stalled sink and bounds the flush wait', async () => {
  const output: string[] = [];
  let release: () => void = () => {};
  const sink = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, done) {
      output.push(chunk.toString());
      if (output.length === 1) release = done;
      else done();
    },
  });
  const log = new Telemetry('backend', sink);
  log.configure('production');
  for (let i = 0; i < 5000; i++) log.log();
  log.lifecycle('exit', 'success', 7, 0, 25000);
  expect(await log.flush(1)).toBe(false);
  expect(output).toHaveLength(1);
  release();
  expect(await log.flush(2000)).toBe(true);
  expect(Buffer.byteLength(output.join(''))).toBeLessThanOrEqual(256 * 1024);
  const end = readEvent(JSON.parse(output.at(-1)!));
  expect(end?.event).toBe('lifecycle');
  if (end?.event === 'lifecycle') expect(end.dropped_count).toBeGreaterThan(0);
});
it('propagates a broken sink to shutdown without logging the underlying error recursively', async () => {
  const sink = new Writable({
    write(_chunk, _encoding, done) {
      done(new Error(marker));
    },
  });
  const log = new Telemetry('auth-service', sink);
  log.configure('production');
  log.worker('CONSUMER_DISABLED');
  expect(await log.flush()).toBe(false);
  log.worker('CONSUMER_PAUSED');
  expect(await log.flush()).toBe(false);
});
