import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { FakeOllama } from './fake-ollama';
import { realTempDir } from './helpers';

vi.mock('../src/llm/client', async (orig) => ({
  ...(await orig<typeof import('../src/llm/client')>()),
  complete: vi.fn(async () => '{"search":true,"query":"q"}'),
}));
vi.mock('../src/tools/web', async (orig) => ({
  ...(await orig<typeof import('../src/tools/web')>()),
  searchProvider: () => 'duckduckgo',
  search: vi.fn(async () => [
    { title: 'Broken', url: 'http://[not a url', snippet: 'bad' },
    { title: 'Good', url: 'https://good.example/page', snippet: 'good snippet' },
  ]),
  fetchReadable: async () => ({ title: 'Good', text: 'page text' }),
}));

const { groundTurn } = await import('../src/modes/grounding');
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

  it('puts the sources on the search row, numbered as the [n] the model is given', async () => {
    const gen = groundTurn(DEFAULTS, 'what is new?', [], 'always', new AbortController().signal);
    const ends: Extract<AgentEvent, { type: 'tool_end' }>[] = [];
    let step = await gen.next();
    while (!step.done) {
      if (step.value.type === 'tool_end') ends.push(step.value);
      step = await gen.next();
    }
    const searchEnd = ends.find((e) => e.name === 'web_search');
    expect(searchEnd?.result.sources).toEqual([{ title: 'Good', url: 'https://good.example/page' }]);
    expect(step.value).toContain('[1] Good\nURL: https://good.example/page');
    expect(ends.find((e) => e.name === 'fetch_url')?.result.sources).toBeUndefined();
  });

  it('leaves market prices and company figures to the finance tools, and searches for shop prices', async () => {
    const { complete } = await import('../src/llm/client');
    vi.mocked(complete).mockClear();
    await groundTurn(DEFAULTS, 'how is gold doing?', [], 'always', new AbortController().signal).next();
    const system = vi.mocked(complete).mock.calls[0][1].messages[0].content;
    const line = (start: string) => system.split('\n').find((l) => l.startsWith(start));
    expect(line('search=true')).toContain('prices of things you buy');
    expect(line('search=false')).toContain(
      "a stock, commodity, currency, crypto or index price, or a company's figures: the quote and company tools answer those",
    );
  });
});

/** A chat session with grounding on ('always'), a fake model server, and the search stub above. */
const fake = new FakeOllama();

beforeAll(async () => {
  const data = realTempDir('grounding-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  fake.reset();
  const { search } = await import('../src/tools/web');
  vi.mocked(search).mockClear();
});

async function chatTurn(tainted: boolean): Promise<AgentEvent[]> {
  const { createSession } = await import('../src/modes');
  const config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'always' as const,
    checkpoints: false,
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small' },
  };
  const s = createSession({ config, mode: 'chat', cwd: realTempDir('grounding-project'), model: 'small' });
  if (tainted) s.egress.note('read ~/.zshrc (a secret file)');
  fake.script = [{ content: 'done' }];
  const events: AgentEvent[] = [];
  for await (const ev of s.run('what is new in the news today?', {
    signal: new AbortController().signal,
    approve: async () => 'yes' as const,
  })) {
    events.push(ev);
  }
  return events;
}

const noticesOf = (events: AgentEvent[]) => events.flatMap((ev) => (ev.type === 'notice' ? [ev.text] : []));

describe('automatic web search after the conversation read a secret', () => {
  it('is skipped when the conversation is tainted, with a notice saying why', async () => {
    const events = await chatTurn(true);
    const { search } = await import('../src/tools/web');
    expect(vi.mocked(search)).not.toHaveBeenCalled();
    const notices = noticesOf(events);
    expect(notices).toContainEqual(expect.stringContaining('automatic web search'));
    expect(notices).toContainEqual(expect.stringContaining('read ~/.zshrc (a secret file)'));
  });

  it('still searches when the conversation is untainted', async () => {
    const events = await chatTurn(false);
    const { search } = await import('../src/tools/web');
    expect(vi.mocked(search)).toHaveBeenCalled();
    expect(noticesOf(events).some((t) => t.includes('automatic web search'))).toBe(false);
  });
});
