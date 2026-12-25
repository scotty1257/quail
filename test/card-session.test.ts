import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { messageTokens, shortenMessages } from '../src/agent/compaction';
import { Conversation } from '../src/agent/conversation';
import { buildRequest, canonicalMessage, type StoredMessage, shownCard } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { stripContext } from '../src/attachments';
import { type Config, DEFAULTS } from '../src/config';
import { projectEvent } from '../src/engine/host';
import { decodeFrame } from '../src/engine/protocol';
import type { Block, Frame } from '../src/interaction/blocks';
import { EMPTY_TRANSCRIPT } from '../src/interaction/blocks';
import type { CardDisplay } from '../src/interaction/card';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import { estimateTokens } from '../src/llm/tokens';
import * as store from '../src/store/db';
import { contextBreakdown } from '../src/telemetry/contextbreakdown';
import { defineTool, type ToolResult } from '../src/tools/registry';
import { replayItems } from '../src/ui/transcript';
import { FakeOllama } from './fake-ollama';

/**
 * A display card through the whole engine: a chat session on the fake model calls a tool that attaches one. The model
 * must read only the text; the card must reach the transcript, the hub frame, the saved conversation and the
 * conversation reopened from its save, as a forecast does (test/weather-session.test.ts). A failed call keeps only a
 * card of compiler problems.
 */
const fake = new FakeOllama();

const TABLE: CardDisplay = {
  kind: 'table',
  columns: [{ label: 'hash' }, { label: 'lines', numeric: true }],
  rows: [['only-on-the-card', 3]],
};
const PROBLEMS: CardDisplay = {
  kind: 'problems',
  items: [{ file: 'src/only-on-the-card.ts', line: 1, severity: 'error', message: 'Nope', code: 'TS2304' }],
};

beforeAll(async () => {
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR ?? '', 'card-session.db');
  await fake.start();
});
afterAll(() => fake.close());
beforeEach(() => fake.reset());

/** Runs one chat turn in which the model calls a tool named `query` that answers with `result`. */
async function ask(result: ToolResult) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-card-'));
  const s: Session = await createSession({ config, mode: 'chat', cwd, model: 'small' });
  s.tools.push(
    defineTool({
      name: 'query',
      description: 'Answers with a card attached.',
      schema: z.object({}),
      risk: 'safe',
      label: () => 'all',
      run: async () => result,
    }),
  );
  fake.script = [{ tool_calls: [{ function: { name: 'query', arguments: {} } }] }, { content: 'Done.' }];
  const events: AgentEvent[] = [];
  for await (const ev of s.run('look it up', { signal: new AbortController().signal, approve: async () => 'yes' }))
    events.push(ev);
  return { s, events };
}

const toolEnd = (events: AgentEvent[]) => {
  const end = events.find((e) => e.type === 'tool_end');
  if (end?.type !== 'tool_end') throw new Error('no tool_end');
  return end;
};
const liveRow = (events: AgentEvent[]) =>
  events
    .reduce((st, event, i) => reduce(st, { seq: i + 1, event } as Frame), EMPTY_TRANSCRIPT)
    .blocks.find((b) => b.kind === 'tool');

/** Folds replayed lines as a page does. */
const blocksOf = (messages: Message[], tools: Session['tools']): Block[] =>
  replayFrames(messages, tools)
    .map((item, k) => ({ seq: k + 1, ...item.body }) as Frame)
    .reduce(reduce, EMPTY_TRANSCRIPT).blocks;

/** The saved conversation, its tool message and the page's row for it, as reopening gives them. */
function reopened(s: Session) {
  s.save();
  const saved = store.loadSession(s.id);
  if (!saved) throw new Error('the conversation was not saved');
  const tool = saved.messages.find((m) => m.role === 'tool') as Message;
  const row = blocksOf(saved.messages, s.tools).find((b) => b.kind === 'tool');
  const conversation = Conversation.load({ messages: saved.messages });
  const item = replayItems({ conversation, tools: s.tools }, 80).find((i) => i.kind === 'tool');
  return { tool, row, item };
}

describe('a result with a card in a conversation', () => {
  it('reaches the model as the text alone, and the request is the same bytes with or without the card', async () => {
    const { s } = await ask({ output: 'one row', card: TABLE });
    const sent = fake.requests[1].messages.at(-1);
    expect(Object.keys(sent ?? {})).toEqual(['role', 'content', 'tool_name']);
    expect(JSON.stringify(fake.requests[1])).not.toContain('"card"');
    expect(JSON.stringify(fake.requests[1])).not.toContain('only-on-the-card');
    const history = s.conversation.view.messages;
    expect(history.some((m) => 'card' in m)).toBe(true);
    const bare = history.map((m) => {
      const { card: _card, ...rest } = m as Message & { card?: unknown };
      return rest as Message;
    });
    const prefix = { system: 'S', tools: [] };
    expect(JSON.stringify(buildRequest({ prefix, history, reasoning: 'drop' }))).toBe(
      JSON.stringify(buildRequest({ prefix, history: bare, reasoning: 'drop' })),
    );
    const stored = history.find((m) => m.role === 'tool') as Message;
    expect(Object.keys(canonicalMessage(stored))).toEqual(['role', 'content', 'tool_name']);
  });

  it('takes no room in the context, and stays, with failed, on a result that had to be shortened', () => {
    const rows = Array.from({ length: 500 }, (_, i) => [`only-on-the-card ${i}`, i]);
    const bare: StoredMessage = { role: 'tool', content: 'a row '.repeat(3000), tool_name: 'query' };
    const result: StoredMessage = { ...bare, failed: true, card: { ...TABLE, rows } };
    const sizeOf = messageTokens('small', 'preserve');
    expect(sizeOf(result)).toBe(sizeOf(bare));
    const used = (message: StoredMessage) =>
      contextBreakdown(
        { system: 'S', tools: [], messages: [message], model: 'small', budget: 9000, lastPromptTokens: 0 },
        stripContext,
      ).used;
    expect(used(result)).toBe(used(bare));
    const shorten = (message: StoredMessage) =>
      shortenMessages([message], 1000, sizeOf, (text) => estimateTokens(text, { model: 'small' }), 'small').messages[0];
    expect(shorten(result)).toEqual({ ...shorten(bare), failed: true, card: { ...TABLE, rows } });
    expect(sizeOf(shorten(result))).toBeLessThanOrEqual(1000);
    expect(canonicalMessage(shorten(result), 'preserve', 'small')).toEqual(
      canonicalMessage(shorten(bare), 'preserve', 'small'),
    );
  });

  it('gives the transcript the card on the tool result, and the reducer puts it on the tool row', async () => {
    const { events } = await ask({ output: 'one row', card: TABLE });
    expect(toolEnd(events).result.card).toEqual(TABLE);
    expect(liveRow(events)).toMatchObject({ kind: 'tool', name: 'query', state: 'done', card: TABLE });
  });

  it('crosses the hub in the tool_end frame, which decodes, even when the output had to be cut', async () => {
    const { events } = await ask({ output: 'x'.repeat(40_000), card: TABLE });
    const event = projectEvent(toolEnd(events));
    const line = JSON.stringify({ kind: 'event', sessionId: 's1', seq: 3, turnId: 't1', at: 1, event });
    const decoded = decodeFrame(line);
    expect(decoded.ok, JSON.stringify(decoded)).toBe(true);
    expect(JSON.parse(line).event.result.card).toEqual(TABLE);
  });

  it('is saved with the conversation and shown again when it is reopened, in the page and the terminal', async () => {
    const { s } = await ask({ output: 'one row', card: TABLE });
    const { tool, row, item } = reopened(s);
    expect(shownCard(tool)).toEqual(TABLE);
    expect(row).toMatchObject({ kind: 'tool', name: 'query', summary: 'earlier', card: TABLE });
    expect(item).toMatchObject({ kind: 'tool', name: 'query', result: { summary: 'earlier', card: TABLE } });
  });
});

describe('a failed call with a card', () => {
  const failed = (card: CardDisplay) => ({ output: 'exit 2', isError: true, summary: 'exit 2', card });

  it('keeps a problems card, live and after the conversation is reopened', async () => {
    const { s, events } = await ask(failed(PROBLEMS));
    expect(toolEnd(events).result.card).toEqual(PROBLEMS);
    expect(liveRow(events)).toMatchObject({ kind: 'tool', state: 'error', card: PROBLEMS });
    const { tool, row, item } = reopened(s);
    expect(shownCard(tool)).toEqual(PROBLEMS);
    expect(row).toMatchObject({ kind: 'tool', card: PROBLEMS });
    expect(item).toMatchObject({ kind: 'tool', result: { card: PROBLEMS } });
    expect(JSON.stringify(fake.requests[1])).not.toContain('only-on-the-card');
  });

  it('loses a table card, live and after the conversation is reopened', async () => {
    const { s, events } = await ask(failed(TABLE));
    expect(toolEnd(events).result.card).toBeUndefined();
    expect(liveRow(events)).not.toHaveProperty('card');
    const { tool, row } = reopened(s);
    expect(tool).not.toHaveProperty('card');
    expect(row).not.toHaveProperty('card');
  });
});

describe('a saved card that cannot be trusted', () => {
  const saved = (tool: Record<string, unknown>) =>
    [
      { role: 'user', content: 'look it up' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'query', arguments: {} } }] },
      { role: 'tool', content: 'text', tool_name: 'query', ...tool },
      { role: 'assistant', content: 'Done.' },
    ] as Message[];
  const cardOf = (messages: Message[]) => {
    const row = blocksOf(messages, []).find((b) => b.kind === 'tool');
    return row?.kind === 'tool' ? row.card : undefined;
  };

  it('shows the card a saved result carries', () => {
    expect(cardOf(saved({ card: TABLE }))).toEqual(TABLE);
  });

  it('shows none for a value that is not a card: the save is read as strictly as a frame', () => {
    expect(cardOf(saved({ card: { ...TABLE, rows: [['a\u001b', 1]] } }))).toBeUndefined();
    expect(cardOf(saved({ card: { ...TABLE, href: 'https://example.com' } }))).toBeUndefined();
    expect(cardOf(saved({ card: 'table' }))).toBeUndefined();
  });

  it('reads a card from a tool result only', () => {
    expect(shownCard({ role: 'user', content: 'x', card: TABLE } as Message)).toBeUndefined();
  });

  it('keeps only a problems card on a call that was cut off mid-run', () => {
    const interrupted = (card: CardDisplay) => saved({ content: 'Interrupted by the user.', card });
    expect(cardOf(interrupted(TABLE))).toBeUndefined();
    expect(cardOf(interrupted(PROBLEMS))).toEqual(PROBLEMS);
  });
});

describe('the reducer and a card', () => {
  const start = { type: 'tool_start', id: 'c1', name: 'query', label: '' } as AgentEvent;
  const fold = (result: Record<string, unknown>) => {
    const end = { type: 'tool_end', id: 'c1', name: 'query', label: '', ms: 1, result } as unknown as AgentEvent;
    return [start, end].reduce((st, event, i) => reduce(st, { seq: i + 1, event } as Frame), EMPTY_TRANSCRIPT);
  };

  it('draws only a problems card for a result that failed', () => {
    const table = fold({ output: 'down', isError: true, card: TABLE });
    expect(table.blocks[0]).toMatchObject({ kind: 'tool', state: 'error' });
    expect(table.blocks[0]).not.toHaveProperty('card');
    const problems = fold({ output: 'exit 2', isError: true, card: PROBLEMS });
    expect(problems.blocks[0]).toMatchObject({ kind: 'tool', state: 'error', card: PROBLEMS });
  });

  it('drops a card it cannot read, and keeps the tool row', () => {
    const state = fold({ output: 'x', summary: 'all', card: { ...TABLE, columns: [] } });
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', state: 'done', summary: 'all' });
    expect(state.blocks[0]).not.toHaveProperty('card');
  });

  it('keeps a copy of the card, not the one the frame carried', () => {
    const card = structuredClone(TABLE);
    const row = fold({ output: 'x', card }).blocks[0];
    expect(row.kind === 'tool' && row.card).toEqual(TABLE);
    expect(row.kind === 'tool' && row.card).not.toBe(card);
  });
});
