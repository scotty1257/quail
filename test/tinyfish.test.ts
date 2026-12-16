import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCliArgs } from '../src/cli/args';
import { setupCommand } from '../src/cli/setup';
import { checkTinyfishKey, setupTinyfish } from '../src/cli/setuptinyfish';
import { type Config, DEFAULTS } from '../src/config';
import { saveKey, storedKey } from '../src/config/credentials';
import { search, searchProvider, tinyfishHits, tinyfishKey } from '../src/tools/web';

/** Every key the search provider chain reads, so a key exported in the developer's shell can't change a result. */
const SEARCH_KEYS = ['TINYFISH_API_KEY', 'OLLAMA_API_KEY', 'BRAVE_API_KEY', 'FIRECRAWL_API_KEY'];

const withProvider = (provider: Config['web']['provider']): Config => {
  const c = structuredClone(DEFAULTS);
  c.web.provider = provider;
  return c;
};

const row = (i: number) => ({
  position: i,
  site_name: `site ${i}`,
  title: `Title ${i}`,
  url: `https://example.com/${i}`,
  snippet: `About ${i}`,
});

/** One page of TinyFish results: always ten, since the API has no count parameter. */
const PAGE = { query: 'q', results: Array.from({ length: 10 }, (_, i) => row(i + 1)), total_results: 10, page: 1 };

/**
 * Stand in for api.search.tinyfish.ai with one status and body; returns the mock to inspect the requests. The headers
 * are built as fetch builds them, so a header value fetch would reject throws here too, with fetch's own message.
 */
function stubTinyfish(status = 200, body: unknown = PAGE) {
  const f = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    new Headers(init?.headers);
    return Response.json(body, { status });
  });
  vi.stubGlobal('fetch', f);
  return f;
}

/**
 * Keys with a character an HTTP header can't carry. fetch quotes a key with a newline verbatim in its error, which
 * would reach the model, so each is refused before any request. The tail is what must never show up in a message.
 */
const STRAY_KEYS = [
  ['a newline', 'tf-secret\nTAIL-7f3a9c'],
  ['a non-Latin-1 character', 'tf-secret\u20acTAIL-7f3a9c'],
];

const headerOf = (f: ReturnType<typeof stubTinyfish>, name: string) =>
  new Headers(f.mock.calls[0]?.[1]?.headers).get(name);

beforeEach(() => {
  for (const key of SEARCH_KEYS) vi.stubEnv(key, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  saveKey('tinyfish', undefined);
});

describe('tinyfishHits', () => {
  it('maps title, url and snippet and ignores the extras', () => {
    expect(tinyfishHits({ query: 'q', results: [row(1)], total_results: 1, page: 1 })).toEqual([
      { title: 'Title 1', url: 'https://example.com/1', snippet: 'About 1' },
    ]);
  });

  it('returns nothing when there are no results', () => {
    expect(tinyfishHits({ query: 'q', total_results: 0, page: 1 })).toEqual([]);
    expect(tinyfishHits(null)).toEqual([]);
  });

  it('drops a row without a url and fills a missing title or snippet', () => {
    expect(tinyfishHits({ results: [{ title: 'no url' }, { url: 'https://x.dev' }] })).toEqual([
      { title: 'https://x.dev', url: 'https://x.dev', snippet: '' },
    ]);
  });
});

describe('searchProvider with TinyFish', () => {
  it('picks TinyFish first in auto when its key is set, over the other keys', () => {
    for (const key of SEARCH_KEYS) vi.stubEnv(key, 'k');
    expect(searchProvider(withProvider('auto'))).toBe('tinyfish');
  });

  it('falls through to the next provider in auto without a TinyFish key', () => {
    vi.stubEnv('OLLAMA_API_KEY', 'k');
    expect(searchProvider(withProvider('auto'))).toBe('ollama');
  });

  it('uses the key saved in credentials.json when the environment has none', () => {
    saveKey('tinyfish', 'tf-stored');
    expect(tinyfishKey()).toBe('tf-stored');
    expect(searchProvider(withProvider('auto'))).toBe('tinyfish');
  });

  it('is off when provider = "tinyfish" and there is no key', () => {
    expect(searchProvider(withProvider('tinyfish'))).toBeUndefined();
  });

  it('prefers TINYFISH_API_KEY over the saved key', () => {
    saveKey('tinyfish', 'tf-stored');
    vi.stubEnv('TINYFISH_API_KEY', 'tf-env');
    expect(tinyfishKey()).toBe('tf-env');
  });
});

describe('search with TinyFish', () => {
  const signal = new AbortController().signal;

  it('sends the query and key, and keeps only the first n results', async () => {
    vi.stubEnv('TINYFISH_API_KEY', 'tf-env');
    const f = stubTinyfish();
    const hits = await search(withProvider('tinyfish'), 'rust & go?', 3, signal);
    expect(String(f.mock.calls[0][0])).toBe('https://api.search.tinyfish.ai/?query=rust%20%26%20go%3F');
    expect(headerOf(f, 'X-API-Key')).toBe('tf-env');
    expect(hits).toEqual(
      [1, 2, 3].map((i) => ({ title: `Title ${i}`, url: `https://example.com/${i}`, snippet: `About ${i}` })),
    );
  });

  it('sends the saved key when the environment has none', async () => {
    saveKey('tinyfish', 'tf-stored');
    const f = stubTinyfish();
    await search(withProvider('auto'), 'q', 5, signal);
    expect(headerOf(f, 'X-API-Key')).toBe('tf-stored');
  });

  it.each([
    [401, /HTTP 401.*TINYFISH_API_KEY.*quail setup tinyfish/],
    [402, /HTTP 402.*out of credits/],
    [429, /HTTP 429.*rate limit.*00:00 UTC/],
  ])('explains HTTP %i', async (status, message) => {
    vi.stubEnv('TINYFISH_API_KEY', 'tf-env');
    stubTinyfish(status, { error: { code: 'X', message: 'no' }, request_id: 'r' });
    await expect(search(withProvider('tinyfish'), 'q', 5, signal)).rejects.toThrow(message);
  });

  it.each(STRAY_KEYS)('refuses a key with %s without a request or echoing it', async (_, key) => {
    vi.stubEnv('TINYFISH_API_KEY', key);
    const f = stubTinyfish();
    const error = await search(withProvider('tinyfish'), 'q', 5, signal).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(error?.message).toMatch(/TINYFISH_API_KEY/);
    expect(error?.message).not.toContain('TAIL-7f3a9c');
    expect(f).not.toHaveBeenCalled();
  });
});

describe('quail setup tinyfish', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  it('checks a key with one search', async () => {
    const f = stubTinyfish();
    expect(await checkTinyfishKey('tf-good')).toMatchObject({ ok: true });
    expect(headerOf(f, 'X-API-Key')).toBe('tf-good');
    stubTinyfish(401, { error: { code: 'INVALID_API_KEY', message: 'Invalid or expired API key' } });
    expect(await checkTinyfishKey('tf-bad')).toMatchObject({ ok: false, detail: expect.stringMatching(/401/) });
  });

  it.each(STRAY_KEYS)('refuses a key with %s without a request or echoing it', async (_, key) => {
    const f = stubTinyfish();
    const r = await checkTinyfishKey(key);
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/can't contain/);
    expect(r.detail).not.toContain('TAIL-7f3a9c');
    expect(f).not.toHaveBeenCalled();
  });

  it('prints nothing of a refused key and saves nothing', async () => {
    stubTinyfish();
    const err = vi.mocked(process.stderr.write);
    expect(await setupTinyfish(withProvider('auto'), false, async () => STRAY_KEYS[0][1])).toBe(1);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).not.toContain('TAIL-7f3a9c');
    expect(storedKey('tinyfish')).toBeUndefined();
  });

  it('saves a key that works', async () => {
    stubTinyfish();
    expect(await setupTinyfish(withProvider('auto'), false, async () => 'tf-good-key-123')).toBe(0);
    expect(storedKey('tinyfish')).toBe('tf-good-key-123');
  });

  it('saves nothing when the check fails', async () => {
    stubTinyfish(401, { error: { code: 'INVALID_API_KEY', message: 'Invalid or expired API key' } });
    expect(await setupTinyfish(withProvider('auto'), false, async () => 'tf-bad-key-123')).toBe(1);
    expect(storedKey('tinyfish')).toBeUndefined();
  });

  it('saves nothing when no key is entered', async () => {
    const f = stubTinyfish();
    expect(await setupTinyfish(withProvider('auto'), false, async () => '')).toBe(1);
    expect(f).not.toHaveBeenCalled();
    expect(storedKey('tinyfish')).toBeUndefined();
  });

  it('removes the saved key with --remove, through quail setup', async () => {
    saveKey('tinyfish', 'tf-stored');
    const exitCode = process.exitCode;
    try {
      await setupCommand(withProvider('auto'), parseCliArgs(['setup', 'tinyfish', '--remove']));
      expect(process.exitCode).toBe(0);
    } finally {
      process.exitCode = exitCode;
    }
    expect(storedKey('tinyfish')).toBeUndefined();
  });
});
