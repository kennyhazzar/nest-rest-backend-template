import { AuthCookieJar } from '../e2e/utils/auth-cookie-jar';

describe('RFC6265 auth transport jar golden cases', () => {
  it('uses default paths and slash boundaries, host-only scope and exact tuple clearing', () => {
    const jar = new AuthCookieJar();
    jar.receive('auth=path', 'https://api.example/api/auth/login', 0);
    expect(jar.header('https://api.example/api/auth/refresh', 0)).toBe('auth=path');
    expect(jar.header('https://api.example/api/authn', 0)).toBe('');
    expect(jar.header('https://sibling.api.example/api/auth/refresh', 0)).toBe('');
    jar.receive('auth=root; Path=/', 'https://api.example/api/auth/login', 0);
    jar.receive('auth=; Max-Age=0; Path=/', 'https://api.example/api/auth/logout', 0);
    expect(jar.header('https://api.example/api/auth/refresh', 0)).toBe('auth=path');
    jar.receive('auth=; Max-Age=0; Path=/api/auth', 'https://api.example/api/auth/logout', 0);
    expect(jar.header('https://api.example/api/auth/refresh', 0)).toBe('');
  });

  it('treats Max-Age as seconds and gives it precedence over contradictory Expires', () => {
    const jar = new AuthCookieJar();
    jar.receive(
      'auth=one; Path=/; Max-Age=1; Expires=Wed, 01 Jan 2042 00:00:00 GMT',
      'https://api.example/login',
      1000,
    );
    expect(jar.header('https://api.example/', 1001)).toBe('auth=one');
    expect(jar.header('https://api.example/', 1999)).toBe('auth=one');
    expect(jar.header('https://api.example/', 2000)).toBe('');
    jar.receive('auth=two; Path=/; Expires=Wed, 01 Jan 2042 00:00:00 GMT', 'https://api.example/login', 2000);
    jar.receive(
      'auth=gone; Path=/; Max-Age=0; Expires=Wed, 01 Jan 2042 00:00:00 GMT',
      'https://api.example/logout',
      2000,
    );
    expect(jar.header('https://api.example/', 2000)).toBe('');
  });

  it('replaces values on the same tuple and enforces Secure/domain transport attributes', () => {
    const jar = new AuthCookieJar();
    jar.receive(
      ['auth=old; Domain=.example; Path=/; Secure', 'auth=new; Domain=.example; Path=/; Secure'],
      'https://api.example/login',
      0,
    );
    expect(jar.header('https://other.example/', 0)).toBe('auth=new');
    expect(jar.header('http://other.example/', 0)).toBe('');
    jar.receive('bad=value; Domain=evil.example; Path=/', 'https://api.example/', 0);
    expect(jar.value('bad', 'https://evil.example/', 0)).toBeUndefined();
  });
});
