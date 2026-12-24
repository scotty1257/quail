import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Conversation } from '../src/agent/conversation';
import { buildRequest, canonicalMessage, shownFinance } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { projectEvent } from '../src/engine/host';
import { decodeFrame } from '../src/engine/protocol';
import type { Block, Frame } from '../src/interaction/blocks';
import { EMPTY_TRANSCRIPT } from '../src/interaction/blocks';
import type { FinanceDisplay } from '../src/interaction/finance';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import * as store from '../src/store/db';
import { defineTool, type ToolResult } from '../src/tools/registry';
import { replayItems } from '../src/ui/transcript';
import { FakeOllama } from './fake-ollama';

/**
 * A finance card through the whole engine: a chat session on the fake model calls a tool that attaches one. The model
 * must read only the text; the card must reach the transcript, the hub frame, the saved conversation and the
 * conversation reopened from its save, as a forecast does (test/weather-session.test.ts).
 */
const fake = new FakeOllama();

const AT = Date.UTC(2026, 11, 23, 17, 14);
const FINANCE: FinanceDisplay = {
  kind: 'quote',
  at: AT,
  range: '1d',
  quotes: [
    {
      symbol: 'AAPL',
      name: 'Apple Inc.',
      exchange: 'NasdaqGS',
      asset: 'stock',
      currency: 'USD',
      decimals: 2,
      price: 342.43,
      previousClose: 341.54,
      marketTime: AT - 60_000,
      state: 'open',
      series: [{ range: '1d', t: [1_798_036_200, 1_798_036_500], c: [341.5, 342.43] }],
    },
  ],
};

beforeAll(async () => {
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR ?? '', 'finance-session.db');
  await fake.start();
});
afterAll(() => fake.close());
beforeEach(() => fake.reset());

/** Runs one chat turn in which the model calls a tool named `prices` that answers with `result`. */
async function askForPrices(result: ToolResult) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-finance-'));
  const s: Session = await createSession({ config, mode: 'chat', cwd, model: 'small' });
  s.tools.push(
    defineTool({
      name: 'prices',
      description: 'Answers with a finance card attached.',
      schema: z.object({}),
      risk: 'safe',
      label: () => 'AAPL',
      run: async () => result,
    }),
  );
  fake.script = [
    { tool_calls: [{ function: { name: 'prices', arguments: {} } }] },
    { content: 'Apple is up a little.' },
  ];
  const events: AgentEvent[] = [];
  for await (const ev of s.run('apple stock?', { signal: new AbortController().signal, approve: async () => 'yes' }))
    events.push(ev);
  return { s, events };
}
const askForApple = () => askForPrices({ output: 'AAPL 342.43 USD', summary: 'AAPL 342.43', finance: FINANCE });

const toolEnd = (events: AgentEvent[]) => {
  const end = events.find((e) => e.type === 'tool_end');
  if (end?.type !== 'tool_end') throw new Error('no tool_end');
  return end;
};

/** Folds replayed lines as a page does. */
const blocksOf = (messages: Message[], tools: Session['tools']): Block[] =>
  replayFrames(messages, tools)
    .map((item, k) => ({ seq: k + 1, ...item.body }) as Frame)
    .reduce(reduce, EMPTY_TRANSCRIPT).blocks;

describe('a finance result in a conversation', () => {
  it('reaches the model as the text alone, and the request is the same bytes with or without the card', async () => {
    const { s } = await askForApple();
    const sent = fake.requests[1].messages.at(-1);
    expect(Object.keys(sent ?? {})).toEqual(['role', 'content', 'tool_name']);
    expect(JSON.stringify(fake.requests[1])).not.toContain('"finance"');
    expect(JSON.stringify(fake.requests[1])).not.toContain('previousClose');
    const history = s.conversation.view.messages;
    expect(history.some((m) => 'finance' in m)).toBe(true);
    const bare = history.map((m) => {
      const { finance: _finance, ...rest } = m as Message & { finance?: unknown };
      return rest as Message;
    });
    const prefix = { system: 'S', tools: [] };
    expect(JSON.stringify(buildRequest({ prefix, history, reasoning: 'drop' }))).toBe(
      JSON.stringify(buildRequest({ prefix, history: bare, reasoning: 'drop' })),
    );
    const stored = history.find((m) => m.role === 'tool') as Message;
    expect(Object.keys(canonicalMessage(stored))).toEqual(['role', 'content', 'tool_name']);
  });

  it('gives the transcript the card on the tool result, and the reducer puts it on the tool row', async () => {
    const { events } = await askForApple();
    expect(toolEnd(events).result.finance).toEqual(FINANCE);
    const state = events.reduce((st, event, i) => reduce(st, { seq: i + 1, event } as Frame), EMPTY_TRANSCRIPT);
    const row = state.blocks.find((b) => b.kind === 'tool');
    expect(row).toMatchObject({ kind: 'tool', name: 'prices', state: 'done', finance: FINANCE });
  });

  it('crosses the hub in the tool_end frame, which decodes', async () => {
    const { events } = await askForApple();
    const event = projectEvent(toolEnd(events));
    const line = JSON.stringify({ kind: 'event', sessionId: 's1', seq: 3, turnId: 't1', at: 1, event });
    const decoded = decodeFrame(line);
    expect(decoded.ok, JSON.stringify(decoded)).toBe(true);
    expect(JSON.parse(line).event.result.finance).toEqual(FINANCE);
  });

  it('is saved with the conversation and shown again when it is reopened, in the page and the terminal', async () => {
    const { s } = await askForApple();
    s.save();
    const saved = store.loadSession(s.id);
    if (!saved) throw new Error('the conversation was not saved');
    const tool = saved.messages.find((m) => m.role === 'tool') as Message;
    expect(shownFinance(tool)).toEqual(FINANCE);

    const row = blocksOf(saved.messages, s.tools).find((b) => b.kind === 'tool');
    expect(row).toMatchObject({ kind: 'tool', name: 'prices', summary: 'earlier', finance: FINANCE });

    const conversation = Conversation.load({ messages: saved.messages });
    const item = replayItems({ conversation, tools: s.tools }, 80).find((i) => i.kind === 'tool');
    expect(item).toMatchObject({ kind: 'tool', name: 'prices', result: { summary: 'earlier', finance: FINANCE } });
  });
});

describe('a finance call that failed', () => {
  it('shows no card and saves none, whatever the tool attached', async () => {
    const failed = { output: 'Yahoo Finance is down.', isError: true, summary: 'failed', finance: FINANCE };
    const { s, events } = await askForPrices(failed);
    expect(toolEnd(events).result.finance).toBeUndefined();
    const stored = s.conversation.view.messages.find((m) => m.role === 'tool');
    expect(stored).toBeDefined();
    expect(stored).not.toHaveProperty('finance');
  });
});

describe('a saved card that cannot be trusted', () => {
  const saved = (tool: Record<string, unknown>) =>
    [
      { role: 'user', content: 'apple stock?' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'prices', arguments: {} } }] },
      { role: 'tool', content: 'text', tool_name: 'prices', ...tool },
      { role: 'assistant', content: 'Up.' },
    ] as Message[];
  const financeOf = (messages: Message[]) => {
    const row = blocksOf(messages, []).find((b) => b.kind === 'tool');
    return row?.kind === 'tool' ? row.finance : undefined;
  };

  it('shows the card a saved result carries', () => {
    expect(financeOf(saved({ finance: FINANCE }))).toEqual(FINANCE);
  });

  it('shows none for a value that is not a card: the save is read as strictly as a frame', () => {
    expect(financeOf(saved({ finance: { ...FINANCE, quotes: [] } }))).toBeUndefined();
    expect(financeOf(saved({ finance: { ...FINANCE, logo: 'https://example.com/a.png' } }))).toBeUndefined();
    expect(financeOf(saved({ finance: 'AAPL' }))).toBeUndefined();
  });

  it('reads a card from a tool result only', () => {
    expect(shownFinance({ role: 'user', content: 'x', finance: FINANCE } as Message)).toBeUndefined();
  });
});

describe('the reducer and a finance card', () => {
  const start = { type: 'tool_start', id: 'c1', name: 'prices', label: '' } as AgentEvent;
  const fold = (result: Record<string, unknown>) => {
    const end = { type: 'tool_end', id: 'c1', name: 'prices', label: '', ms: 1, result } as unknown as AgentEvent;
    return [start, end].reduce((st, event, i) => reduce(st, { seq: i + 1, event } as Frame), EMPTY_TRANSCRIPT);
  };

  it('never draws a card for a result that failed', () => {
    const state = fold({ output: 'down', isError: true, finance: FINANCE });
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', state: 'error' });
    expect(state.blocks[0]).not.toHaveProperty('finance');
  });

  it('drops a card it cannot read, and keeps the tool row', () => {
    const state = fold({ output: 'x', summary: 'AAPL', finance: { ...FINANCE, at: -1 } });
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', state: 'done', summary: 'AAPL' });
    expect(state.blocks[0]).not.toHaveProperty('finance');
  });

  it('keeps a copy of the card, not the one the frame carried', () => {
    const finance = structuredClone(FINANCE);
    const row = fold({ output: 'x', finance }).blocks[0];
    expect(row.kind === 'tool' && row.finance).toEqual(FINANCE);
    expect(row.kind === 'tool' && row.finance).not.toBe(finance);
  });
});
