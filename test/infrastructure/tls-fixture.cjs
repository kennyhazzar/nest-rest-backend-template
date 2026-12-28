const { execFileSync } = require('node:child_process');
const { writeFileSync, existsSync, chmodSync } = require('node:fs');
const { join } = require('node:path');
const { randomBytes } = require('node:crypto');

// The entire directory belongs to a single disposable run. Never write into a build context.
const windowsOpenSSL = join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'usr', 'bin', 'openssl.exe');
/** @param {string} directory @param {string} name */
function issueAuthority(directory, name) {
  /** @param {string[]} args */
  function openssl(...args) {
    execFileSync(process.platform === 'win32' && existsSync(windowsOpenSSL) ? windowsOpenSSL : 'openssl', args, {
      cwd: directory,
      stdio: 'ignore',
      timeout: 15000,
      windowsHide: true,
      env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' },
    });
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(name) || existsSync(join(directory, name + '.key'))) throw new Error('Invalid test CA');
  const caFile = join(directory, name + '.crt');
  const caKey = join(directory, name + '.key');
  openssl(
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-sha256',
    '-days',
    '2',
    '-subj',
    '/CN=' + name,
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
    '-keyout',
    caKey,
    '-out',
    caFile,
  );
  /** @param {string} leaf @param {string[]} dnsNames @param {'serverAuth'|'clientAuth'} usage @param {number} [days] */
  function issue(leaf, dnsNames, usage, days = 1) {
    const base = join(directory, leaf);
    const keyFile = base + '.key';
    const certFile = base + '.crt';
    if (!/^[a-zA-Z0-9_-]+$/.test(leaf) || existsSync(keyFile) || dnsNames.some((n) => !/^[*.a-zA-Z0-9-]+$/.test(n)))
      throw new Error('Invalid test leaf');
    openssl(
      'req',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-subj',
      '/CN=' + (dnsNames[0] || leaf),
      '-out',
      base + '.csr',
      '-keyout',
      keyFile,
    );
    chmodSync(keyFile, 0o600);
    writeFileSync(
      base + '.cnf',
      'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=' +
        usage +
        '\n' +
        (dnsNames.length ? 'subjectAltName=' + dnsNames.map((n) => 'DNS:' + n).join(',') + '\n' : ''),
      { flag: 'wx' },
    );
    if (days < 0) {
      // Some OpenSSL versions reject negative x509 -days. Issue a real expired
      // leaf with an ordered validity interval, using only this fixture's CA.
      writeFileSync(base + '.index', '', { flag: 'wx' });
      writeFileSync(
        base + '.ca.cnf',
        [
          '[ca]',
          'default_ca = fixture',
          '[fixture]',
          'database = ' + leaf + '.index',
          'serial = ' + leaf + '.serial',
          'new_certs_dir = .',
          'default_md = sha256',
          'policy = subject',
          '[subject]',
          'commonName = supplied',
        ].join('\n') + '\n',
        { flag: 'wx' },
      );
      openssl(
        'ca',
        '-batch',
        '-notext',
        '-rand_serial',
        '-config',
        base + '.ca.cnf',
        '-cert',
        caFile,
        '-keyfile',
        caKey,
        '-startdate',
        '200101000000Z',
        '-enddate',
        '200102000000Z',
        '-in',
        base + '.csr',
        '-extfile',
        base + '.cnf',
        '-out',
        certFile,
      );
      return { certFile, keyFile };
    }
    openssl(
      'x509',
      '-req',
      '-in',
      base + '.csr',
      '-CA',
      caFile,
      '-CAkey',
      caKey,
      '-set_serial',
      '0x' + randomBytes(16).toString('hex'),
      '-days',
      String(days),
      '-sha256',
      '-extfile',
      base + '.cnf',
      '-out',
      certFile,
    );
    return { certFile, keyFile };
  }
  return { caFile, issue };
}
module.exports = { issueAuthority };
