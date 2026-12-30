import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../src/config';
import { namedIn } from '../src/tools/openable';
import type { ToolContext, ToolResult } from '../src/tools/registry';
import { cleanUrl, fetchUrlTool, readUrl, targetUrl } from '../src/tools/web';
import { HOLDS_NOTHING } from './helpers';

/** A readable article: well over the empty-page threshold once converted to text. */
const ARTICLE = `<title>Quail</title><main><p>${'Quail are small ground-nesting birds. '.repeat(20)}</p></main>`;

/** A French page as latin-1 bytes, the way an old site sends it. Long enough to pass the empty-page check. */
const FRENCH_TEXT = `Le café est prêt. ${'Le café ouvre tôt chaque matin. '.repeat(4)}`;
const CHARSET_PAGES: Record<string, { type: string; body: Buffer }> = {
  'latin1-header': {
    type: 'text/html; charset=iso-8859-1',
    body: Buffer.from(`<html><head><title>Café</title></head><body><p>${FRENCH_TEXT}</p></body></html>`, 'latin1'),
  },
  'latin1-meta': {
    type: 'text/html',
    body: Buffer.from(
      `<html><head><meta charset="iso-8859-1"><title>Café</title></head><body><p>${FRENCH_TEXT}</p></body></html>`,
      'latin1',
    ),
  },
  'latin1-http-equiv': {
    type: 'text/html',
    body: Buffer.from(
      `<html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"><title>Café</title></head>` +
        `<body><p>${FRENCH_TEXT}</p></body></html>`,
      'latin1',
    ),
  },
  'utf8-header': {
    type: 'text/html; charset=utf-8',
    body: Buffer.from(`<html><head><title>Café</title></head><body><p>${FRENCH_TEXT}</p></body></html>`, 'utf8'),
  },
  'unknown-label': {
    type: 'text/html; charset=x-no-such-charset',
    body: Buffer.from(`<html><head><title>Café</title></head><body><p>${FRENCH_TEXT}</p></body></html>`, 'utf8'),
  },
};

/** Waits for the socket to drain, or for the client to go away, removing both listeners either way. */
function untilDrainedOrClosed(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

/**
 * Streams about 50 MB of HTML a chunk at a time, so the test never holds it in memory. Stops when the client goes away.
 */
async function streamHugePage(res: ServerResponse): Promise<void> {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.write('<html><head><title>Huge</title></head><body>');
  const chunk = '<p>x</p>'.repeat(8192);
  for (let sent = 0; sent < 50 * 1024 * 1024 && !res.destroyed; sent += chunk.length) {
    if (!res.write(chunk)) await untilDrainedOrClosed(res);
  }
  res.end('</body></html>');
}

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/page' || req.url === '/wiki/A_(b)') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(ARTICLE);
    } else if (req.url === '/huge') {
      void streamHugePage(res);
    } else if (req.url?.startsWith('/charset/')) {
      const [, , name] = req.url.split('/');
      const page = CHARSET_PAGES[name];
      res.writeHead(200, { 'Content-Type': page.type });
      res.end(page.body);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const ctx: ToolContext = { cwd: '/tmp', config: {} as Config, signal: new AbortController().signal, ...HOLDS_NOTHING };
const runTool = async (url: string) => (await fetchUrlTool.run({ url }, ctx)) as ToolResult;

describe('cleanUrl', () => {
  it.each([
    ['angle brackets', '<http://h/x>', 'http://h/x'],
    ['double quotes', '"http://h/x"', 'http://h/x'],
    ['single quotes', "'http://h/x'", 'http://h/x'],
    ['backticks', '`http://h/x`', 'http://h/x'],
    ['a trailing period', 'http://h/page.', 'http://h/page'],
    ['a trailing comma', 'http://h/page,', 'http://h/page'],
    ['a trailing semicolon', 'http://h/page;', 'http://h/page'],
    ['a closing paren with no opening paren', 'http://h/x)', 'http://h/x'],
    ['surrounding spaces', '  http://h/x  ', 'http://h/x'],
    ['a wrapper and then a period', '<http://h/x>.', 'http://h/x'],
    ['a quoted URL and then a period', '"http://h/x".', 'http://h/x'],
  ])('strips %s', (_, raw, expected) => expect(cleanUrl(raw)).toBe(expected));

  it.each([
    ['a balanced paren pair', 'http://h/wiki/A_(b)'],
    ['a plain URL', 'https://example.com/a?b=c&d=e'],
  ])('keeps %s', (_, url) => expect(cleanUrl(url)).toBe(url));

  it('keeps the ) of a balanced pair at the end of a wiki title, and drops the period after it', () => {
    expect(cleanUrl('http://h/wiki/A_(b).')).toBe('http://h/wiki/A_(b)');
    expect(cleanUrl('"http://h/wiki/A_(b)).,);".')).toBe('http://h/wiki/A_(b)');
  });

  it.each(['.', ')', '.)', 'a.'])('takes no time over a long row of %j, as a pasted text can have', (sign) => {
    const row = sign.repeat(100_000);
    const start = performance.now();
    for (const text of [`https://h.example/${row}`, `https://h.example/${row}x`, `h.example/${row}x`])
      namedIn(text).map(targetUrl);
    expect(performance.now() - start).toBeLessThan(2000); // it took minutes
  });
});

describe('fetch_url stops reading a page after 2 MB', () => {
  it('returns a 50 MB page quickly and notes that it was cut', async () => {
    const started = Date.now();
    const r = await readUrl(`${base}/huge`, ctx.signal, { privateApproved: true });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.isError).toBeFalsy();
    expect(r.output).toMatch(/\(page cut at 2 MB\)$/);
  });
});

describe('fetch_url reads a page in the charset it declares', () => {
  const read = (name: string) => readUrl(`${base}/charset/${name}`, ctx.signal, { privateApproved: true });

  it('decodes latin-1 named in the Content-Type header', async () => {
    const r = await read('latin1-header');
    expect(r.output).toContain('café');
    expect(r.output).toContain('prêt');
    expect(r.output).not.toContain('\uFFFD');
  });

  it('decodes latin-1 named in a <meta charset> in the head', async () => {
    const r = await read('latin1-meta');
    expect(r.output).toContain('café');
    expect(r.output).toContain('prêt');
    expect(r.output).not.toContain('\uFFFD');
  });

  it('decodes latin-1 named in an http-equiv Content-Type meta', async () => {
    const r = await read('latin1-http-equiv');
    expect(r.output).toContain('café');
    expect(r.output).toContain('prêt');
  });

  it('leaves a UTF-8 page unchanged', async () => {
    const r = await read('utf8-header');
    expect(r.output).toContain('café');
    expect(r.output).toContain('prêt');
  });

  it('falls back to UTF-8 for a charset label TextDecoder does not know', async () => {
    const r = await read('unknown-label');
    expect(r.isError).toBeFalsy();
    expect(r.output).toContain('café');
  });
});

describe('fetch_url accepts a URL wrapped in <>, quotes or backticks, or followed by a period', () => {
  it.each([
    ['angle brackets', () => `<${base}/page>`],
    ['double quotes', () => `"${base}/page"`],
    ['backticks', () => `\`${base}/page\``],
    ['a trailing period', () => `${base}/page.`],
  ])('fetches the page with %s around the URL', async (_, url) => {
    const r = await runTool(url());
    expect(r.isError).toBeFalsy();
    expect(r.output).toMatch(/Quail are small ground-nesting birds/);
  });

  it('keeps the ) of a balanced paren pair in the path', async () => {
    const r = await runTool(`${base}/wiki/A_(b)`);
    expect(r.isError).toBeFalsy();
    expect(r.output).toMatch(/Quail are small ground-nesting birds/);
  });

  it('asks before fetching a wrapped local URL, as it would for the bare one', () => {
    expect(fetchUrlTool.alwaysAsk?.({ url: `<${base}/page>` }, ctx)).toMatch(/local or private network address/);
  });

  it('still reports a wrapped URL that really is a 404 as a 404', async () => {
    const r = await runTool(`<${base}/missing>`);
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/answered HTTP 404/);
  });

  it('readUrl keeps working on a cleaned URL', async () => {
    const r = await readUrl(cleanUrl(`<${base}/page>`), ctx.signal, { privateApproved: true });
    expect(r.output).toMatch(/Quail are small ground-nesting birds/);
  });
});
