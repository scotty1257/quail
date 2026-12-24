import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import { buildRequest, canonicalMessage, shownSources } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { projectEvent } from '../src/engine/host';
import { decodeFrame } from '../src/engine/protocol';
import type { Block, Frame } from '../src/interaction/blocks';
import { EMPTY_TRANSCRIPT } from '../src/interaction/blocks';
import type { Source } from '../src/interaction/citations';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import * as store from '../src/store/db';
import { replayItems } from '../src/ui/transcript';
import { FakeOllama } from './fake-ollama';

/**
 * A web search through the whole engine: a chat session on the fake model calls `web_search` against a canned
 * SearXNG reply. The model must read exactly what it read before results carried sources; the sources must reach the
 * transcript, the hub frame, the saved conversation and the conversation reopened from its save.
 */
const fake = new FakeOllama();
const realFetch = globalThis.fetch;
let searxng: () => Response;

const RESULTS = [
  { title: 'Quail facts', url: 'https://birds.example/quail', content: 'Quail are small birds.' },
  { title: 'Quail eggs\nand more', url: 'https://eggs.example/a b', content: 'Speckled.' },
];
const SOURCES: Source[] = [
  { title: 'Quail facts', url: 'https://birds.example/quail' },
  { title: 'Quail eggs and more', url: 'https://eggs.example/a%20b' },
];

beforeAll(async () => {
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR ?? '', 'sources-session.db');
  await fake.start();
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === 'search.test') return searxng();
    return realFetch(input, init);
  });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await fake.close();
});
beforeEach(() => {
  fake.reset();
  searxng = () => new Response(JSON.stringify({ results: RESULTS }), { status: 200 });
});

async function chat(): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'auto',
    checkpoints: false,
    web: { ...DEFAULTS.web, provider: 'searxng', searxngUrl: 'http://search.test' },
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
  };
  return createSession({ config, mode: 'chat', cwd: mkdtempSync(join(tmpdir(), 'quail-sources-')), model: 'small' });
}

async function askAboutQuail() {
  const s = await chat();
  fake.script = [
    { tool_calls: [{ function: { name: 'web_search', arguments: { query: 'quail' } } }] },
    { content: 'Quail are small birds [1].' },
  ];
  const events: AgentEvent[] = [];
  for await (const ev of s.run('what is a quail?', {
    signal: new AbortController().signal,
    approve: async () => 'yes',
  }))
    events.push(ev);
  return { s, events };
}

const toolEnd = (events: AgentEvent[]) => {
  const end = events.find((e) => e.type === 'tool_end');
  if (end?.type !== 'tool_end') throw new Error('no tool_end');
  return end;
};

const blocksOf = (messages: Message[], tools: Session['tools']): Block[] =>
  replayFrames(messages, tools)
    .map((item, k) => ({ seq: k + 1, ...item.body }) as Frame)
    .reduce(reduce, EMPTY_TRANSCRIPT).blocks;

describe('a web search in a conversation', () => {
  it('reaches the model as the same bytes as before: the text, the tool name and nothing else', async () => {
    const { s } = await askAboutQuail();
    const sent = fake.requests[1].messages.at(-1);
    expect(sent?.content).toContain('1. Quail facts\n   https://birds.example/quail');
    expect(Object.keys(sent ?? {}).sort()).toEqual(['content', 'role', 'tool_name']);
    expect(JSON.stringify(fake.requests[1])).not.toContain('"sources"');
    const bare = s.conversation.view.messages.map((m) => {
      const { sources: _sources, ...rest } = m as Message & { sources?: unknown };
      return rest as Message;
    });
    expect(s.conversation.view.messages.some((m) => 'sources' in m)).toBe(true);
    const prefix = { system: 'S', tools: [] };
    expect(JSON.stringify(buildRequest({ prefix, history: s.conversation.view.messages, reasoning: 'drop' }))).toBe(
      JSON.stringify(buildRequest({ prefix, history: bare, reasoning: 'drop' })),
    );
    const stored = s.conversation.view.messages.find((m) => m.role === 'tool') as Message;
    expect(Object.keys(canonicalMessage(stored))).toEqual(['role', 'content', 'tool_name']);
  });

  it('gives the transcript the sources on the tool result, and the reducer puts them on the tool row', async () => {
    const { events } = await askAboutQuail();
    expect(toolEnd(events).result.sources).toEqual(SOURCES);
    const state = events.reduce((st, event, i) => reduce(st, { seq: i + 1, event } as Frame), EMPTY_TRANSCRIPT);
    expect(state.blocks.find((b) => b.kind === 'tool')).toMatchObject({ name: 'web_search', sources: SOURCES });
  });

  it('crosses the hub in the tool_end frame, which decodes', async () => {
    const { events } = await askAboutQuail();
    const event = projectEvent(toolEnd(events));
    const line = JSON.stringify({ kind: 'event', sessionId: 's1', seq: 3, turnId: 't1', at: 1, event });
    const decoded = decodeFrame(line);
    expect(decoded.ok, JSON.stringify(decoded)).toBe(true);
    expect(JSON.parse(line).event.result.sources).toEqual(SOURCES);
  });

  it('is saved with the conversation and comes back when it is reopened, in the page and the terminal', async () => {
    const { s } = await askAboutQuail();
    s.save();
    const saved = store.loadSession(s.id);
    if (!saved) throw new Error('the conversation was not saved');
    const tool = saved.messages.find((m) => m.role === 'tool') as Message;
    expect(shownSources(tool)).toEqual(SOURCES);

    const row = blocksOf(saved.messages, s.tools).find((b) => b.kind === 'tool');
    expect(row).toMatchObject({ kind: 'tool', name: 'web_search', summary: 'earlier', sources: SOURCES });

    const item = replayItems(
      { conversation: Conversation.load({ messages: saved.messages }), tools: s.tools },
      80,
    ).find((i) => i.kind === 'tool');
    expect(item).toMatchObject({ kind: 'tool', result: { output: '', summary: 'earlier', sources: SOURCES } });
  });

  it('carries no sources when the search found nothing', async () => {
    searxng = () => new Response(JSON.stringify({ results: [] }), { status: 200 });
    const { s, events } = await askAboutQuail();
    expect(toolEnd(events).result.sources).toBeUndefined();
    expect(s.conversation.view.messages.some((m) => 'sources' in m)).toBe(false);
  });
});

describe('saved sources that cannot be trusted', () => {
  const saved = (tool: Record<string, unknown>) =>
    [
      { role: 'user', content: 'quail?' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'web_search', arguments: { query: 'q' } } }] },
      { role: 'tool', content: 'text', tool_name: 'web_search', ...tool },
      { role: 'assistant', content: 'Here [1].' },
    ] as Message[];
  const sourcesOf = (messages: Message[]) => {
    const row = blocksOf(messages, []).find((b) => b.kind === 'tool');
    return row?.kind === 'tool' ? row.sources : undefined;
  };

  it('shows the sources a saved result carries', () => {
    expect(sourcesOf(saved({ sources: SOURCES }))).toEqual(SOURCES);
  });

  it('shows none for a value that is not a list of sources', () => {
    expect(sourcesOf(saved({ sources: [{ title: 'x', url: 'javascript:alert(1)' }] }))).toBeUndefined();
    expect(sourcesOf(saved({ sources: 'https://a.example' }))).toBeUndefined();
    expect(sourcesOf(saved({}))).toBeUndefined();
  });

  it('never puts sources on a failed call', () => {
    const start = { type: 'tool_start', id: 'c1', name: 'web_search', label: '' } as AgentEvent;
    const end = {
      type: 'tool_end',
      id: 'c1',
      name: 'web_search',
      label: '',
      ms: 1,
      result: { output: 'failed', isError: true, sources: SOURCES },
    } as AgentEvent;
    const state = [start, end].reduce((st, event, i) => reduce(st, { seq: i + 1, event } as Frame), EMPTY_TRANSCRIPT);
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', state: 'error' });
    expect(state.blocks[0]).not.toHaveProperty('sources');
  });
});
