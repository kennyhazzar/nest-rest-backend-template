// @ts-check
const { createServer, request } = require('node:https');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { issueAuthority } = require('./tls-fixture.cjs');
const { createStreamCheck, markerCheck } = require('./stream-check.cjs');

/** @typedef {typeof import('../../libs/observability/rules')} Rules */
/** @typedef {import('../../libs/observability/rules').Alert} Alert */
/** @typedef {import('../../libs/observability/rules').CaseSummary} CaseSummary */

function verifyScanner() {
  const marker = randomUUID() + '/%"';
  const leaks = markerCheck([marker]);
  for (const sample of [
    marker,
    Buffer.from(marker).toString('base64'),
    Buffer.from(marker).toString('hex'),
    encodeURIComponent(marker),
    JSON.stringify(marker),
    'Mime-Version: 1.0',
  ]) {
    if (!leaks(sample)) throw new Error('MARKER_CONTROL_FAILED');
    const check = createStreamCheck('backend', [marker]);
    const line = Buffer.from(sample + '\n');
    const middle = Math.floor(line.length / 2);
    check.stdout(line.subarray(0, middle));
    check.stdout(line.subarray(middle));
    let detected = false;
    try {
      check.finish([]);
    } catch (error) {
      detected = error instanceof Error && error.message === 'STREAM_MARKER_0';
    }
    if (!detected) throw new Error('STREAM_CONTROL_FAILED');
  }
  for (const service of ['backend', 'auth-service']) {
    const check = createStreamCheck(service, [marker]);
    const code = service === 'backend' ? 'BACKEND_BOOTSTRAP_FAILED' : 'AUTH_SERVICE_BOOTSTRAP_FAILED';
    check.stderr(Buffer.from(JSON.stringify({ v: 1, service, event: 'bootstrap_failed', code }) + '\n'));
    check.finish(['bootstrap_failed']);
  }
}

/** The integration suite supplies real SQL aggregates and performs the operator
 * decision only after the receiver acknowledges the initial revision. Standalone
 * checks run the same protocol against a synthetic case without a database.
 * @param {Rules} [supplied]
 * @param {{opened:CaseSummary, afterAcknowledgement:()=>Promise<CaseSummary>}} [episode]
 */
async function verifyDelivery(supplied, episode) {
  const scenario = episode ?? {
    opened: { open: 1, oldestMs: 1000, historyGap: false, newCases: 1 },
    afterAcknowledgement: async () => ({ open: 0, oldestMs: 0, historyGap: false, newCases: 0 }),
  };
  /** @type {Rules} */
  const rules = supplied ?? require(join(__dirname, '../../dist/apps/backend/libs/observability/rules.js'));
  if (!supplied) verifyScanner();
  const directory = mkdtempSync(join(tmpdir(), 'backend-alert-'));
  try {
    const authority = issueAuthority(directory, 'isolated');
    const certificate = authority.issue('receiver', ['localhost'], 'serverAuth');
    const ca = readFileSync(authority.caFile);
    const checkpoint = join(directory, 'outgoing.json');
    /** @type {Map<string,Alert>} */
    const received = new Map();
    const accepted = [];
    let attempts = 0;
    const server = createServer(
      { key: readFileSync(certificate.keyFile), cert: readFileSync(certificate.certFile) },
      (req, res) => {
        let body = '';
        req.on('error', () => res.destroy());
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          if (body.length + chunk.length > 1024) req.destroy();
          else body += chunk;
        });
        req.on('end', () => {
          try {
            const alert = JSON.parse(body);
            if (req.method !== 'POST' || !rules.isAlert(alert) || body !== JSON.stringify(alert)) {
              res.writeHead(400).end();
              return;
            }
            if (++attempts === 1) {
              res.writeHead(503).end();
              return;
            }
            if ((received.get(alert.incident_id)?.revision ?? 0) < alert.revision) {
              received.set(alert.incident_id, alert);
              accepted.push(alert.runbook_code + '/' + alert.state);
            }
            if (attempts === 2) {
              res.destroy();
              return;
            }
            res.writeHead(204).end();
          } catch {
            res.writeHead(400).end();
          }
        });
      },
    );
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('RECEIVER_ADDRESS');
      const port = address.port;
      /** @param {Alert} alert */
      const post = (alert) =>
        new Promise((resolve) => {
          const req = request(
            {
              host: '127.0.0.1',
              port,
              servername: 'localhost',
              method: 'POST',
              ca,
              rejectUnauthorized: true,
              agent: false,
              signal: AbortSignal.timeout(3000),
            },
            (res) => {
              res.once('end', () => resolve(res.statusCode));
              res.once('error', () => resolve(0));
              res.resume();
            },
          );
          req.once('error', () => resolve(0));
          req.end(JSON.stringify(alert));
        });
      const now = Date.now();
      const elapsed = performance.now();
      const incident = randomUUID();
      const first = rules.advance(undefined, rules.smtp(scenario.opened), now, incident);
      if (first.message?.state !== 'firing') throw new Error('RECEIVER_FIRST');
      writeFileSync(checkpoint, JSON.stringify(first), { flag: 'wx', mode: 0o600 });
      if ((await post(first.message)) !== 503 || (await post(first.message)) !== 0)
        throw new Error('RECEIVER_FAILURE_CONTROL');
      // Restart the sender after the receiver committed the revision but lost the HTTP response.
      const restored = JSON.parse(readFileSync(checkpoint, 'utf8'));
      if (
        !rules.isAlert(restored.message) ||
        (await post(restored.message)) !== 204 ||
        accepted.length !== 1 ||
        received.get(incident)?.state !== 'firing' ||
        received.get(incident)?.revision !== 1 ||
        received.get(incident)?.count !== scenario.opened.open
      )
        throw new Error('RECEIVER_RETRY');
      const missing = rules.advance(restored.state, rules.smtp(undefined), now + 15000, randomUUID());
      if (missing.message || missing.state.state !== 'firing') throw new Error('RECEIVER_MISSING');
      const afterDecision = await scenario.afterAcknowledgement();
      const resolved = rules.advance(missing.state, rules.smtp(afterDecision), now + 30000, randomUUID());
      if (
        resolved.message?.state !== 'resolved' ||
        (await post(resolved.message)) !== 204 ||
        (await post(first.message)) !== 204 ||
        received.get(incident)?.state !== 'resolved' ||
        received.get(incident)?.revision !== 2 ||
        received.get(incident)?.count !== 0 ||
        accepted.join(',') !== 'RECONCILE_SMTP/firing,RECONCILE_SMTP/resolved'
      )
        throw new Error('RECEIVER_RECOVERY');
      const silent = rules.advance(undefined, rules.observation(false, 45000, 0, false), now + 45000, randomUUID());
      if (
        !silent.message ||
        (await post(silent.message)) !== 204 ||
        accepted.at(-1) !== 'CHECK_SOURCES/firing' ||
        performance.now() - elapsed > 30000
      )
        throw new Error('RECEIVER_WATCHDOG');
    } finally {
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

module.exports = { verifyDelivery };
