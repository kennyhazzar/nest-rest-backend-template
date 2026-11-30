// @ts-check
const { randomInt } = require('node:crypto');

/** @param {string} input */
function parseCidr(input) {
  const match = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\/(\d{1,2})$/.exec(input);
  if (!match) throw new Error('Test network CIDR must be a canonical IPv4 network');
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  if (octets.some((n) => n > 255) || prefix < 8 || prefix > 28)
    throw new Error('Test network CIDR prefix must be /8 through /28');
  const base = octets.reduce((n, octet) => n * 256 + octet, 0);
  const size = 2 ** (32 - prefix);
  if (base % size !== 0) throw new Error('Test network CIDR has host bits set');
  const end = base + size;
  const permitted = [
    [0x0a000000, 2 ** 24],
    [0xac100000, 2 ** 20],
    [0xc0a80000, 2 ** 16],
    [0xc6120000, 2 ** 17],
  ];
  if (!permitted.some(([start, length]) => base >= start && end <= start + length)) {
    throw new Error('Test network CIDR must be inside RFC1918 or 198.18.0.0/15');
  }
  return { source: input, base, count: size / 16 };
}

/** Validate before creating any resource. Explicit range bypasses automatic allocation.
 * @param {NodeJS.ProcessEnv} [env]
 */
function networkPolicy(env = process.env) {
  return {
    explicit: env.M0_TEST_NETWORK_CIDR === undefined ? undefined : parseCidr(env.M0_TEST_NETWORK_CIDR),
    fallback:
      env.M0_TEST_NETWORK_FALLBACK_CIDR === 'none'
        ? undefined
        : parseCidr(env.M0_TEST_NETWORK_FALLBACK_CIDR ?? '198.18.0.0/15'),
  };
}

/** @param {number} address */
function addressText(address) {
  return [24, 16, 8, 0].map((shift) => Math.floor(address / 2 ** shift) % 256).join('.');
}

/** All creates are sequential and awaited; Docker still arbitrates overlap.
 * @param {(subnet?:string) => Promise<string>} create
 * @param {ReturnType<typeof networkPolicy>} policy
 * @param {(message:string) => void} [log]
 * @param {(max:number) => number} [random]
 */
async function allocateNetwork(create, policy, log = console.warn, random = randomInt) {
  let range = policy.explicit;
  if (!range) {
    try {
      return await create();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !/all predefined address pools have been fully subnetted|could not find an available.*address pool among the defaults/i.test(
          message,
        )
      )
        throw error;
      range = policy.fallback;
      if (!range)
        throw new Error('Docker automatic address pool exhausted; test fallback is disabled', { cause: error });
      log(
        `Docker automatic address pool exhausted; using test fallback ${range.source}. Host/VPN routes are not checked.`,
      );
    }
  }
  const start = random(range.count);
  /** @type {unknown} */
  let cause;
  const attempts = Math.min(16, range.count);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const subnet = addressText(range.base + ((start + attempt) % range.count) * 16) + '/28';
    try {
      return await create(subnet);
    } catch (error) {
      cause = error;
      if (!(error instanceof Error) || !/overlap/i.test(error.message)) throw error;
    }
  }
  throw new Error(`Unable to allocate test network from ${range.source} after ${attempts} overlap attempts`, { cause });
}

module.exports = { networkPolicy, allocateNetwork };
