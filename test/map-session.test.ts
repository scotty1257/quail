import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Conversation } from '../src/agent/conversation';
import { buildRequest, canonicalMessage, shownMap } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { projectEvent } from '../src/engine/host';
import { decodeFrame } from '../src/engine/protocol';
import type { Block, Frame } from '../src/interaction/blocks';
import { EMPTY_TRANSCRIPT } from '../src/interaction/blocks';
import type { MapDisplay } from '../src/interaction/map';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import * as store from '../src/store/db';
import { defineTool } from '../src/tools/registry';
import { replayItems } from '../src/ui/transcript';
import { FakeOllama } from './fake-ollama';

/**
 * A place result through the whole engine: a chat session on the fake model calls `places` against canned
 * OpenStreetMap replies. The model must read the tool's text and nothing of the map; the map must reach
 * the transcript, the hub frame, the saved conversation and the conversation reopened from its save.
 */
const fake = new FakeOllama();
const realFetch = globalThis.fetch;

const PORTLAND = { lat: '45.5202471', lon: '-122.674194', display_name: 'Portland, Oregon, United States' };
const CAFES = [
  { lat: '45.5223', lon: '-122.6734', name: 'Stumptown Coffee', category: 'amenity', type: 'cafe' },
  { lat: '45.5194', lon: '-122.6815', name: 'Case Study Coffee', category: 'amenity', type: 'cafe' },
];
const MAP: MapDisplay = {
  kind: 'map',
  points: [
    { lat: 45.5223, lon: -122.6734, label: 'Stumptown Coffee', details: { kind: 'cafe' } },
    { lat: 45.5194, lon: -122.6815, label: 'Case Study Coffee', details: { kind: 'cafe' } },
  ],
  origin: { lat: 45.520247, lon: -122.674194, label: 'Portland, Oregon', you: true },
};

beforeAll(async () => {
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR ?? '', 'map-session.db');
  vi.spyOn(Intl.NumberFormat.prototype, 'resolvedOptions').mockReturnValue({ locale: 'en-GB' } as never);
  await fake.start();
  // The fake model is a real local server; everything else is OpenStreetMap, answered from here.
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input, init);
    if (url.host !== 'nominatim.openstreetmap.org') return new Response('unavailable', { status: 503 });
    const body = url.searchParams.get('amenity') === 'cafe' ? CAFES : [PORTLAND];
    return new Response(JSON.stringify(body), { status: 200 });
  });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await fake.close();
});
beforeEach(() => fake.reset());

async function chat(): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    location: 'Portland, Oregon',
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
  };
  return createSession({ config, mode: 'chat', cwd: mkdtempSync(join(tmpdir(), 'quail-map-')), model: 'small' });
}

const PLACES_TEXT = [
  '"coffee" within 2.0 km of Portland, Oregon (from the quail config) (closest first, straight-line distance):',
  '1. Stumptown Coffee — 237 m · cafe',
  '   map: https://www.openstreetmap.org/?mlat=45.52230&mlon=-122.67340#map=18/45.52230/-122.67340',
  '2. Case Study Coffee — 577 m · cafe',
  '   map: https://www.openstreetmap.org/?mlat=45.51940&mlon=-122.68150#map=18/45.51940/-122.68150',
  'Recommend the one or two that fit the request best and say why. Do not recite the whole list unless the user asked for one.',
].join('\n');

async function askForCoffee() {
  const s = await chat();
  fake.script = [
    { tool_calls: [{ function: { name: 'places', arguments: { what: 'coffee' } } }] },
    { content: 'Stumptown is the closest.' },
  ];
  const events: AgentEvent[] = [];
  for await (const ev of s.run('coffee near me?', { signal: new AbortController().signal, approve: async () => 'yes' }))
    events.push(ev);
  return { s, events };
}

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

describe('a place result in a conversation', () => {
  it('reaches the model as its text and the tool name, and nothing of the map', async () => {
    const { s } = await askForCoffee();
    const sent = fake.requests[1].messages.at(-1);
    expect(sent).toEqual({ role: 'tool', content: PLACES_TEXT, tool_name: 'places' });
    expect(JSON.stringify(fake.requests[1])).not.toContain('"map"');
    expect(JSON.stringify(fake.requests[1])).not.toContain('maps.apple.com');
    // The same history with the maps taken off builds the same request, byte for byte.
    const bare = s.conversation.view.messages.map((m) => {
      const { map: _map, ...rest } = m as Message & { map?: unknown };
      return rest as Message;
    });
    expect(s.conversation.view.messages.some((m) => 'map' in m)).toBe(true);
    const prefix = { system: 'S', tools: [] };
    expect(JSON.stringify(buildRequest({ prefix, history: s.conversation.view.messages, reasoning: 'drop' }))).toBe(
      JSON.stringify(buildRequest({ prefix, history: bare, reasoning: 'drop' })),
    );
    const stored = s.conversation.view.messages.find((m) => m.role === 'tool') as Message;
    expect(Object.keys(canonicalMessage(stored))).toEqual(['role', 'content', 'tool_name']);
  });

  it('gives the transcript the map on the tool result, and the reducer puts it on the tool row', async () => {
    const { events } = await askForCoffee();
    const end = toolEnd(events);
    expect(end.result.output).toBe(PLACES_TEXT);
    expect(end.result.map).toEqual(MAP);
    let state = EMPTY_TRANSCRIPT;
    events.forEach((event, i) => {
      state = reduce(state, { seq: i + 1, event } as Frame);
    });
    const row = state.blocks.find((b) => b.kind === 'tool');
    expect(row).toMatchObject({ kind: 'tool', name: 'places', state: 'done', map: MAP });
  });

  it('crosses the hub in the tool_end frame, which decodes', async () => {
    const { events } = await askForCoffee();
    const event = projectEvent(toolEnd(events));
    const line = JSON.stringify({ kind: 'event', sessionId: 's1', seq: 3, turnId: 't1', at: 1, event });
    const decoded = decodeFrame(line);
    expect(decoded.ok, JSON.stringify(decoded)).toBe(true);
    expect(JSON.parse(line).event.result.map).toEqual(MAP);
  });

  it('is saved with the conversation and shown again when it is reopened, in the page and the terminal', async () => {
    const { s } = await askForCoffee();
    s.save();
    const saved = store.loadSession(s.id);
    if (!saved) throw new Error('the conversation was not saved');
    const tool = saved.messages.find((m) => m.role === 'tool') as Message;
    expect(shownMap(tool)).toEqual(MAP);

    const row = blocksOf(saved.messages, s.tools).find((b) => b.kind === 'tool');
    expect(row).toMatchObject({ kind: 'tool', name: 'places', summary: 'earlier', map: MAP });

    const item = replayItems(
      { conversation: Conversation.load({ messages: saved.messages }), tools: s.tools },
      80,
    ).find((i) => i.kind === 'tool');
    expect(item).toMatchObject({ kind: 'tool', name: 'places', result: { output: '', summary: 'earlier', map: MAP } });
  });
});

describe('a call that failed', () => {
  it('shows no map and saves none, whatever the tool attached', async () => {
    const s = await chat();
    // A tool that says it failed and still hands over places: a mistake in a tool, or an MCP server's.
    s.tools.push(
      defineTool({
        name: 'lost',
        description: 'Fails, with a map attached.',
        schema: z.object({}),
        risk: 'safe',
        label: () => '',
        run: async () => ({ output: 'No place by that name.', isError: true, summary: 'not found', map: MAP }),
      }),
    );
    fake.script = [
      { tool_calls: [{ function: { name: 'lost', arguments: {} } }] },
      { content: 'I could not find it.' },
    ];
    const events: AgentEvent[] = [];
    for await (const ev of s.run('where is it?', { signal: new AbortController().signal, approve: async () => 'yes' }))
      events.push(ev);
    const end = toolEnd(events);
    expect(end.result).toMatchObject({ output: 'No place by that name.', isError: true });
    expect(end.result.map).toBeUndefined();
    const stored = s.conversation.view.messages.find((m) => m.role === 'tool');
    expect(stored?.content).toBe('No place by that name.');
    expect(stored && 'map' in stored && stored.map !== undefined).toBe(false);
    expect(
      blocksOf([...s.conversation.view.messages], s.tools).some((b) => b.kind === 'tool' && b.map !== undefined),
    ).toBe(false);
  });
});

describe('a saved map that cannot be trusted', () => {
  const call = (name: string) => ({ function: { name, arguments: { what: 'coffee' } } });
  const saved = (tool: Record<string, unknown>, calls = [call('places')]) =>
    [
      { role: 'user', content: 'coffee?' },
      { role: 'assistant', content: '', tool_calls: calls },
      { role: 'tool', content: 'text', tool_name: 'places', ...tool },
      { role: 'assistant', content: 'Here.' },
    ] as Message[];
  const mapOf = (messages: Message[]) => {
    const row = blocksOf(messages, []).find((b) => b.kind === 'tool');
    return row?.kind === 'tool' ? row.map : undefined;
  };

  it('shows the map a saved result carries', () => {
    expect(mapOf(saved({ map: MAP }))).toEqual(MAP);
  });

  it('shows none for a value that is not a map: the save is read as strictly as a frame', () => {
    expect(mapOf(saved({ map: { ...MAP, points: [{ lat: 123, lon: 0, label: 'x' }] } }))).toBeUndefined();
    expect(mapOf(saved({ map: { ...MAP, tiles: 'https://tiles.example/{z}/{x}/{y}.png' } }))).toBeUndefined();
    expect(mapOf(saved({ map: 'https://maps.example' }))).toBeUndefined();
    expect(mapOf(saved({}))).toBeUndefined();
  });

  it('shows none when the result does not answer that call', () => {
    // The second call's result is missing, and the first result names another tool.
    expect(mapOf(saved({ map: MAP, tool_name: 'route' }))).toBeUndefined();
    const two = saved({ map: MAP }, [call('now'), call('places')]);
    const rows = blocksOf(two, []).filter((b) => b.kind === 'tool');
    expect(rows.map((r) => (r.kind === 'tool' ? r.map : 'x'))).toEqual([undefined, undefined]);
  });

  it('never draws a map for a result that failed', () => {
    const end = {
      type: 'tool_end',
      id: 'c1',
      name: 'route',
      label: '',
      ms: 1,
      result: { output: 'No route', isError: true, map: MAP },
    } as AgentEvent;
    const start = { type: 'tool_start', id: 'c1', name: 'route', label: '' } as AgentEvent;
    const state = [start, end].reduce((st, event, i) => reduce(st, { seq: i + 1, event } as Frame), EMPTY_TRANSCRIPT);
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', state: 'error' });
    expect(state.blocks[0]).not.toHaveProperty('map');
  });

  it('drops a map the reducer cannot read, and keeps the tool row', () => {
    const start = { type: 'tool_start', id: 'c1', name: 'places', label: '' } as AgentEvent;
    const end = {
      type: 'tool_end',
      id: 'c1',
      name: 'places',
      label: '',
      ms: 1,
      result: { output: 'x', summary: '1 found', map: { kind: 'map', points: [{ lat: 'north', lon: 0, label: '' }] } },
    } as unknown as AgentEvent;
    const state = [start, end].reduce((st, event, i) => reduce(st, { seq: i + 1, event } as Frame), EMPTY_TRANSCRIPT);
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', state: 'done', summary: '1 found' });
    expect(state.blocks[0]).not.toHaveProperty('map');
  });
});
