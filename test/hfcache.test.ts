import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HfModelDetails } from '../src/hf';
import { cachedModelDetails, HF_CACHE_TTL_MS, hfCachePath } from '../src/hfcache';
import { dataDir } from '../src/paths';

const details = (id: string, summary = 'A model.'): HfModelDetails => ({
  id,
  author: id.split('/')[0],
  downloads: 1,
  likes: 2,
  gated: false,
  summary,
  quants: [{ name: 'Q4_K_M', files: [{ path: 'm-Q4_K_M.gguf', size: 5e9 }], size: 5e9, fit: 'ok', complete: true }],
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
    const kept = Object.keys(JSON.parse(readFileSync(hfCachePath(), 'utf8')));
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
    expect(JSON.parse(readFileSync(hfCachePath(), 'utf8'))['acme/tiny-gguf']).toBeTruthy();
  });

  it('does not cache a failure', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('Hugging Face is down');
    });
    await expect(cachedModelDetails('acme/Tiny-GGUF', { fetch, now: 0 })).rejects.toThrow('down');
    expect(existsSync(hfCachePath())).toBe(false);
  });
});
