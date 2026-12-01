interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  expiresAt: number | null;
  order: number;
}

/** Narrow RFC6265 transport jar: path/domain/replacement/expiry only; no SameSite or public-suffix/browser simulation. */
export class AuthCookieJar {
  private readonly cookies = new Map<string, StoredCookie>();
  private order = 0;

  receive(headers: string | string[] | undefined, responseUrl: string, now = Date.now()): void {
    const url = new URL(responseUrl);
    for (const header of headers === undefined ? [] : Array.isArray(headers) ? headers : [headers]) {
      const [pair, ...attributes] = header.split(';');
      const delimiter = pair.indexOf('=');
      if (delimiter <= 0) continue;
      const name = pair.slice(0, delimiter).trim();
      const value = pair.slice(delimiter + 1).trim();
      const options = new Map(
        attributes.map((attribute) => {
          const index = attribute.indexOf('=');
          return index < 0
            ? [attribute.trim().toLowerCase(), '']
            : [attribute.slice(0, index).trim().toLowerCase(), attribute.slice(index + 1).trim()];
        }),
      );
      const configuredDomain = options.get('domain');
      const domain = configuredDomain?.replace(/^\./, '').toLowerCase() ?? url.hostname.toLowerCase();
      if (!domain || !(url.hostname === domain || url.hostname.endsWith(`.${domain}`))) continue;
      const pathOption = options.get('path');
      const lastSlash = url.pathname.lastIndexOf('/');
      const path = pathOption?.startsWith('/') ? pathOption : lastSlash <= 0 ? '/' : url.pathname.slice(0, lastSlash);
      const key = `${name}\n${domain}\n${path}`;
      const age = options.get('max-age');
      const seconds = age !== undefined && /^-?\d+$/.test(age) ? Number(age) : NaN;
      const date = options.has('expires') ? Date.parse(options.get('expires')!) : NaN;
      const expiresAt = Number.isSafeInteger(seconds)
        ? now + Math.max(0, seconds) * 1000
        : Number.isFinite(date)
          ? date
          : null;
      if (expiresAt !== null && expiresAt <= now) {
        this.cookies.delete(key);
        continue;
      }
      this.cookies.set(key, {
        name,
        value,
        domain,
        hostOnly: configuredDomain === undefined,
        path,
        secure: options.has('secure'),
        expiresAt,
        order: this.cookies.get(key)?.order ?? this.order++,
      });
    }
  }

  header(requestUrl: string, now = Date.now()): string {
    const url = new URL(requestUrl);
    const matching: StoredCookie[] = [];
    for (const [key, cookie] of this.cookies) {
      if (cookie.expiresAt !== null && cookie.expiresAt <= now) {
        this.cookies.delete(key);
        continue;
      }
      const domain = cookie.hostOnly
        ? url.hostname === cookie.domain
        : url.hostname === cookie.domain || url.hostname.endsWith(`.${cookie.domain}`);
      const path =
        url.pathname === cookie.path ||
        (url.pathname.startsWith(cookie.path) &&
          (cookie.path.endsWith('/') || url.pathname[cookie.path.length] === '/'));
      if (domain && path && (!cookie.secure || url.protocol === 'https:')) matching.push(cookie);
    }
    return matching
      .sort((left, right) => right.path.length - left.path.length || left.order - right.order)
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join('; ');
  }

  value(name: string, requestUrl: string, now = Date.now()): string | undefined {
    const pair = this.header(requestUrl, now)
      .split('; ')
      .find((cookie) => cookie.startsWith(`${name}=`));
    return pair?.slice(name.length + 1);
  }
}
