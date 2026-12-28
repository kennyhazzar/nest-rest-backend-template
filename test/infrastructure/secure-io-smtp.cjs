// @ts-check
const assert = require('node:assert/strict');
const net = require('node:net');
const tls = require('node:tls');
const { readFileSync } = require('node:fs');
const { ConfigService } = require('@nestjs/config');
const { issueAuthority } = require('./tls-fixture.cjs');

/** @typedef {{send:(message: {to:{address:string}[],subject:string,text:string}, options:{signal:AbortSignal}) => Promise<{outcome:string,accepted?:string[],rejected?:unknown[]}>, onModuleDestroy:()=>Promise<void>}} Provider */
/** @typedef {new (config:ConfigService) => Provider} ProviderClass */
/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Context */

/**
 * A loopback-only SMTP sink. Discard DATA immediately and keep counters, never MIME.
 * @param {Context} context
 * @param {ProviderClass} Provider
 * @param {string} untrustedCa
 */
async function checkSmtp(context, Provider, untrustedCa) {
  const message = { to: [{ address: 'recipient@example.test' }], subject: 'TLS delivery', text: 'synthetic test' };
  /** @param {Record<string, unknown>} settings @param {typeof message} [input] */
  async function send(settings, input = message) {
    const provider = new Provider(new ConfigService({ host: { environment: 'production' }, mailer: settings }));
    try {
      return await provider.send(input, { signal: context.signal });
    } finally {
      await provider.onModuleDestroy();
    }
  }

  const ca = issueAuthority(context.tempDir, 'smtp-ca');
  const leaf = ca.issue('smtp-server', ['localhost'], 'serverAuth');
  const foreign = ca.issue('smtp-foreign', ['foreign.invalid'], 'serverAuth');
  const keyPair = (/** @type {typeof leaf} */ cert) => ({
    cert: readFileSync(cert.certFile),
    key: readFileSync(cert.keyFile),
  });

  /** @param {'accepted'|'partial'|'lost'|'stalled'|'plaintext'|'wrongName'|'wrongCA'} situation */
  async function probe(situation) {
    const plaintext = situation === 'plaintext';
    let auth = 0,
      deliveries = 0,
      sessions = 0;
    /** @type {Set<net.Socket>} */
    const sockets = new Set();
    /** @param {net.Socket} socket */
    function track(socket) {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
    }
    /** @param {net.Socket} socket */
    function greet(socket) {
      sessions++;
      let buffer = '',
        body = false,
        rcpt = 0;
      socket.setEncoding('ascii');
      socket.on('data', (chunk) => {
        buffer += chunk;
        if (buffer.length > 65536) return socket.destroy();
        let end;
        while ((end = buffer.indexOf('\r\n')) !== -1) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (body) {
            if (line !== '.') continue;
            body = false;
            deliveries++;
            if (situation === 'lost') return socket.destroy();
            if (situation !== 'stalled') socket.write('250 accepted\r\n');
          } else if (line.startsWith('EHLO '))
            socket.write(plaintext ? '250-localhost\r\n250 AUTH PLAIN\r\n' : '250 localhost\r\n');
          else if (line.startsWith('STARTTLS')) socket.write('502 no encryption\r\n');
          else if (line.startsWith('AUTH')) {
            auth++;
            socket.write('535 forbidden\r\n');
          } else if (line.startsWith('MAIL FROM:')) socket.write('250 sender\r\n');
          else if (line.startsWith('RCPT TO:')) socket.write(++rcpt === 2 ? '550 rejected\r\n' : '250 recipient\r\n');
          else if (line === 'DATA') {
            body = true;
            socket.write('354 proceed\r\n');
          } else if (line === 'QUIT') socket.end('221 bye\r\n');
          else socket.write('502 unsupported\r\n');
        }
      });
      socket.write('220 localhost ESMTP\r\n');
    }
    const server = plaintext
      ? net.createServer(greet)
      : tls.createServer(keyPair(situation === 'wrongName' ? foreign : leaf), greet);
    server.on('connection', track);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(undefined));
    });
    try {
      const address = server.address();
      assert(address && typeof address !== 'string');
      const result = await send(
        {
          host: 'localhost',
          port: address.port,
          secure: !plaintext,
          requireTLS: plaintext,
          caFile: situation === 'wrongCA' ? untrustedCa : ca.caFile,
          from: 'sender@example.test',
          sendTimeoutMs: situation === 'stalled' ? 750 : 5000,
          ...(plaintext && { user: 'fixture', pass: 'fixture' }),
        },
        situation === 'partial' ? { ...message, to: [...message.to, { address: 'second@example.test' }] } : message,
      );
      assert.equal(auth, 0, 'AUTH must not be sent without required TLS');
      if (['plaintext', 'wrongName', 'wrongCA'].includes(situation)) {
        assert(result.outcome !== 'accepted');
        assert.equal(deliveries, 0);
        assert.equal(sessions, plaintext ? 1 : 0);
      } else {
        assert.equal(deliveries, 1, 'One attempt, including when the acknowledgement is lost');
        assert.equal(sessions, 1);
        assert.equal(result.outcome, ['lost', 'stalled'].includes(situation) ? 'unknown' : 'accepted');
        if (situation === 'partial') {
          assert.equal(result.accepted?.length, 1);
          assert.equal(result.rejected?.length, 1);
        }
      }
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve(undefined))));
    }
  }
  for (const situation of /** @type {const} */ ([
    'accepted',
    'partial',
    'lost',
    'stalled',
    'plaintext',
    'wrongName',
    'wrongCA',
  ]))
    await probe(situation);
}

module.exports = { checkSmtp };
