import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({
  embed: vi.fn(),
  listModels: vi.fn(),
  complete: vi.fn(),
}));
vi.mock('../src/llm/client', () => client);

const { DEFAULTS } = await import('../src/config');
const store = await import('../src/store/db');
const memory = await import('../src/memory');

const config = (userName = '') => ({ ...structuredClone(DEFAULTS), userName });

beforeEach(() => {
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-mem-')), 'quail.db'));
  memory.resetEmbedState();
  client.embed.mockReset();
  client.listModels.mockReset();
  client.complete.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  store.closeDb();
});

describe('a user name with regex characters', () => {
  it('saves a memory and still drops the name when comparing', async () => {
    client.embed.mockResolvedValue(undefined);
    client.listModels.mockResolvedValue([]);
    const c = config('Dr. (Bob');
    const first = await memory.saveMemory(c, 'The user likes tea.');
    expect(await memory.saveMemory(c, 'Dr. (Bob likes tea')).toBe(first);
    expect(await memory.saveMemory(config('A+'), 'Aaa drinks water')).toBeGreaterThan(first);
    expect(
      store
        .allMemories()
        .map((m) => m.text)
        .sort(),
    ).toEqual(['Aaa drinks water', 'The user likes tea.']);
  });
});

describe('when the embedding model fails', () => {
  it('tries again after a minute when the server was only unreachable', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    client.embed.mockResolvedValueOnce(undefined).mockResolvedValue([[1, 0, 0]]);
    client.listModels.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const c = config();
    await memory.recall(c, 'tea');
    await memory.recall(c, 'tea');
    expect(client.embed).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(61_000);
    await memory.recall(c, 'tea');
    expect(client.embed).toHaveBeenCalledTimes(2);
  });

  it('stops asking for the rest of the session when the model is not installed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    client.embed.mockResolvedValue(undefined);
    client.listModels.mockResolvedValue([{ name: 'qwen3.5:4b', size: 1, modified: new Date() }]);
    const c = config();
    await memory.recall(c, 'tea');
    vi.advanceTimersByTime(10 * 60_000);
    await memory.recall(c, 'tea');
    expect(client.embed).toHaveBeenCalledTimes(1);
  });
});

describe('embeddings of a different length', () => {
  it('never compares them, so they cannot cause an update or show up in recall', async () => {
    const old = store.addMemory('Lives in Porto.');
    store.setMemoryEmbedding(old, [1, 0, 0]); // from an earlier embedding model
    client.embed.mockResolvedValue([[1, 0, 0, 0]]);
    client.complete.mockResolvedValue('{"match": 1, "relation": "update"}');
    const c = config();
    expect((await memory.recall(c, 'zzz')).map((m) => m.id)).toEqual([]);
    await memory.saveMemory(c, 'Moved to Lisbon.');
    expect(client.complete).not.toHaveBeenCalled();
    expect(store.allMemories().map((m) => m.text)).toContain('Lives in Porto.');
  });
});

describe('suggesting memories at the end of a chat', () => {
  // Chat memory once saved "The user has an NVIDIA API key set in their .zshrc file" and C++ lexer tips as facts
  // about the user; injected into every later chat, they sent the model reading ~/.zshrc for a key.
  it('asks for facts about the person and skips technical details of the work', async () => {
    client.complete.mockResolvedValue('{"facts": []}');
    await memory.suggestMemories(config(), [{ role: 'user', content: 'Add an NVIDIA provider; my key is in .zshrc' }]);
    const system = client.complete.mock.calls[0][1].messages[0].content as string;
    expect(system).toMatch(/identity, preferences, relationships, routines, goals/);
    expect(system).not.toMatch(/projects/);
    expect(system).toMatch(/code, files, bugs, tools, configuration/);
    expect(system).toMatch(/keys or secrets/);
  });

  // A stored user message starts with the <context> block (time, remembered facts, todos). Once that block was
  // longer than the 1500-character cap, the transcript held only the block and the user's words never reached the model.
  it('sees what the user typed after a long <context> block', async () => {
    client.complete.mockResolvedValue('{"facts": []}');
    const facts = Array.from({ length: 40 }, (_, i) => `- fact number ${i + 1} about something`).join('\n');
    const context = `<context>\nCurrent time: now\nWhat you remember about the user:\n${facts}\n</context>`;
    await memory.suggestMemories(config(), [
      { role: 'user', content: `${context}\n\nI always want metric units, I am a nurse in Leeds.` },
      { role: 'assistant', content: 'Noted.' },
    ]);
    const transcript = client.complete.mock.calls[0][1].messages[1].content as string;
    expect(transcript).toContain('I always want metric units');
    expect(transcript).not.toContain('fact number 3 ');
  });

  it('leaves harness messages in the user role out of the transcript', async () => {
    client.complete.mockResolvedValue('{"facts": []}');
    await memory.suggestMemories(config(), [
      { role: 'user', content: '[automatic check] npm test failed: 3 tests broken' },
      { role: 'user', content: 'I live in Leeds.' },
    ]);
    const transcript = client.complete.mock.calls[0][1].messages[1].content as string;
    expect(transcript).not.toContain('automatic check');
    expect(transcript).toContain('I live in Leeds.');
  });
});
