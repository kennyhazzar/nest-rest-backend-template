// @ts-check
const { join } = require('node:path');
const { isUtf8 } = require('node:buffer');

/** @param {readonly string[]} markers */
function markerCheck(markers) {
  const needles = [
    ...new Set(
      markers.flatMap((marker) => {
        if (!marker.length) throw new Error('STREAM_MARKER_INVALID');
        const bytes = Buffer.from(marker);
        return [
          marker,
          encodeURIComponent(marker),
          JSON.stringify(marker).slice(1, -1),
          bytes.toString('hex'),
          bytes.toString('base64'),
          bytes.toString('base64url'),
        ];
      }),
    ),
  ];
  /** @param {string} text */
  return (text) =>
    needles.some((item) => text.includes(item)) ||
    /mime-version:|content-transfer-encoding:|content-type:\s*multipart\//i.test(text);
}

/**
 * Attach to both pipes before starting the owned workload. Never forward a raw chunk,
 * assertion argument, parsed object or JSON.parse error to the test reporter.
 * @param {string} service
 * @param {readonly string[]} markers
 */
function createStreamCheck(service, markers) {
  /** @type {typeof import('../../libs/observability/events')} */
  const { readEvent, isService } = require(join(__dirname, '../../dist/apps/backend/libs/observability/events.js'));
  if (!isService(service)) throw new Error('STREAM_SERVICE_INVALID');
  const unsafe = markerCheck(markers);
  /** @type {Map<string,number>} */
  const counts = new Map();
  const phases = ['ready:success', 'drain:started', 'close:success', 'exit:success'];
  let phase = 0;
  let failure = '';
  /** @param {string} code */
  const reject = (code) => {
    failure ||= 'STREAM_' + code + '_' + seq;
  };
  let seq = 0;
  let boot = '';
  let done = false;
  let early = false;
  function channel(stderr = false) {
    let rest = Buffer.alloc(0);
    /** @param {Buffer} chunk */
    function push(chunk) {
      if (failure) return;
      if (done) return reject('AFTER_CLOSE');
      try {
        let start = 0;
        while (start < chunk.length) {
          const end = chunk.indexOf(10, start);
          const part = chunk.subarray(start, end === -1 ? chunk.length : end);
          if (rest.length + part.length >= 4096) return reject('OVERSIZE');
          rest = Buffer.concat([rest, part]);
          if (end === -1) break;
          if (!isUtf8(rest)) return reject('ENCODING');
          const line = rest.toString('utf8');
          rest = Buffer.alloc(0);
          start = end + 1;
          if (unsafe(line) || line.includes('\u001b')) return reject('MARKER');
          const value = JSON.parse(line);
          if (unsafe(JSON.stringify(value))) return reject('MARKER');
          if (line !== JSON.stringify(value)) return reject('JSON_FORM');
          if (stderr) {
            const code = service === 'backend' ? 'BACKEND_BOOTSTRAP_FAILED' : 'AUTH_SERVICE_BOOTSTRAP_FAILED';
            if (seq || early || line !== JSON.stringify({ v: 1, service, event: 'bootstrap_failed', code }))
              return reject('STDERR');
            early = true;
            counts.set('bootstrap_failed', 1);
            continue;
          }
          const event = readEvent(value);
          if (early || !event || event.service !== service || event.code === 'INVALID_EVENT') return reject('SCHEMA');
          if (
            event.seq !== seq + 1 ||
            (boot && boot !== event.boot_id) ||
            ('dropped_count' in event && event.dropped_count !== 0)
          )
            return reject('GAP');
          if (phase === phases.length) return reject('AFTER_EXIT');
          if (event.event === 'lifecycle') {
            if (phases[phase] !== event.phase + ':' + event.outcome || (phase >= 2 && event.active_count !== 0))
              return reject('PHASE_' + phase);
            phase++;
          }
          seq = event.seq;
          boot = event.boot_id;
          for (const key of [event.event, event.event + ':' + event.code]) counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      } catch {
        reject(stderr ? 'STDERR_JSON' : 'STDOUT_JSON');
      }
    }
    return { push, empty: () => rest.length === 0 };
  }
  const out = channel();
  const err = channel(true);
  return {
    stdout: out.push,
    stderr: err.push,
    /** @param {string} event @param {string} [code] */
    count(event, code) {
      return counts.get(code ? event + ':' + code : event) ?? 0;
    },
    /** @param {string[]} [required] */
    finish(required = ['lifecycle']) {
      done = true;
      if (!out.empty() || !err.empty()) reject('TRUNCATED');
      if (!counts.size) reject('EMPTY');
      const missing = required.findIndex((key) => !counts.has(key));
      if (missing >= 0) reject('MISSING_' + missing);
      if (required.includes('lifecycle') && (phase !== phases.length || !counts.has('heartbeat')))
        reject('LIFECYCLE_' + phase);
      if (failure) throw new Error(failure);
    },
  };
}
module.exports = { createStreamCheck, markerCheck };
