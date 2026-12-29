import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { typedMessage } from './helpers';

const client = vi.hoisted(() => ({
  embed: vi.fn(),
  listModels: vi.fn(),
  complete: vi.fn(),
}));
vi.mock('../src/llm/client', () => client);

const { DEFAULTS } = await import('../src/config');
const store = await import('../src/store/db');
const memory = await import('../src/memory');
const episodes = await import('../src/memory/episodes');
const { captureFromSession } = await import('../src/memory/capture');
const { memoryTool } = await import('../src/tools/personal');

const config = () => structuredClone(DEFAULTS);

const EPISODE = {
  title: 'Planning a trip to Kyoto',
  summary: 'The user wanted a week in Kyoto in April. They decided on a ryokan near Gion and a day trip to Nara.',
  topics: ['travel', 'kyoto', 'japan'],
};

/** Answer each kind of fast-model call by its system prompt. */
function replies(episode: object = EPISODE, facts: string[] = []) {
  client.complete.mockImplementation(async (_host: string, req: { messages: Message[] }) => {
    const system = String(req.messages[0].content);
    if (/Summarise this conversation/.test(system)) return JSON.stringify(episode);
    if (/what a personal assistant should remember/.test(system)) return JSON.stringify({ facts });
    if (/sort facts/.test(system)) return JSON.stringify({ kind: 'fact', sensitive: false, entities: [] });
    return '';
  });
}

const session = (id: string, turns: number) => ({
  id,
  mode: 'chat',
  cwd: '/Users/me',
  holdsMoney: false,
  messages: Array.from({ length: turns }, (_, i): Message[] => [
    typedMessage(`Question ${i + 1} about Kyoto`),
    { role: 'assistant', content: 'An answer.' },
  ]).flat(),
});

beforeEach(() => {
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-episodes-')), 'quail.db'));
  memory.resetEmbedState();
  client.embed.mockReset().mockResolvedValue(undefined);
  client.listModels.mockReset().mockResolvedValue([]);
  client.complete.mockReset();
});
afterEach(() => store.closeDb());

describe('episodes', () => {
  it('summarises a session of three turns', async () => {
    replies();
    const e = await episodes.summariseEpisode(config(), session('abcd1234', 3));
    expect(e).toMatchObject({ sessionId: 'abcd1234', mode: 'chat', cwd: '/Users/me', ...EPISODE });
    expect(episodes.recentEpisodes().map((x) => x.title)).toEqual(['Planning a trip to Kyoto']);
  });

  it('skips a one-line session', async () => {
    replies();
    expect(await episodes.summariseEpisode(config(), session('s1', 1))).toBeUndefined();
    expect(client.complete).not.toHaveBeenCalled();
    expect(episodes.recentEpisodes()).toEqual([]);
  });

  it('replaces the episode when the session grows', async () => {
    replies();
    await episodes.summariseEpisode(config(), session('s2', 3));
    replies({ ...EPISODE, title: 'Kyoto trip, booked' });
    await episodes.summariseEpisode(config(), session('s2', 5));
    expect(episodes.recentEpisodes().map((x) => x.title)).toEqual(['Kyoto trip, booked']);
  });

  it('keeps no summary that holds a secret', async () => {
    replies({ ...EPISODE, summary: 'The user pasted their key sk-live-4f9a8b7c6d5e4f3a to test the API.' });
    expect(await episodes.summariseEpisode(config(), session('s3', 3))).toBeUndefined();
    expect(episodes.recentEpisodes()).toEqual([]);
  });

  it('ignores a reply that is not an episode', async () => {
    replies({ title: 3 });
    expect(await episodes.summariseEpisode(config(), session('s4', 3))).toBeUndefined();
  });

  it('search finds an episode by topic word', async () => {
    replies();
    await episodes.summariseEpisode(config(), session('s5', 3));
    replies({ title: 'Fixing the boiler', summary: 'The user asked how to bleed a radiator.', topics: ['home'] });
    await episodes.summariseEpisode(config(), session('s6', 3));
    expect(episodes.searchEpisodes('japan').map((x) => x.sessionId)).toEqual(['s5']);
    expect(episodes.searchEpisodes('radiator').map((x) => x.sessionId)).toEqual(['s6']);
    expect(episodes.searchEpisodes('')).toEqual([]);
  });

  it('capture writes the episode', async () => {
    replies();
    await captureFromSession(config(), session('s7', 3));
    expect(episodes.recentEpisodes().map((x) => x.sessionId)).toEqual(['s7']);
  });
});

describe('the memory tool', () => {
  it('memory search lists past conversations after the facts', async () => {
    replies();
    store.addMemory('Has been to Kyoto before.');
    await episodes.summariseEpisode(config(), session('abcd1234ef', 3));
    const ctx = { cwd: tmpdir(), config: config(), signal: new AbortController().signal };
    const out = (await memoryTool.run({ action: 'search', text: 'kyoto' }, ctx as never)) as { output: string };
    const lines = out.output.split('\n');
    expect(lines[0]).toMatch(/^#\d+ \(.*\): Has been to Kyoto before\.$/);
    expect(lines[1]).toBe('Past conversations:');
    expect(lines[2]).toMatch(/^abcd1234 \(.*\): Planning a trip to Kyoto — The user wanted a week in Kyoto/);
  });

  it('says so when nothing matches', async () => {
    const ctx = { cwd: tmpdir(), config: config(), signal: new AbortController().signal };
    const out = (await memoryTool.run({ action: 'search', text: 'zebra' }, ctx as never)) as { output: string };
    expect(out.output).toBe('Nothing found.');
  });
});
