const { X509Certificate, createPrivateKey } = require('node:crypto');
const { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } = require('node:fs');
const { isIP } = require('node:net');
const { isAbsolute, relative, sep } = require('node:path');
const { checkServerIdentity } = require('node:tls');

// A mounted secret may be a symlink to a versioned file under the same read-only root.
// Keep the initially validated bytes until process restart, even across a volume rotation.
const productionFiles = new Map();
const mount = '/run/secrets/template';
/** @returns {never} */
function invalid() {
  throw new Error('TLS_MATERIAL_INVALID');
}

/** @param {unknown} value @returns {string} */
function dnsHost(value) {
  if (
    typeof value !== 'string' ||
    value.length > 253 ||
    isIP(value) ||
    !value.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  )
    throw new Error('TLS_DNS_INVALID');
  // URL's host parser also recognises shortened, octal and hexadecimal IPv4.
  let hostname;
  try {
    hostname = new URL('https://' + value).hostname;
  } catch {
    throw new Error('TLS_DNS_INVALID');
  }
  if (hostname !== value || isIP(hostname)) throw new Error('TLS_DNS_INVALID');
  return value;
}

/** @param {string} path @param {boolean} key @returns {Buffer} */
function material(path, key) {
  if (typeof path !== 'string' || !isAbsolute(path)) return invalid();
  const production = process.env.APP_PROFILE === 'production' || process.env.NODE_ENV === 'production';
  const id = (key ? 'key:' : 'cert:') + path;
  if (production && productionFiles.has(id)) return productionFiles.get(id);
  try {
    const target = realpathSync(path);
    if (production) {
      const root = realpathSync(mount);
      for (const file of [path, target]) {
        const part = relative(root, file);
        if (!part || part === '..' || part.startsWith('..' + sep) || isAbsolute(part)) return invalid();
      }
    }
    const fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = fstatSync(fd);
      if (
        !info.isFile() ||
        !info.size ||
        info.size > (key ? 32768 : 262144) ||
        (key && production && (info.mode & 0o037) !== 0)
      )
        return invalid();
      const bytes = readFileSync(fd);
      if (bytes.length !== info.size) return invalid();
      if (production) productionFiles.set(id, bytes);
      return bytes;
    } finally {
      closeSync(fd);
    }
  } catch {
    return invalid();
  }
}

/** @param {Buffer} bytes @param {boolean} authority */
function certificates(bytes, authority) {
  const pem = bytes.toString('utf8');
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g);
  if (!blocks || blocks.reduce((s, b) => s.replace(b, ''), pem).trim()) return invalid();
  const now = Date.now();
  const certs = blocks.map((b, i) => {
    const cert = new X509Certificate(b);
    if (cert.ca !== (authority || i > 0) || !(Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo)))
      return invalid();
    return cert;
  });
  if (!authority)
    for (let i = 1; i < certs.length; i++) {
      if (!certs[i - 1].checkIssued(certs[i]) || !certs[i - 1].verify(certs[i].publicKey)) return invalid();
    }
  return certs[0];
}

/** @param {string} caFile @returns {Buffer} */
function caBundle(caFile) {
  try {
    const ca = material(caFile, false);
    certificates(ca, true);
    return ca;
  } catch {
    return invalid();
  }
}

/** @param {string} certFile @param {string} keyFile */
function keyPair(certFile, keyFile) {
  try {
    const cert = material(certFile, false);
    const key = material(keyFile, true);
    const leaf = certificates(cert, false);
    if (
      !/^\s*-----BEGIN ((?:RSA |EC )?PRIVATE KEY)-----[A-Za-z0-9+/=\r\n]+-----END \1-----\s*$/.test(
        key.toString('utf8'),
      ) ||
      !leaf.checkPrivateKey(createPrivateKey(key))
    )
      return invalid();
    return { cert, key };
  } catch {
    return invalid();
  }
}

/** @param {string} host @param {import('node:tls').PeerCertificate} peer @param {boolean} wildcards */
function identity(host, peer, wildcards) {
  try {
    if (
      !checkServerIdentity(host, peer) &&
      new X509Certificate(peer.raw).checkHost(host, { subject: 'never', wildcards })
    )
      return;
  } catch {
    /* Return the same opaque error for missing and malformed certificates. */
  }
  return new Error('TLS_IDENTITY_INVALID');
}

/** @param {string} host @param {import('node:tls').PeerCertificate} peer */
function verifyIdentity(host, peer) {
  return identity(host, peer, true);
}
/** @param {string} host @param {import('node:tls').PeerCertificate} peer */
function exactIdentity(host, peer) {
  return identity(host, peer, false);
}

/** @param {string} host @param {string} [caFile] @returns {import('node:tls').ConnectionOptions} */
function tlsOptions(host, caFile) {
  return {
    servername: dnsHost(host),
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    checkServerIdentity: verifyIdentity,
    ...(caFile === undefined ? {} : { ca: caBundle(caFile) }),
  };
}
module.exports = { dnsHost, tlsOptions, caBundle, keyPair, verifyIdentity, exactIdentity };
