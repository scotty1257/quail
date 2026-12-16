import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HfModelDetails } from '../src/models/hf';
import { cachedModelDetails, HF_CACHE_TTL_MS, HF_CACHE_VERSION, hfCachePath } from '../src/models/hfcache';
import { dataDir } from '../src/paths';

const details = (id: string, summary = 'A model.'): HfModelDetails => ({
  id,
  author: id.split('/')[0],
  downloads: 1,
  likes: 2,
  gated: false,
  summary,
  quants: [{ name: 'Q4_K_M', files: [{ path: 'm-Q4_K_M.gguf', size: 5e9 }], size: 5e9, complete: true }],
  projectors: [],
});

describe('the Hugging Face details cache', () => {
  beforeEach(() => rmSync(hfCachePath(), { force: true }));

  it('lives in the data folder, readable only by the user', async () => {
    const fetch = vi.fn(async (repo: string) => details(repo));
    await cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 1000 });
    expect(hfCachePath()).toBe(join(dataDir(), 'hf-details.json'));
    expect(statSync(hfCachePath()).mode & 0o777).toBe(0o600);
  });

  it('answers a repo asked for again within 24 hours without the network, ignoring case', async () => {
    const fetch = vi.fn(async (repo: string) => details(repo));
    const first = await cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 1000 });
    const again = await cachedModelDetails('ACME/tiny-gguf', { fetch, now: 1000 + HF_CACHE_TTL_MS - 1 });
    expect(again).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('asks again once the entry is a day old', async () => {
    const fetch = vi.fn(async (repo: string) => details(repo, `fetched ${fetch.mock.calls.length}`));
    await cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 0 });
    const later = await cachedModelDetails('acme/Tiny-GGUF', { fetch, now: HF_CACHE_TTL_MS + 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(later.summary).toBe('fetched 2');
  });

  it('stays small: expired entries are dropped and only the most recent repos are kept', async () => {
    const fetch = vi.fn(async (repo: string) => details(repo));
    await cachedModelDetails('old/one', { fetch, now: 0 });
    for (let i = 0; i < 25; i++) await cachedModelDetails(`acme/m${i}`, { fetch, now: HF_CACHE_TTL_MS + i });
    const kept = Object.keys(JSON.parse(readFileSync(hfCachePath(), 'utf8')).entries);
    expect(kept).not.toContain('old/one');
    expect(kept).not.toContain('acme/m0');
    expect(kept).toContain('acme/m24');
    expect(kept.length).toBe(20);
  });

  it('fetches afresh over a damaged cache file and replaces it', async () => {
    const fetch = vi.fn(async (repo: string) => details(repo));
    await cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 0 });
    writeFileSync(hfCachePath(), '{not json');
    await cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(hfCachePath(), 'utf8')).entries['acme/tiny-gguf']).toBeTruthy();
  });

  it('does not cache a failure', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('Hugging Face is down');
    });
    await expect(cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 0 })).rejects.toThrow('down');
    expect(existsSync(hfCachePath())).toBe(false);
  });

  /** Write the cache file by hand, as a damaged or tampered one would be, with one entry for acme/tiny-gguf. */
  function plant(entry: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const file = { version: HF_CACHE_VERSION, entries: { 'acme/tiny-gguf': { at: 0, details: entry } }, ...extra };
    mkdirSync(dirname(hfCachePath()), { recursive: true });
    writeFileSync(hfCachePath(), JSON.stringify(file));
  }

  it('uses a well-formed entry, with its strings cleaned of terminal escapes', async () => {
    const fetch = vi.fn(async (repo: string) => details(repo));
    plant({ ...details('acme/Tiny-GGUF'), summary: 'Hi\x1b]0;pwned\x07 there', license: 'mit\x1b[31m' });
    const got = await cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 1 });
    expect(fetch).not.toHaveBeenCalled();
    expect(got.summary).toBe('Hi there');
    expect(got.license).toBe('mit');
    expect(JSON.stringify(got)).not.toContain('\x1b');
  });

  it.each([
    ['projectors missing', (d: HfModelDetails) => ({ ...d, projectors: undefined })],
    ['a null quant', (d: HfModelDetails) => ({ ...d, quants: [null] })],
    ['downloads as a string', (d: HfModelDetails) => ({ ...d, downloads: '12' })],
    ['an id for another repo', (d: HfModelDetails) => ({ ...d, id: 'evil/Other-GGUF' })],
    ['a quant without complete', (d: HfModelDetails) => ({ ...d, quants: [{ name: 'Q4_K_M', files: [] }] })],
    ['an infinite size', (d: HfModelDetails) => ({ ...d, quants: [{ ...d.quants[0], size: '1e999' }] })],
  ])('fetches afresh over an entry with %s', async (_, spoil) => {
    const fetch = vi.fn(async (repo: string) => details(repo));
    plant(spoil(details('acme/Tiny-GGUF')) as Record<string, unknown>);
    await cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the name a borrowed file is saved under, and refuses one that isn't a plain file name", async () => {
    const borrowed = (saveAs: string): HfModelDetails => ({
      ...details('acme/Tiny-GGUF'),
      quants: [{ name: 'IQ3_XXS', files: [{ path: 'ngram/t.gguf', saveAs }], complete: true }],
    });
    const fetch = vi.fn(async (repo: string) => details(repo));
    plant(borrowed('m-00002-of-00002.gguf') as unknown as Record<string, unknown>);
    const got = await cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 1 });
    expect(got.quants[0].files[0].saveAs).toBe('m-00002-of-00002.gguf');
    rmSync(hfCachePath(), { force: true });
    plant(borrowed('../m.gguf') as unknown as Record<string, unknown>);
    await cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('ignores a cache written in another format', async () => {
    const fetch = vi.fn(async (repo: string) => details(repo));
    plant(details('acme/Tiny-GGUF') as unknown as Record<string, unknown>, { version: HF_CACHE_VERSION + 1 });
    await cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
