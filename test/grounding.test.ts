import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/llm/client', () => ({ complete: async () => '{"search":true,"query":"q"}' }));
vi.mock('../src/tools/web', async (orig) => ({
  ...(await orig<typeof import('../src/tools/web')>()),
  searchProvider: () => 'duckduckgo',
  search: async () => [
    { title: 'Broken', url: 'http://[not a url', snippet: 'bad' },
    { title: 'Good', url: 'https://good.example/page', snippet: 'good snippet' },
  ],
  fetchReadable: async () => ({ title: 'Good', text: 'page text' }),
}));

const { groundTurn } = await import('../src/grounding');
const { DEFAULTS } = await import('../src/config');

describe('groundTurn', () => {
  it('drops a search hit whose URL cannot be parsed instead of failing the turn', async () => {
    const gen = groundTurn(DEFAULTS, 'what is new?', [], 'always', new AbortController().signal);
    const labels: string[] = [];
    let step = await gen.next();
    while (!step.done) {
      if (step.value.type === 'tool_start') labels.push(step.value.label ?? '');
      step = await gen.next();
    }
    expect(labels).toContain('good.example');
    expect(step.value).toContain('https://good.example/page');
    expect(step.value).not.toContain('Broken');
  });
});
