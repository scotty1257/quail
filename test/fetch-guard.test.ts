import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../src/config';
import { checkHop, guardedFetch, isPrivateAddress, isPrivateHost, type Net, systemNet } from '../src/tools/netguard';
import type { ToolContext, ToolResult } from '../src/tools/registry';
import { fetchReadable, fetchUrlTool } from '../src/tools/web';
import { HOLDS_NOTHING } from './helpers';

const hostOf = (url: string) => new URL(url).hostname;
const ctx: ToolContext = { cwd: '/tmp', config: {} as Config, signal: new AbortController().signal, ...HOLDS_NOTHING };

describe('isPrivateHost', () => {
  const asks: [string, string][] = [
    ['localhost', 'http://localhost:3000/'],
    ['localhost in capitals with a trailing dot', 'http://LOCALHOST./'],
    ['a name under .localhost', 'http://app.localhost/'],
    ['IPv4 loopback', 'http://127.0.0.1/'],
    ['the rest of 127/8', 'http://127.8.9.10/'],
    ['10/8', 'http://10.1.2.3/'],
    ['172.16/12, low end', 'http://172.16.0.1/'],
    ['172.16/12, high end', 'http://172.31.255.255/'],
    ['192.168/16', 'http://192.168.1.1/'],
    ['link-local and cloud metadata', 'http://169.254.169.254/latest/meta-data/'],
    ['CGNAT, low end', 'http://100.64.0.1/'],
    ['CGNAT, high end', 'http://100.127.255.255/'],
    ['IPv4 unspecified', 'http://0.0.0.0/'],
    ['IPv4 written as one decimal number', 'http://2130706433/'],
    ['IPv4 written in hex', 'http://0x7f.1/'],
    ['IPv4 written in octal', 'http://0177.0.0.1/'],
    ['IPv4 with missing parts', 'http://127.1/'],
    ['IPv6 loopback', 'http://[::1]/'],
    ['IPv6 unspecified', 'http://[::]/'],
    ['IPv6 link-local', 'http://[fe80::1]/'],
    ['IPv6 link-local, high end', 'http://[febf::1]/'],
    ['IPv6 unique-local fc', 'http://[fc00::1]/'],
    ['IPv6 unique-local fd', 'http://[fd12:3456::1]/'],
    ['IPv4-mapped loopback', 'http://[::ffff:127.0.0.1]/'],
    ['IPv4-mapped 10/8', 'http://[::ffff:10.0.0.1]/'],
    ['IPv4-mapped metadata', 'http://[::ffff:169.254.169.254]/'],
    ['IPv4-compatible loopback', 'http://[::127.0.0.1]/'],
    ['NAT64 of loopback', 'http://[64:ff9b::7f00:1]/'],
    ['a single-label name', 'http://intranet/'],
    ['an mDNS name', 'http://printer.local/'],
    ['the private-use .internal TLD', 'http://metadata.google.internal/'],
    ['the home network domain', 'http://router.home.arpa/'],
    ['the reserved .test TLD (local dev domains)', 'http://myapp.test/'],
  ];
  it.each(asks)('%s asks (%s)', (_, url) => expect(isPrivateHost(hostOf(url))).toBe(true));

  const runs: [string, string][] = [
    ['a public name', 'https://example.com/'],
    ['a public name with a trailing dot', 'https://example.com./'],
    ['a public IPv4 address', 'http://8.8.8.8/'],
    ['just below 172.16/12', 'http://172.15.255.255/'],
    ['just above 172.16/12', 'http://172.32.0.1/'],
    ['just below CGNAT', 'http://100.63.255.255/'],
    ['just above CGNAT', 'http://100.128.0.1/'],
    ['next to 192.168/16', 'http://192.169.0.1/'],
    ['a public IPv6 address', 'http://[2606:4700::1111]/'],
    ['IPv4-mapped public address', 'http://[::ffff:8.8.8.8]/'],
    ['NAT64 of a public address', 'http://[64:ff9b::808:808]/'],
    ['a name that only contains "localhost"', 'http://localhost.example.com/'],
  ];
  it.each(runs)('%s does not ask (%s)', (_, url) => expect(isPrivateHost(hostOf(url))).toBe(false));

  it('normalises raw IPv4 spellings and bracketed IPv6 given without a URL', () => {
    expect(isPrivateHost('2130706433')).toBe(true);
    expect(isPrivateHost('0x7f.1')).toBe(true);
    expect(isPrivateHost('[::1]')).toBe(true);
    expect(isPrivateHost('::1')).toBe(true);
    expect(isPrivateHost('999.1.1.1')).toBe(true); // unparseable: fails closed
  });
});

describe('isPrivateAddress (resolved addresses)', () => {
  it.each([
    ['10.0.0.5', true],
    ['fe80::1%en0', true],
    ['::ffff:192.168.0.1', true],
    ['::1', true],
    ['93.184.216.34', false],
    ['2606:4700::1111', false],
    ['not an address', true],
    // 6to4 (2002::/16) carries an IPv4 address in its second and third groups.
    ['2002:a9fe:a9fe::1', true],
    ['2002:7f00:1::', true],
    ['2002:808:808::1', false],
    // Teredo (2001:0::/32) carries the client's IPv4 address, inverted, in its last 32 bits: here 127.0.0.1.
    ['2001:0:4136:e378:8000:63bf:80ff:fffe', true],
    ['2001:0:4136:e378:8000:63bf:f7f7:f7f7', false],
  ])('%s → %s', (ip, expected) => expect(isPrivateAddress(ip)).toBe(expected));
});

describe('fetch_url alwaysAsk', () => {
  const ask = (url: string) => fetchUrlTool.alwaysAsk?.({ url }, ctx);
  it('asks for local and private targets in every mode', () => {
    expect(ask('http://localhost:3000')).toMatch(/local or private network address/);
    expect(ask('http://[::1]/')).toMatch(/local or private network address/);
    expect(ask('localhost:3000')).toMatch(/local or private network address/);
    expect(ask('http://169.254.169.254/latest/meta-data/')).toMatch(/local or private network address/);
  });
  it('lets public URLs through', () => {
    expect(ask('https://example.com')).toBeUndefined();
    expect(ask('https://8.8.8.8/')).toBeUndefined();
  });
});

describe('checkHop', () => {
  const u = (s: string) => new URL(s);
  it('refuses a first URL that is private when the user did not approve it', () => {
    expect(checkHop(u('http://localhost/'), false)).toMatchObject({ ok: false });
  });
  it('refuses a redirect from public space into private space', () => {
    const v = checkHop(u('http://127.0.0.1/'), false, u('https://example.com/'));
    expect(v).toMatchObject({ ok: false });
    expect(!v.ok && v.error).toMatch(/example\.com redirected to 127\.0\.0\.1/);
  });
  it('lets an approved private URL redirect within private space', () => {
    expect(checkHop(u('http://127.0.0.1:3001/'), true, u('http://localhost:3000/'))).toEqual({
      ok: true,
      inPrivate: true,
    });
  });
  it('drops the approval once a redirect leaves private space', () => {
    expect(checkHop(u('https://example.com/'), true, u('http://localhost:3000/'))).toEqual({
      ok: true,
      inPrivate: false,
    });
    expect(checkHop(u('http://127.0.0.1/'), false, u('https://example.com/'))).toMatchObject({ ok: false });
  });
  it('keeps an approved private chain on the machine or host the user approved', () => {
    const local = u('http://localhost:3000/');
    expect(checkHop(u('http://[::1]:3001/x'), true, local, local)).toMatchObject({ ok: true, inPrivate: true });
    expect(checkHop(u('http://localhost:3000/b'), true, local, local)).toMatchObject({ ok: true });
    for (const elsewhere of [
      'http://169.254.169.254/',
      'http://10.0.0.5/',
      'http://100.100.100.100/',
      'http://nas.local/',
    ])
      expect(checkHop(u(elsewhere), true, local, local), elsewhere).toMatchObject({ ok: false });
    const nas = u('http://nas.local/');
    expect(checkHop(u('http://nas.local/login'), true, nas, nas)).toMatchObject({ ok: true });
    expect(checkHop(u('http://127.0.0.1/'), true, nas, nas)).toMatchObject({ ok: false });
  });
  it('refuses a redirect to something other than http or https', () => {
    expect(checkHop(u('file:///etc/passwd'), true, u('http://localhost:3000/'))).toMatchObject({ ok: false });
  });
});

describe('guarded fetching', () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const redirect = (to: string) => {
        res.writeHead(302, { Location: to });
        res.end();
      };
      if (req.url === '/page') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        // Long enough that fetch_url doesn't treat it as an empty, script-only page.
        res.end(`<title>Local page</title><main>hello from the test server. ${'Some page text. '.repeat(20)}</main>`);
      } else if (req.url === '/to-loopback') redirect('http://127.0.0.1/');
      else if (req.url === '/to-metadata') redirect('http://169.254.169.254/latest/meta-data/');
      else if (req.url === '/to-evil') redirect('http://evil.example/page');
      else if (req.url === '/to-page') redirect('/page');
      else if (req.url === '/loop') redirect('/loop');
      else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  /**
   * A network with no DNS and no internet: names in `dns` resolve as given and are served by the test server, and a
   * request to anything else (such as a real 127.0.0.1:80 or 169.254.169.254) fails, so a broken guard can't reach a
   * real service.
   */
  function testNet(dns: Record<string, string[]>) {
    const requested: string[] = [];
    const net: Net = {
      resolve: async (host) => {
        if (!dns[host]) throw new Error(`getaddrinfo ENOTFOUND ${host}`);
        return dns[host];
      },
      request: async (url, init) => {
        requested.push(url.href);
        const target = new URL(url);
        if (dns[target.hostname]) {
          target.hostname = '127.0.0.1';
          target.port = String(port);
        }
        if (target.host !== `127.0.0.1:${port}`) throw new Error(`the test network can't reach ${url.href}`);
        // Never let fetch follow a redirect itself: that would leave the test network.
        return fetch(target, { ...init, redirect: 'manual' });
      },
    };
    return { net, requested };
  }
  const PUBLIC = { 'site.example': ['93.184.216.34'] };

  it('follows a redirect between public hosts', async () => {
    const { net, requested } = testNet(PUBLIC);
    const r = await guardedFetch('http://site.example/to-page', {}, { privateApproved: false, net });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('hello from the test server');
    expect(requested).toEqual(['http://site.example/to-page', 'http://site.example/page']);
  });

  it('refuses a redirect from a public URL to 127.0.0.1', async () => {
    const { net, requested } = testNet(PUBLIC);
    await expect(guardedFetch('http://site.example/to-loopback', {}, { privateApproved: false, net })).rejects.toThrow(
      /site\.example redirected to 127\.0\.0\.1/,
    );
    expect(requested).toEqual(['http://site.example/to-loopback']);
  });

  it('refuses a redirect from a public URL to cloud metadata', async () => {
    const { net, requested } = testNet(PUBLIC);
    await expect(guardedFetch('http://site.example/to-metadata', {}, { privateApproved: false, net })).rejects.toThrow(
      /local or private network address/,
    );
    expect(requested).toHaveLength(1);
  });

  it('refuses a redirect from an approved localhost page to cloud metadata, which needs its own approval', async () => {
    const { net, requested } = testNet({});
    const start = `http://127.0.0.1:${port}/to-metadata`;
    await expect(guardedFetch(start, {}, { privateApproved: true, net })).rejects.toThrow(
      /redirected to 169\.254\.169\.254.*fetch http:\/\/169\.254\.169\.254\/latest\/meta-data\/ directly/,
    );
    expect(requested).toEqual([start]);
  });

  it('refuses a hostname that resolves to a private address and names the address to ask for', async () => {
    const { net, requested } = testNet({ 'evil.example': ['10.0.0.5'] });
    const err = await guardedFetch('http://evil.example:8080/admin?x=1', {}, { privateApproved: false, net }).catch(
      (e: Error) => e,
    );
    expect(String(err)).toMatch(/evil\.example resolves to 10\.0\.0\.5/);
    expect(String(err)).toContain('http://10.0.0.5:8080/admin?x=1');
    expect(requested).toEqual([]);
  });

  it('refuses when any of the resolved addresses is private', async () => {
    const { net, requested } = testNet({ 'evil.example': ['93.184.216.34', '::1'] });
    await expect(guardedFetch('https://evil.example/', {}, { privateApproved: false, net })).rejects.toThrow(
      /https:\/\/\[::1\]\//,
    );
    expect(requested).toEqual([]);
  });

  it('checks what each redirect target resolves to', async () => {
    const { net, requested } = testNet({ ...PUBLIC, 'evil.example': ['192.168.0.10'] });
    await expect(guardedFetch('http://site.example/to-evil', {}, { privateApproved: false, net })).rejects.toThrow(
      /evil\.example resolves to 192\.168\.0\.10/,
    );
    expect(requested).toEqual(['http://site.example/to-evil']);
  });

  it('refuses a local URL the user did not approve', async () => {
    const { net, requested } = testNet({});
    await expect(guardedFetch(`http://127.0.0.1:${port}/page`, {}, { privateApproved: false, net })).rejects.toThrow(
      /local or private network address/,
    );
    expect(requested).toEqual([]);
  });

  it('lets an approved local URL redirect within local space', async () => {
    const { net } = testNet({});
    const r = await guardedFetch(`http://127.0.0.1:${port}/to-page`, {}, { privateApproved: true, net });
    expect(await r.text()).toContain('hello from the test server');
  });

  it('stops after 5 redirects', async () => {
    const { net, requested } = testNet({});
    await expect(guardedFetch(`http://127.0.0.1:${port}/loop`, {}, { privateApproved: true, net })).rejects.toThrow(
      /too many redirects/i,
    );
    expect(requested).toHaveLength(6);
  });

  it('fetch_url reads a local page once the user has approved it', async () => {
    const r = (await fetchUrlTool.run({ url: `http://127.0.0.1:${port}/to-page` }, ctx)) as ToolResult;
    expect(r.output).toContain('# Local page');
    expect(r.output).toContain('hello from the test server');
  });

  it('fetchReadable without approval (as grounding calls it) refuses a local page', async () => {
    await expect(fetchReadable(`http://127.0.0.1:${port}/page`, ctx.signal)).rejects.toThrow(
      /local or private network address/,
    );
  });
});

describe('guardedFetch connects to the address it checked', () => {
  it('passes the first resolved address to request, so a second lookup cannot change where it connects', async () => {
    const pins: (string | undefined)[] = [];
    const net: Net = {
      resolve: async () => ['93.184.216.34'],
      request: async (_url, _init, pinned) => {
        pins.push(pinned);
        return new Response('ok');
      },
    };
    const r = await guardedFetch('https://example.com/x', {}, { privateApproved: false, net });
    expect(await r.text()).toBe('ok');
    expect(pins).toEqual(['93.184.216.34']);
  });
});

describe('systemNet.request with a pinned address', () => {
  let server: Server;
  let port: number;
  const hosts: (string | undefined)[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      hosts.push(req.headers.host);
      if (req.url === '/silent') return; // never answers, so the test can abort a request in flight
      if (req.url === '/gz') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
        return res.end(gzipSync('compressed hi'));
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('hi');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('connects to the pinned address without resolving the name, and sends the name as Host', async () => {
    const r = await systemNet.request(new URL(`http://does-not-resolve.invalid:${port}/hello`), {}, '127.0.0.1');
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('hi');
    expect(hosts).toEqual([`does-not-resolve.invalid:${port}`]);
  });

  it('decodes a body the server compressed, as fetch does', async () => {
    const r = await systemNet.request(new URL(`http://does-not-resolve.invalid:${port}/gz`), {}, '127.0.0.1');
    expect(await r.text()).toBe('compressed hi');
    expect(r.headers.get('content-encoding')).toBeNull();
  });

  it('rejects with an AbortError when the signal fires while the request is in flight', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const url = new URL(`http://does-not-resolve.invalid:${port}/silent`);
    await expect(systemNet.request(url, { signal: ac.signal }, '127.0.0.1')).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
