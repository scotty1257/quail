import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyCall } from '../src/agent/failures';
import type { Net } from '../src/tools/netguard';
import { FetchError, readUrl } from '../src/tools/web';

/** A readable article: well over the empty-page threshold once converted to text. */
const ARTICLE = `<title>Article</title><main><p>${'Quail are small ground-nesting birds. '.repeat(20)}</p></main>`;

/** DataDome's block page, as yelp.com and nytimes.com send it: a script that loads the captcha from its own host. */
const DATADOME_PAGE =
  '<html><head><title>yelp.com</title></head><body><script>var dd={"host":"geo.captcha-delivery.com"}</script>' +
  '<script src="https://ct.captcha-delivery.com/c.js"></script></body></html>';

/** Cloudflare's interstitial, as stackoverflow.com sends it. */
const CLOUDFLARE_PAGE =
  '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><noscript>Enable JavaScript and cookies to continue</noscript>' +
  '<script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script></body></html>';

/** AWS WAF's challenge, as mapquest.com sends it with HTTP 202: scripts and nothing to read. */
const AWS_WAF_PAGE =
  '<!DOCTYPE html><html><head><script src="https://example.token.awswaf.com/challenge.js"></script></head>' +
  '<body><div id="challenge-container"></div><script>AwsWafIntegration.forceRefreshToken()</script></body></html>';

/**
 * Bot checks that come back as HTTP 200 with no telling header, keyed by the marker in the page: reddit's hidden
 * `js_challenge` form, Cloudflare's challenge script and its title, DataDome's captcha host and PerimeterX's element.
 */
const CHALLENGE_PAGES: Record<string, string> = {
  reddit:
    '<html><head><title>Reddit - Dive into anything</title></head><body><form method="post">' +
    '<input type="hidden" name="js_challenge" value="1"/><input type="hidden" name="solution" value=""/></form>' +
    '<script>document.forms[0].solution.value = solve(); document.forms[0].submit()</script></body></html>',
  turnstile:
    '<html><head><title>Checking</title></head><body><div class="cf-turnstile"></div>' +
    '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></body></html>',
  'cloudflare-title': '<html><head><title>Just a moment...</title></head><body><script>check()</script></body></html>',
  datadome: '<html><body><script src="https://ct.captcha-delivery.com/c.js"></script></body></html>',
  perimeterx:
    '<html><head><title>Access to this page has been denied</title></head><body><div id="px-captcha"></div>' +
    '<script src="/px/client/main.min.js"></script></body></html>',
};

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const send = (status: number, type: string, body: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': type, ...headers });
      res.end(body);
    };
    const challenge = req.url?.match(/^\/challenge\/([\w-]+)$/)?.[1];
    if (req.url === '/article') send(200, 'text/html; charset=utf-8', ARTICLE);
    else if (challenge && CHALLENGE_PAGES[challenge]) send(200, 'text/html', CHALLENGE_PAGES[challenge]);
    else if (req.url === '/datadome')
      send(403, 'text/html', DATADOME_PAGE, { Server: 'DataDome', 'X-DataDome': 'protected' });
    else if (req.url === '/datadome-article') send(200, 'text/html', ARTICLE, { 'X-DataDome': 'protected' });
    else if (req.url === '/datadome-missing')
      send(404, 'text/html', '<h1>Not found</h1>', { 'X-DataDome': 'protected' });
    else if (req.url === '/cloudflare') send(403, 'text/html', CLOUDFLARE_PAGE, { 'cf-mitigated': 'challenge' });
    else if (req.url === '/aws-waf') send(202, 'text/html', AWS_WAF_PAGE, { 'x-amzn-waf-action': 'challenge' });
    else if (req.url === '/forbidden') send(403, 'text/html', '<h1>Forbidden</h1>');
    else if (req.url === '/missing') send(404, 'text/html', '<h1>Not found</h1>');
    else if (req.url === '/broken') send(500, 'text/plain', 'oops');
    else if (req.url === '/slow') setTimeout(() => send(200, 'text/html', ARTICLE), 2000).unref();
    else if (req.url === '/app')
      send(200, 'text/html', '<title>App</title><body><div id="root"></div><script>render()</script></body>');
    else if (req.url === '/form-wrapped')
      send(
        200,
        'text/html',
        `<html><head><title>Bins</title></head><body><form id="form1" action="./bins.aspx"><h1>Bin days</h1><p>${'The green bin is collected every other Thursday. '.repeat(10)}</p><input type="submit" value="Search"/></form><script src="/WebResource.axd"></script></body></html>`,
      );
    else if (req.url === '/form-app')
      send(
        200,
        'text/html',
        '<title>Search</title><body><form><select><option>Option one is a long label</option><option>Option two is a long label</option><option>Option three is a long label</option><option>Option four is a long label</option></select><textarea>Type your question here, as long as you like, in this box</textarea><input value="Go"/><button>Submit this search now please</button></form><script>render()</script></body>',
      );
    else if (req.url === '/notice')
      send(
        200,
        'text/html',
        '<title>Notice</title><body><p>This service closed on 1 March 2026. Its archive moved to the city library.</p></body>',
      );
    else if (req.url === '/blank') send(200, 'text/html', '<title>Blank</title><body><p>Loading</p></body>');
    else if (req.url === '/short.txt') send(200, 'text/plain', 'ok');
    else if (req.url === '/short.json') send(200, 'application/json', '{"a":1}');
    else if (req.url === '/doc.pdf') send(200, 'application/pdf', '%PDF-1.4\x00\x01\x02');
    else if (req.url === '/image.png') send(200, 'image/png', '\x89PNG\r\n\x1a\n\x00\x00');
    else if (req.url === '/data.bin') send(200, 'application/octet-stream', '\x00\x01\x02binary');
    else if (req.url === '/no-type') {
      res.writeHead(200);
      res.end(
        '  <!DOCTYPE html><html><head><title>Notes</title></head><body><main><p>The real article text, long enough to count as readable content for the empty-page check. ' +
          'Quail are small ground-nesting birds. '.repeat(10) +
          '</p></main></body></html>',
      );
    } else if (req.url === '/to-loopback') {
      res.writeHead(302, { Location: 'http://127.0.0.1/' });
      res.end();
    } else send(404, 'text/plain', '');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const signal = new AbortController().signal;

/** Fetch like fetch_url after the user approved a local address, and classify the result as telemetry would. */
async function fetchAndClassify(path: string, opts: { timeoutMs?: number } = {}) {
  const r = await readUrl(`${base}${path}`, signal, { privateApproved: true, ...opts });
  return { r, outcome: classifyCall({ tool: 'fetch_url', ok: !r.isError, output: r.output, summary: r.summary }) };
}

describe('fetch_url failures say why, and telemetry records the kind', () => {
  it('reads a normal HTML page', async () => {
    const { r, outcome } = await fetchAndClassify('/article');
    expect(r.isError).toBeFalsy();
    expect(r.output).toContain('ground-nesting birds');
    expect(outcome).toEqual({ tool: 'fetch_url', ok: true });
  });

  it('reads a page whose whole body sits inside a form', async () => {
    const { r } = await fetchAndClassify('/form-wrapped');
    expect(r.isError).toBeFalsy();
    expect(r.output).toContain('The green bin is collected every other Thursday.');
    expect(r.output).not.toContain('Search');
  });

  it('a form with only controls is still an empty page', async () => {
    const { outcome } = await fetchAndClassify('/form-app');
    expect(outcome).toMatchObject({ ok: false, kind: 'empty_page' });
  });

  it('a 404 says the address does not exist and to search instead of guessing', async () => {
    const { r, outcome } = await fetchAndClassify('/missing');
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/doesn't exist/);
    expect(r.output).toMatch(/web_search/);
    expect(outcome).toEqual({ tool: 'fetch_url', ok: false, kind: 'http_status', status: 404 });
  });

  it('a 500 states the status plainly', async () => {
    const { r, outcome } = await fetchAndClassify('/broken');
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/HTTP 500/);
    expect(outcome).toEqual({ tool: 'fetch_url', ok: false, kind: 'http_status', status: 500 });
  });

  it('a page slower than the time limit is a timeout', async () => {
    const { r, outcome } = await fetchAndClassify('/slow', { timeoutMs: 200 });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/took too long/);
    expect(outcome).toMatchObject({ ok: false, kind: 'timeout' });
  });

  it('a script-only HTML page is an empty_page failure that says it needs JavaScript', async () => {
    const { r, outcome } = await fetchAndClassify('/app');
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/JavaScript/);
    expect(r.output).not.toMatch(/bot check/);
    expect(r.output).toMatch(/web_search/);
    expect(outcome).toMatchObject({ ok: false, kind: 'empty_page' });
  });

  it('a 403 from a DataDome-protected site is a bot_check that steers to the search snippet', async () => {
    const { r, outcome } = await fetchAndClassify('/datadome');
    expect(r.isError).toBe(true);
    expect(r.summary).toBe('bot check');
    expect(r.output).toMatch(/bot check/);
    expect(r.output).not.toMatch(/JavaScript/);
    expect(r.output).toMatch(/web_search/);
    expect(r.output).toContain('127.0.0.1');
    expect(outcome).toEqual({ tool: 'fetch_url', ok: false, kind: 'bot_check' });
  });

  it('a 403 Cloudflare challenge (cf-mitigated) is a bot_check, not a bare HTTP 403', async () => {
    const { r, outcome } = await fetchAndClassify('/cloudflare');
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/bot check/);
    expect(outcome).toEqual({ tool: 'fetch_url', ok: false, kind: 'bot_check' });
  });

  it("AWS WAF's HTTP 202 challenge page is a bot_check, not a page that needs JavaScript", async () => {
    const { r, outcome } = await fetchAndClassify('/aws-waf');
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/bot check/);
    expect(r.output).not.toMatch(/JavaScript/);
    expect(outcome).toEqual({ tool: 'fetch_url', ok: false, kind: 'bot_check' });
  });

  it.each(Object.keys(CHALLENGE_PAGES))(
    'a 200 %s challenge page with no telling header is a bot_check',
    async (name) => {
      const { r, outcome } = await fetchAndClassify(`/challenge/${name}`);
      expect(r.isError).toBe(true);
      expect(r.output).toMatch(/bot check/);
      expect(r.output).toMatch(/web_search/);
      expect(outcome).toEqual({ tool: 'fetch_url', ok: false, kind: 'bot_check' });
    },
  );

  it('a readable page from a DataDome-protected site is read, though every answer carries x-datadome', async () => {
    const { r, outcome } = await fetchAndClassify('/datadome-article');
    expect(r.isError).toBeFalsy();
    expect(r.output).toContain('ground-nesting birds');
    expect(outcome).toEqual({ tool: 'fetch_url', ok: true });
  });

  it("a 404 from a DataDome-protected site still says the address doesn't exist", async () => {
    const { r, outcome } = await fetchAndClassify('/datadome-missing');
    expect(r.output).toMatch(/doesn't exist/);
    expect(outcome).toEqual({ tool: 'fetch_url', ok: false, kind: 'http_status', status: 404 });
  });

  it('a 403 with no bot-check sign stays an HTTP 403', async () => {
    const { r, outcome } = await fetchAndClassify('/forbidden');
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/HTTP 403/);
    expect(r.output).not.toMatch(/bot check/);
    expect(outcome).toEqual({ tool: 'fetch_url', ok: false, kind: 'http_status', status: 403 });
  });

  it('a short HTML page without scripts is still an answer', async () => {
    const { r, outcome } = await fetchAndClassify('/notice');
    expect(r.isError).toBeFalsy();
    expect(r.output).toContain('This service closed on 1 March 2026');
    expect(outcome.ok).toBe(true);
  });

  it('a nearly empty HTML page fails as empty_page even without scripts', async () => {
    const { r, outcome } = await fetchAndClassify('/blank');
    expect(r.isError).toBe(true);
    expect(outcome).toMatchObject({ ok: false, kind: 'empty_page' });
  });

  it('a user cancel rejects with the abort and is not reported as a timeout', async () => {
    const cancel = new AbortController();
    const pending = readUrl(`${base}/slow`, cancel.signal, { privateApproved: true, timeoutMs: 5000 });
    setTimeout(() => cancel.abort(), 50);
    const err = await pending.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('AbortError');
    expect(err).not.toBeInstanceOf(FetchError);
  });

  it('short plain text and JSON are still fine', async () => {
    for (const path of ['/short.txt', '/short.json']) {
      const { r, outcome } = await fetchAndClassify(path);
      expect(r.isError).toBeFalsy();
      expect(outcome.ok).toBe(true);
    }
  });

  it('a PDF, image or binary file is refused as not_text, naming its type and pointing at web_search', async () => {
    for (const [path, type] of [
      ['/doc.pdf', 'application/pdf'],
      ['/image.png', 'image/png'],
      ['/data.bin', 'application/octet-stream'],
    ]) {
      const { r, outcome } = await fetchAndClassify(path);
      expect(r.isError).toBe(true);
      expect(r.output).toContain(type);
      expect(r.output).toMatch(/web_search/);
      expect(outcome).toEqual({ tool: 'fetch_url', ok: false, kind: 'not_text' });
    }
  });

  it('a page with no Content-Type is read as HTML when its body is HTML', async () => {
    const { r, outcome } = await fetchAndClassify('/no-type');
    expect(r.isError).toBeFalsy();
    expect(r.output).toMatch(/^# Notes\n/);
    expect(r.output).toContain('The real article text');
    expect(r.output).not.toContain('<p>');
    expect(outcome.ok).toBe(true);
  });

  it('plain text and JSON come back unchanged, not parsed or stripped', async () => {
    const txt = await readUrl(`${base}/short.txt`, signal, { privateApproved: true });
    expect(txt.output).toBe(`# ${base}/short.txt\n\nok`);
    const json = await readUrl(`${base}/short.json`, signal, { privateApproved: true });
    expect(json.output).toBe(`# ${base}/short.json\n\n{"a":1}`);
  });

  it('an address that is not a URL is bad_url', async () => {
    const r = await readUrl('https://exa mple.com/page', signal, { privateApproved: true });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/isn't a valid web address/);
    const outcome = classifyCall({ tool: 'fetch_url', ok: false, output: r.output, summary: r.summary });
    expect(outcome.kind).toBe('bad_url');
  });

  it('a public page that redirects to a private address is blocked', async () => {
    const port = new URL(base).port;
    const net: Net = {
      resolve: async (host) => {
        if (host !== 'site.example') throw new Error(`getaddrinfo ENOTFOUND ${host}`);
        return ['93.184.216.34'];
      },
      request: (url, init) => {
        const target = new URL(url);
        if (target.hostname !== 'site.example') throw new Error(`the test network can't reach ${url.href}`);
        target.hostname = '127.0.0.1';
        target.port = port;
        return fetch(target, { ...init, redirect: 'manual' });
      },
    };
    const r = await readUrl('http://site.example/to-loopback', signal, { privateApproved: false, net });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/local or private network address/);
    const outcome = classifyCall({ tool: 'fetch_url', ok: false, output: r.output, summary: r.summary });
    expect(outcome.kind).toBe('blocked');
  });
});
