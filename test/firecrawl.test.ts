import { describe, expect, it } from 'vitest';
import type { Config } from '../src/config';
import { firecrawlHits, searchProvider } from '../src/tools/web';

describe('firecrawl search', () => {
  it('reads v2 (data.web) and v1 (data[]) responses', () => {
    const r = { title: 'T', url: 'https://x.dev', description: 'about x' };
    expect(firecrawlHits({ success: true, data: { web: [r] } })).toEqual([
      { title: 'T', url: 'https://x.dev', snippet: 'about x' },
    ]);
    expect(firecrawlHits({ success: true, data: [r] })).toHaveLength(1);
    expect(firecrawlHits({ success: true, data: { web: [{ title: 'no url' }] } })).toEqual([]);
  });

  it('is chosen by provider = "firecrawl" only when the key is set', () => {
    const c = { web: { provider: 'firecrawl', searxngUrl: '' } } as unknown as Config;
    const saved = process.env.FIRECRAWL_API_KEY;
    try {
      process.env.FIRECRAWL_API_KEY = 'k';
      expect(searchProvider(c)).toBe('firecrawl');
      delete process.env.FIRECRAWL_API_KEY;
      expect(searchProvider(c)).toBeUndefined();
    } finally {
      if (saved !== undefined) process.env.FIRECRAWL_API_KEY = saved;
    }
  });
});
