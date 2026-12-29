import { describe, expect, it, vi } from 'vitest';
import { addressRefusal, HostReach, type PageRequest, requestRefusal, siteOf } from '../src/browser/site';

describe('which site an address belongs to', () => {
  it.each([
    ['https://example.com/a?b', 'example.com'],
    ['https://www.example.com/', 'example.com'],
    ['https://example.com:443/', 'example.com'],
    ['https://EXAMPLE.com./', 'example.com'],
    ['http://example.com/', 'example.com:80'],
    ['https://example.com:8443/', 'example.com:8443'],
    ['https://pay.example.com/', 'pay.example.com'],
    ['https://www.com/', 'www.com'],
    ['http://93.184.216.34/', '93.184.216.34:80'],
  ])('%s is %s', (address, key) => {
    expect(siteOf(address)).toEqual({ key, local: false });
  });

  it.each([
    ['http://localhost:3000/x', 'localhost:3000'],
    ['http://127.0.0.1:3000/', 'localhost:3000'],
    ['http://[::1]:3000/', 'localhost:3000'],
    ['http://app.localhost:3000/', 'localhost:3000'],
    ['https://localhost/', 'localhost:443'],
  ])('%s is the server on port %s of this Mac', (address, key) => {
    expect(siteOf(address)).toEqual({ key, local: true });
  });

  it.each(['about:blank', 'chrome://settings', 'file:///etc/passwd', 'data:text/html,x', '', 'nonsense'])(
    '%s has none',
    (address) => expect(siteOf(address)).toBeUndefined(),
  );
});

describe('which addresses the browser never opens', () => {
  it.each(['https://example.com/', 'http://localhost:3000/', 'http://[::1]/', 'http://a.localhost/'])(
    '%s may be opened',
    (address) => expect(addressRefusal(address)).toBeUndefined(),
  );

  it.each([
    ['file:///etc/passwd', 'http and https'],
    ['javascript:alert(1)', 'http and https'],
    ['chrome://settings', 'http and https'],
    ['http://192.168.1.1/', 'local network'],
    ['http://169.254.169.254/latest', 'local network'],
    ['http://127.0.0.2/', 'local network'],
    ['http://0.0.0.0:3000/', 'local network'],
    ['http://router/', 'local network'],
    ['http://printer.local/', 'local network'],
    ['http://[::ffff:10.0.0.1]/', 'local network'],
    ['http://2130706434/', 'local network'],
    ['https://user:secret@example.com/', 'user name and password'],
    ['not an address', 'not a web address'],
  ])('%s is refused: %s', (address, why) => {
    expect(addressRefusal(address)).toContain(why);
  });
});

describe('where a host leads', () => {
  const names: Record<string, string[]> = {
    'example.com': ['93.184.216.34'],
    'rebind.example.com': ['93.184.216.34', '10.0.0.5'],
    'lvh.example.com': ['127.0.0.1'],
  };
  const reach = () => {
    const resolve = vi.fn(async (host: string) => names[host] ?? Promise.reject(new Error('no such host')));
    return { hosts: new HostReach(resolve), resolve };
  };

  it.each([
    ['https://example.com/', 'public'],
    ['https://rebind.example.com/', 'private'],
    ['https://lvh.example.com/', 'private'],
    ['https://gone.example.com/', 'unknown'],
    ['http://localhost:3000/', 'local'],
    ['http://10.0.0.1/', 'private'],
    ['http://93.184.216.34/', 'public'],
    ['nonsense', 'unknown'],
  ])('%s is %s', async (address, expected) => {
    expect(await reach().hosts.of(address)).toBe(expected);
  });

  it('looks a name up once for the many files of a page', async () => {
    const { hosts, resolve } = reach();
    await Promise.all([hosts.of('https://example.com/a'), hosts.of('https://example.com/b')]);
    await hosts.of('https://example.com/c');
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});

describe('which requests of a page go out', () => {
  const ask = (r: Partial<PageRequest>) =>
    requestRefusal({
      url: 'https://example.com/',
      reach: 'public',
      kind: 'part',
      from: [],
      allowed: () => false,
      ...r,
    });
  const LOCAL = { url: 'http://localhost:3000/', reach: 'local' } as const;
  const PAGE = 'https://example.com/';
  const DEV = 'http://localhost:3000/';

  it('lets a page load what is public', () => {
    expect(ask({ from: [PAGE] })).toBeUndefined();
    expect(ask({ kind: 'frame', from: [PAGE] })).toBeUndefined();
    expect(ask({ kind: 'page' })).toBeUndefined();
  });

  it.each(['page', 'frame', 'part'] as const)('never lets a %s reach a private address', (kind) => {
    const allowed = () => true;
    expect(ask({ kind, url: 'http://10.0.0.1/', reach: 'private', from: [DEV], allowed })).toContain('local network');
    expect(ask({ kind, url: 'https://x.example.com/', reach: 'unknown', from: [DEV], allowed })).toContain('looked up');
  });

  it('opens a port of this Mac only once the owner allowed it', () => {
    expect(ask({ ...LOCAL, kind: 'page' })).toContain('use open');
    expect(ask({ ...LOCAL, kind: 'page', allowed: (key) => key === 'localhost:3000' })).toBeUndefined();
    expect(ask({ ...LOCAL, kind: 'page', allowed: (key) => key === 'localhost:4000' })).toContain('use open');
  });

  it('lets no public page lead to a port of this Mac that has a yes, however it does', () => {
    const page = { ...LOCAL, kind: 'page', allowed: () => true } as const;
    const cant = "a page from the internet can't lead there: use open with that address";
    expect(ask({ ...page, from: [PAGE] })).toContain(cant); // a link or a redirect without a word of where it is from
    expect(ask({ ...page, says: [PAGE] })).toContain(cant);
    expect(ask({ ...page, says: [DEV, PAGE] })).toContain(cant);
    expect(ask({ ...page, says: ['null'] })).toContain(cant); // a form in a sandboxed frame
    expect(ask({ ...page, from: ['an unknown address'] })).toContain(cant);
    expect(ask({ ...page, from: [DEV], wasPublic: true })).toContain(cant);
    expect(ask({ ...page, from: [DEV], says: [DEV], wasPublic: true })).toBeUndefined();
    expect(ask({ ...page, from: [DEV] })).toBeUndefined();
    expect(ask({ ...page, from: [PAGE], allowed: () => false })).toContain("hasn't allowed yet");
  });

  it('lets a page of this Mac lead on in its own site without a yes, as the owner went there', () => {
    const page = { ...LOCAL, kind: 'page' } as const;
    expect(ask({ ...page, from: [DEV] })).toBeUndefined();
    expect(ask({ ...page, from: ['http://127.0.0.1:3000/a'], says: [DEV] })).toBeUndefined();
    expect(ask({ ...page, from: ['http://localhost:4000/'] })).toContain("hasn't allowed yet");
    expect(ask({ ...page, from: [DEV], says: [PAGE] })).toContain("hasn't allowed yet");
    expect(ask({ ...page, from: [DEV], wasPublic: true })).toContain("hasn't allowed yet");
    expect(ask({ ...page, from: [DEV, PAGE] })).toContain("hasn't allowed yet");
  });

  it('lets a page of this Mac use its other servers', () => {
    expect(ask({ ...LOCAL, from: [DEV] })).toBeUndefined();
    expect(ask({ ...LOCAL, kind: 'frame', from: [DEV] })).toBeUndefined();
    expect(ask({ ...LOCAL, from: [DEV], says: ['http://localhost:4000/'] })).toBeUndefined();
  });

  it('keeps a public page off the servers of this Mac, whatever was allowed', () => {
    const allowed = () => true;
    for (const kind of ['frame', 'part'] as const) {
      expect(ask({ ...LOCAL, kind, from: [PAGE], allowed })).toContain("page from the internet can't");
      expect(ask({ ...LOCAL, kind, from: [DEV, PAGE], allowed })).toContain("page from the internet can't");
      expect(ask({ ...LOCAL, kind, from: [DEV], says: [PAGE], allowed })).toContain("page from the internet can't");
      expect(ask({ ...LOCAL, kind, from: [PAGE], says: [DEV], allowed })).toContain("page from the internet can't");
    }
  });

  it('judges a request from no known page by the origin it names, and refuses one that names none', () => {
    expect(ask({ ...LOCAL, says: [DEV] })).toBeUndefined();
    expect(ask({ ...LOCAL, says: [PAGE] })).toContain("page from the internet can't");
    expect(ask({ ...LOCAL })).toContain("page from the internet can't");
  });

  it('refuses a request without an origin while a public page has only just left the frame', () => {
    expect(ask({ ...LOCAL, from: [DEV], wasPublic: true })).toContain("page from the internet can't");
    expect(ask({ ...LOCAL, from: [DEV], wasPublic: true, says: [DEV] })).toBeUndefined();
  });
});
