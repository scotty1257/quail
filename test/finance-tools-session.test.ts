import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { EMPTY_TRANSCRIPT, type Frame } from '../src/interaction/blocks';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import * as store from '../src/store/db';
import { resetYahooSession } from '../src/tools/finance/yahoo';
import { FakeOllama } from './fake-ollama';
import { chartReply, FakeYahoo, financeFixture } from './fake-yahoo';

/**
 * The real `quote` and `company` tools through the whole engine, on the fake model and canned Yahoo replies: the card
 * reaches the transcript and a reopened conversation, and never the model. test/finance-session.test.ts covers the
 * path itself with a stand-in tool.
 */
const fake = new FakeOllama();
const yahoo = new FakeYahoo();
const realFetch = globalThis.fetch;

beforeAll(async () => {
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR ?? '', 'finance-tools-session.db');
  await fake.start();
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.hostname === '127.0.0.1' || url.hostname === 'localhost' ? realFetch(input, init) : yahoo.reply(url);
  });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await fake.close();
});
beforeEach(() => {
  fake.reset();
  yahoo.reset();
  resetYahooSession();
  yahoo.charts.AAPL = chartReply();
  yahoo.companies.AAPL = financeFixture('summary-aapl');
});

async function ask(mode: 'ask' | 'chat', name: string, args: Record<string, unknown>) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'auto',
    checkpoints: false,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', ask: 'small', fast: 'small', heavy: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-finance-tools-'));
  const s: Session = createSession({ config, mode, cwd, model: 'small' });
  fake.script = [{ tool_calls: [{ function: { name, arguments: args } }] }, { content: 'Up a little.' }];
  const events: AgentEvent[] = [];
  for await (const ev of s.run('apple?', { signal: new AbortController().signal, approve: async () => 'yes' }))
    events.push(ev);
  const end = events.find((e) => e.type === 'tool_end');
  if (end?.type !== 'tool_end') throw new Error('no tool_end');
  return { s, result: end.result };
}

describe.each([
  ['ask', 'quote', { symbols: 'AAPL' }],
  ['chat', 'quote', { symbols: 'AAPL' }],
  ['chat', 'company', { company: 'AAPL' }],
] as const)('in %s, %s', (mode, name, args) => {
  it('gives the model the text alone, and the transcript the card', async () => {
    const { result } = await ask(mode, name, args);
    expect(result.finance).toMatchObject({ kind: name });
    const sent = fake.requests[1].messages.at(-1);
    expect(sent?.content).toContain('Apple Inc. (AAPL), NasdaqGS');
    expect(Object.keys(sent ?? {})).toEqual(['role', 'content', 'tool_name']);
    for (const request of fake.requests) {
      expect(JSON.stringify(request)).not.toContain('"finance"');
      expect(JSON.stringify(request)).not.toContain('previousClose');
    }
  });

  it('sends the same system prompt and tools before and after the call', async () => {
    await ask(mode, name, args);
    const [first, second] = fake.requests;
    expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
    expect(second.messages[0]).toEqual(first.messages[0]);
  });

  it('shows the card again when the conversation is reopened', async () => {
    const { s, result } = await ask(mode, name, args);
    s.save();
    const saved = store.loadSession(s.id);
    if (!saved) throw new Error('the conversation was not saved');
    const row = replayFrames(saved.messages, s.tools)
      .map((item, k) => ({ seq: k + 1, ...item.body }) as Frame)
      .reduce(reduce, EMPTY_TRANSCRIPT)
      .blocks.find((b) => b.kind === 'tool');
    expect(row).toMatchObject({ kind: 'tool', name, finance: JSON.parse(JSON.stringify(result.finance)) });
  });

  it('stores no card for a call that failed, and tells the model why', async () => {
    yahoo.charts.AAPL = 429;
    yahoo.companies.AAPL = 429;
    const { s, result } = await ask(mode, name, args);
    expect(result).toMatchObject({ isError: true });
    expect(result.finance).toBeUndefined();
    const stored = s.conversation.view.messages.find((m: Message) => m.role === 'tool');
    expect(stored).not.toHaveProperty('finance');
    expect(stored?.content).toContain('Yahoo Finance refused the request (HTTP 429). Wait a minute and ask again.');
  });
});

describe('the ask and chat prompts', () => {
  it.each(['ask', 'chat'] as const)('%s sends market prices to quote and shop prices to the web', async (mode) => {
    await ask(mode, 'quote', { symbols: 'AAPL' });
    const system = fake.requests[0].messages[0].content;
    expect(system).toContain('current events, prices of things you buy, versions');
    expect(system).toMatch(/quote[\s\S]*company/);
    expect(system).toContain("Don't answer these from memory. Report the figures; don't advise buying or selling.");
    expect(system).not.toMatch(/\b(buy or sell|recommend)\b/);
  });
});
