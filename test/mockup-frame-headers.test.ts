import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN, APP_SECURITY_HEADERS, appHeadersFor, frameNavigationAllowed } from '../electron/scheme';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import * as store from '../src/store/db';
import { startWebServer } from '../src/web/server';
import { MOCKUP_FRAME_PATH, mockupFrameHeaders, SECURITY_HEADERS } from '../src/web/static';
import { ViewerServer } from '../src/web/viewerserver';

const FRAME_HTML = '<!doctype html><title>frame</title>';

/** A temp built client with the page, a script and the frame. */
function staticDirWithFrame(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quail-frame-static-')));
  mkdirSync(join(dir, 'fonts'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>quail</title>');
  writeFileSync(join(dir, 'app.js'), 'console.log(1)');
  writeFileSync(join(dir, 'viewer.html'), '<!doctype html><title>viewer</title>');
  writeFileSync(join(dir, 'mockup-frame.html'), FRAME_HTML);
  return dir;
}

/** An HTTP GET with exactly these headers, answered as status, headers and body text. */
function get(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers, setHost: false }, (res) => {
      let body = '';
      res.on('data', (c) => {
        body += c;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** The lower-cased header names and values a response must carry exactly. */
function lower(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
}

describe('mockupFrameHeaders', () => {
  it('sandboxes the frame with scripts only, no network, framed only by the given origin', () => {
    const headers = mockupFrameHeaders('https://quail.fly');
    const csp = headers['Content-Security-Policy'];
    expect(csp).toMatch(/^sandbox allow-scripts;/);
    expect(csp).not.toMatch(/allow-same-origin|allow-forms|allow-popups|allow-top-navigation|allow-modals/);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain('frame-ancestors https://quail.fly');
    expect(csp).not.toMatch(/connect-src|'self'|https?:\/\/(?!quail\.fly)/);
    expect(headers['X-DNS-Prefetch-Control']).toBe('off');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['Referrer-Policy']).toBe('no-referrer');
    expect(headers['Cache-Control']).toBe('no-cache');
  });

  it('refuses an ancestor that is not one plain origin, rather than writing it into the policy', () => {
    for (const bad of ['', '*', "'self'", 'https://a.example https://b.example', 'https://a.example;', 'nope'])
      expect(() => mockupFrameHeaders(bad), bad).toThrow();
    expect(() => mockupFrameHeaders('https://quail.fly/path')).toThrow();
  });
});

describe('quail web', () => {
  let server: Server;
  let hub: SessionHub;
  let port = 0;

  beforeEach(async () => {
    const data = mkdtempSync(join(tmpdir(), 'quail-frame-web-'));
    vi.stubEnv('QUAIL_DATA_DIR', data);
    vi.stubEnv('QUAIL_DB', join(data, 't.db'));
    store.closeDb();
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-frame-root-')));
    const config = { ...structuredClone(DEFAULTS), grounding: 'off' } as Config;
    hub = new SessionHub({ config, roots: [root] });
    server = await startWebServer(config, {
      port: 0,
      origin: 'https://quail.example',
      staticDir: staticDirWithFrame(),
      hub,
    });
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await hub.closeAll();
    await new Promise<void>((ok) => server.close(() => ok()));
    vi.unstubAllEnvs();
  });

  const host = { host: 'quail.example' };

  it('answers /mockup-frame.html with the frame headers and every other file with SECURITY_HEADERS', async () => {
    const frame = await get(port, MOCKUP_FRAME_PATH, host);
    expect(frame.status).toBe(200);
    expect(frame.body).toBe(FRAME_HTML);
    expect(frame.headers).toMatchObject(lower(mockupFrameHeaders('https://quail.example')));
    expect(frame.headers['content-type']).toBe('text/html; charset=utf-8');
    for (const path of ['/', '/index.html', '/app.js', '/sessions/abc']) {
      const res = await get(port, path, host);
      expect(res.status, path).toBe(200);
      expect(res.headers, path).toMatchObject(lower(SECURITY_HEADERS));
      expect(res.headers['x-dns-prefetch-control'], path).toBeUndefined();
    }
  });

  it('gives the frame headers to the exact path only: a query keeps them, another spelling gets the page headers', async () => {
    const query = await get(port, `${MOCKUP_FRAME_PATH}?x=1`, host);
    expect(query.headers['content-security-policy']).toBe(
      mockupFrameHeaders('https://quail.example')['Content-Security-Policy'],
    );
    for (const path of ['/MOCKUP-FRAME.HTML', '/mockup%2Dframe.html', '/./mockup-frame.html', '//mockup-frame.html']) {
      const res = await get(port, path, host);
      expect(res.headers['content-security-policy'], path).toBe(SECURITY_HEADERS['Content-Security-Policy']);
    }
  });

  it('still refuses another Host for the frame', async () => {
    expect((await get(port, MOCKUP_FRAME_PATH, { host: 'evil.example' })).status).toBe(403);
  });
});

describe('the Quail app', () => {
  it('appHeadersFor gives the frame its headers framed by quail://app, and every other path APP_SECURITY_HEADERS', () => {
    expect(appHeadersFor(MOCKUP_FRAME_PATH)).toMatchObject(mockupFrameHeaders(APP_ORIGIN));
    expect(appHeadersFor(MOCKUP_FRAME_PATH)['Content-Security-Policy']).toContain('frame-ancestors quail://app');
    for (const path of ['/', '/index.html', '/app.js', '/MOCKUP-FRAME.HTML', '/mockup-frame.html/'])
      expect(appHeadersFor(path), path).toEqual(APP_SECURITY_HEADERS);
  });

  it('frameNavigationAllowed allows only quail://app/mockup-frame.html', () => {
    expect(frameNavigationAllowed('quail://app/mockup-frame.html')).toBe(true);
    for (const url of [
      'https://evil.example/',
      'https://evil.example/mockup-frame.html',
      'quail://app/index.html',
      'quail://app/',
      'quail://other/mockup-frame.html',
      'quail://app/mockup-frame.html?x=1',
      'quail://app/mockup-frame.html#x',
      'quail://app/MOCKUP-FRAME.HTML',
      'data:text/html,<p>hi</p>',
      'about:blank',
      'about:srcdoc',
      'blob:quail://app/1234',
      'javascript:alert(1)',
      '',
      'not a url',
    ])
      expect(frameNavigationAllowed(url), url).toBe(false);
  });

  it('guards subframe navigation and never runs the preload in a frame', () => {
    const main = readFileSync(join(__dirname, '..', 'electron', 'main.ts'), 'utf8');
    expect(main).toContain("'will-frame-navigate'");
    expect(main).toContain('frameNavigationAllowed(');
    expect(main).toContain('appHeadersFor(');
    expect(main).not.toContain('nodeIntegrationInSubFrames');
    // WebRTC is outside any page policy: no UDP that does not go through a proxy, so a mockup can't reach a STUN server.
    expect(main).toContain("contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')");
  });
});

describe('the terminal viewer server', () => {
  let viewer: ViewerServer;
  beforeEach(async () => {
    viewer = await ViewerServer.start({ staticDir: staticDirWithFrame(), onPage: (ws) => ws.close() });
  });
  afterEach(() => viewer.close());

  it('serves /mockup-frame.html without the cookie, with frame and isolation headers', async () => {
    const res = await get(viewer.port, MOCKUP_FRAME_PATH, { host: `127.0.0.1:${viewer.port}` });
    expect(res.status).toBe(200);
    expect(res.body).toBe(FRAME_HTML);
    expect(res.headers).toMatchObject({
      ...lower(mockupFrameHeaders(`http://127.0.0.1:${viewer.port}`)),
      'cross-origin-resource-policy': 'same-origin',
      'cross-origin-opener-policy': 'same-origin',
      'content-type': 'text/html; charset=utf-8',
    });
    const head = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: viewer.port, method: 'HEAD', path: MOCKUP_FRAME_PATH, setHost: false },
        (r) => resolve(r.statusCode ?? 0),
      );
      req.setHeader('host', `127.0.0.1:${viewer.port}`);
      req.on('error', reject);
      req.end();
    });
    expect(head).toBe(200);
  });

  it('still refuses every other file without the cookie, and the frame for another Host', async () => {
    const host = { host: `127.0.0.1:${viewer.port}` };
    for (const path of [
      '/index.html',
      '/app.js',
      '/MOCKUP-FRAME.HTML',
      '/mockup%2Dframe.html',
      '/mockup-frame.html/',
    ]) {
      const res = await get(viewer.port, path, host);
      expect(res.status, path).toBe(403);
      expect(res.body, path).toBe('');
    }
    expect((await get(viewer.port, MOCKUP_FRAME_PATH, { host: 'localhost' })).status).toBe(403);
  });

  it('keeps the page headers on the viewer page itself', async () => {
    const res = await get(viewer.port, '/viewer.html', { host: `127.0.0.1:${viewer.port}` });
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toBe(SECURITY_HEADERS['Content-Security-Policy']);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
