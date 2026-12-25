import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Conversation } from '../src/agent/conversation';
import { buildRequest, canonicalMessage, shownWeather } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { projectEvent } from '../src/engine/host';
import { decodeFrame } from '../src/engine/protocol';
import type { Block, Frame } from '../src/interaction/blocks';
import { EMPTY_TRANSCRIPT } from '../src/interaction/blocks';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import type { WeatherDisplay } from '../src/interaction/weather';
import * as store from '../src/store/db';
import { defineTool } from '../src/tools/registry';
import { replayItems } from '../src/ui/transcript';
import { FakeOllama } from './fake-ollama';

/**
 * A weather result through the whole engine: a chat session on the fake model calls `weather` against a canned
 * Open-Meteo reply. The model must read only the text; the forecast must reach the transcript, the hub frame, the
 * saved conversation and the conversation reopened from its save, as a map does (test/map-session.test.ts).
 */
const fake = new FakeOllama();
const realFetch = globalThis.fetch;

const PORTLAND = { lat: '45.5202471', lon: '-122.674194', display_name: 'Portland, Oregon, United States' };
const METEO = {
  timezone: 'America/Los_Angeles',
  utc_offset_seconds: -28800,
  current: {
    time: '2026-12-21T09:15',
    temperature_2m: 7.4,
    apparent_temperature: 4.6,
    weather_code: 61,
    wind_speed_10m: 13.7,
    precipitation: 0.4,
    relative_humidity_2m: 91,
    is_day: 1,
  },
  daily: {
    time: ['2026-12-21'],
    weather_code: [61],
    temperature_2m_max: [9.2],
    temperature_2m_min: [5.6],
    precipitation_probability_max: [80],
    sunrise: ['2026-12-21T07:50'],
    sunset: ['2026-12-21T16:31'],
  },
};
/** What Open-Meteo adds when it is asked for the hours: the whole day, 1 °C warmer an hour, raining until 11. */
const HOURLY = {
  time: Array.from({ length: 24 }, (_, hour) => `2026-12-21T${String(hour).padStart(2, '0')}:00`),
  temperature_2m: Array.from({ length: 24 }, (_, hour) => hour - 2.4),
  weather_code: Array.from({ length: 24 }, (_, hour) => (hour < 11 ? 61 : 3)),
  precipitation_probability: Array.from({ length: 24 }, (_, hour) => (hour < 11 ? 60 : null)),
  is_day: Array.from({ length: 24 }, (_, hour) => (hour >= 8 && hour <= 16 ? 1 : 0)),
};
const AT = Date.UTC(2026, 11, 21, 17, 15);
const WEATHER: WeatherDisplay = {
  kind: 'weather',
  place: 'Portland, Oregon',
  imperial: false,
  at: AT,
  now: { temp: 7, feels: 5, code: 61, wind: 14, day: true },
  days: [{ date: '2026-12-21', code: 61, hi: 9, lo: 6, rain: 80, sunrise: '07:50', sunset: '16:31' }],
};
/** The same forecast for a question about this morning, asked at 9:15. */
const THIS_MORNING: WeatherDisplay = {
  ...WEATHER,
  hours: {
    date: '2026-12-21',
    part: 'morning',
    list: [
      { hour: 9, temp: 7, code: 61, rain: 60, day: true },
      { hour: 10, temp: 8, code: 61, rain: 60, day: true },
      { hour: 11, temp: 9, code: 3, day: true },
    ],
  },
};

beforeAll(async () => {
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR ?? '', 'weather-session.db');
  vi.spyOn(Intl.NumberFormat.prototype, 'resolvedOptions').mockReturnValue({ locale: 'en-GB' } as never);
  // The card says when the forecast was fetched; the clock is held so the test can name it.
  vi.spyOn(Date, 'now').mockReturnValue(AT);
  await fake.start();
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input, init);
    if (url.host === 'api.open-meteo.com')
      return Response.json(url.searchParams.has('hourly') ? { ...METEO, hourly: HOURLY } : METEO);
    if (url.host === 'nominatim.openstreetmap.org') return new Response(JSON.stringify([PORTLAND]), { status: 200 });
    return new Response('unavailable', { status: 503 });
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
  return createSession({ config, mode: 'chat', cwd: mkdtempSync(join(tmpdir(), 'quail-weather-')), model: 'small' });
}

async function askForWeather(args: Record<string, unknown> = {}) {
  const s = await chat();
  fake.script = [
    { tool_calls: [{ function: { name: 'weather', arguments: args } }] },
    { content: 'Take an umbrella.' },
  ];
  const events: AgentEvent[] = [];
  for await (const ev of s.run('weather?', { signal: new AbortController().signal, approve: async () => 'yes' }))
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

describe('a weather result in a conversation', () => {
  it('reaches the model as the text alone, and the request is the same bytes with or without the forecast', async () => {
    const { s } = await askForWeather();
    const sent = fake.requests[1].messages.at(-1);
    expect(Object.keys(sent ?? {})).toEqual(['role', 'content', 'tool_name']);
    expect(sent?.content).toContain('weather card');
    expect(JSON.stringify(fake.requests[1])).not.toContain('"weather":{');
    expect(JSON.stringify(fake.requests[1])).not.toContain('"kind":"weather"');
    const bare = s.conversation.view.messages.map((m) => {
      const { weather: _weather, ...rest } = m as Message & { weather?: unknown };
      return rest as Message;
    });
    expect(s.conversation.view.messages.some((m) => 'weather' in m)).toBe(true);
    const prefix = { system: 'S', tools: [] };
    expect(JSON.stringify(buildRequest({ prefix, history: s.conversation.view.messages, reasoning: 'drop' }))).toBe(
      JSON.stringify(buildRequest({ prefix, history: bare, reasoning: 'drop' })),
    );
    const stored = s.conversation.view.messages.find((m) => m.role === 'tool') as Message;
    expect(Object.keys(canonicalMessage(stored))).toEqual(['role', 'content', 'tool_name']);
  });

  it('gives the transcript the forecast on the tool result, and the reducer puts it on the tool row', async () => {
    const { events } = await askForWeather();
    expect(toolEnd(events).result.weather).toEqual(WEATHER);
    let state = EMPTY_TRANSCRIPT;
    events.forEach((event, i) => {
      state = reduce(state, { seq: i + 1, event } as Frame);
    });
    const row = state.blocks.find((b) => b.kind === 'tool');
    expect(row).toMatchObject({ kind: 'tool', name: 'weather', state: 'done', weather: WEATHER });
  });

  it('crosses the hub in the tool_end frame, which decodes', async () => {
    const { events } = await askForWeather();
    const event = projectEvent(toolEnd(events));
    const line = JSON.stringify({ kind: 'event', sessionId: 's1', seq: 3, turnId: 't1', at: 1, event });
    const decoded = decodeFrame(line);
    expect(decoded.ok, JSON.stringify(decoded)).toBe(true);
    expect(JSON.parse(line).event.result.weather).toEqual(WEATHER);
  });

  it('is saved with the conversation and shown again when it is reopened, in the page and the terminal', async () => {
    const { s } = await askForWeather();
    s.save();
    const saved = store.loadSession(s.id);
    if (!saved) throw new Error('the conversation was not saved');
    const tool = saved.messages.find((m) => m.role === 'tool') as Message;
    expect(shownWeather(tool)).toEqual(WEATHER);

    const row = blocksOf(saved.messages, s.tools).find((b) => b.kind === 'tool');
    expect(row).toMatchObject({ kind: 'tool', name: 'weather', summary: 'earlier', weather: WEATHER });

    const item = replayItems(
      { conversation: Conversation.load({ messages: saved.messages }), tools: s.tools },
      80,
    ).find((i) => i.kind === 'tool');
    expect(item).toMatchObject({ kind: 'tool', name: 'weather', result: { summary: 'earlier', weather: WEATHER } });
  });
});

describe('the hours of a part of a day in a conversation', () => {
  it('reach the model as lines of text, never as data', async () => {
    await askForWeather({ part: 'morning' });
    const sent = fake.requests[1].messages.at(-1);
    expect(Object.keys(sent ?? {})).toEqual(['role', 'content', 'tool_name']);
    expect(sent?.content).toContain(
      '09:00: light rain, 7°C, rain chance 60%\n10:00: light rain, 8°C, rain chance 60%\n11:00: overcast, 9°C\n',
    );
    expect(sent?.content).not.toContain('08:00');
    expect(JSON.stringify(fake.requests[1])).not.toContain('"hours":');
  });

  it('cross the hub in the tool_end frame', async () => {
    const { events } = await askForWeather({ part: 'morning' });
    expect(toolEnd(events).label).toBe('here · this morning');
    expect(toolEnd(events).result.weather).toEqual(THIS_MORNING);
    const event = projectEvent(toolEnd(events));
    const line = JSON.stringify({ kind: 'event', sessionId: 's1', seq: 3, turnId: 't1', at: 1, event });
    const decoded = decodeFrame(line);
    expect(decoded.ok, JSON.stringify(decoded)).toBe(true);
    expect(JSON.parse(line).event.result.weather).toEqual(THIS_MORNING);
  });

  it('are saved with the conversation and shown again when it is reopened', async () => {
    const { s } = await askForWeather({ part: 'morning' });
    s.save();
    const saved = store.loadSession(s.id);
    if (!saved) throw new Error('the conversation was not saved');
    const row = blocksOf(saved.messages, s.tools).find((b) => b.kind === 'tool');
    expect(row).toMatchObject({ kind: 'tool', name: 'weather', label: 'here · this morning', weather: THIS_MORNING });
  });
});

describe('a weather call that failed', () => {
  it('shows no forecast and saves none, whatever the tool attached', async () => {
    const s = await chat();
    s.tools.push(
      defineTool({
        name: 'broken_weather',
        description: 'Fails, with a forecast attached.',
        schema: z.object({}),
        risk: 'safe',
        label: () => '',
        run: async () => ({ output: 'Open-Meteo is down.', isError: true, summary: 'failed', weather: WEATHER }),
      }),
    );
    fake.script = [
      { tool_calls: [{ function: { name: 'broken_weather', arguments: {} } }] },
      { content: 'I could not get the weather.' },
    ];
    const events: AgentEvent[] = [];
    for await (const ev of s.run('weather?', { signal: new AbortController().signal, approve: async () => 'yes' }))
      events.push(ev);
    expect(toolEnd(events).result.weather).toBeUndefined();
    const stored = s.conversation.view.messages.find((m) => m.role === 'tool');
    expect(stored && 'weather' in stored && stored.weather !== undefined).toBe(false);
    expect(
      blocksOf([...s.conversation.view.messages], s.tools).some((b) => b.kind === 'tool' && b.weather !== undefined),
    ).toBe(false);
  });
});

describe('a saved forecast that cannot be trusted', () => {
  const saved = (tool: Record<string, unknown>) =>
    [
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'weather', arguments: {} } }] },
      { role: 'tool', content: 'text', tool_name: 'weather', ...tool },
      { role: 'assistant', content: 'Rain.' },
    ] as Message[];
  const weatherOf = (messages: Message[]) => {
    const row = blocksOf(messages, []).find((b) => b.kind === 'tool');
    return row?.kind === 'tool' ? row.weather : undefined;
  };

  it('shows the forecast a saved result carries', () => {
    expect(weatherOf(saved({ weather: WEATHER }))).toEqual(WEATHER);
  });

  it('shows none for a value that is not a forecast: the save is read as strictly as a frame', () => {
    expect(weatherOf(saved({ weather: { ...WEATHER, days: [] } }))).toBeUndefined();
    expect(weatherOf(saved({ weather: { ...WEATHER, icon: 'https://example.com/a.png' } }))).toBeUndefined();
    expect(weatherOf(saved({ weather: 'rain' }))).toBeUndefined();
    expect(weatherOf(saved({ weather: WEATHER, tool_name: 'route' }))).toBeUndefined();
  });
});

describe('the reducer and a forecast', () => {
  const start = { type: 'tool_start', id: 'c1', name: 'weather', label: '' } as AgentEvent;
  const fold = (result: Record<string, unknown>) => {
    const end = { type: 'tool_end', id: 'c1', name: 'weather', label: '', ms: 1, result } as unknown as AgentEvent;
    return [start, end].reduce((st, event, i) => reduce(st, { seq: i + 1, event } as Frame), EMPTY_TRANSCRIPT);
  };

  it('never draws a forecast for a result that failed', () => {
    const state = fold({ output: 'down', isError: true, weather: WEATHER });
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', state: 'error' });
    expect(state.blocks[0]).not.toHaveProperty('weather');
  });

  it('drops a forecast it cannot read, and keeps the tool row', () => {
    const state = fold({ output: 'x', summary: 'rain', weather: { ...WEATHER, at: -1 } });
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', state: 'done', summary: 'rain' });
    expect(state.blocks[0]).not.toHaveProperty('weather');
  });

  it('keeps a copy of the forecast, not the one the frame carried', () => {
    const weather = structuredClone(WEATHER);
    const state = fold({ output: 'x', weather });
    const row = state.blocks[0];
    expect(row.kind === 'tool' && row.weather).toEqual(WEATHER);
    expect(row.kind === 'tool' && row.weather).not.toBe(weather);
  });
});
