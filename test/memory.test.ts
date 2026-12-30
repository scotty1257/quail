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

/** saveMemory's local id: these cases predate it returning the whole record. */
const saveId = async (...args: Parameters<typeof memory.saveMemory>) => (await memory.saveMemory(...args)).id;

/** Whether the fast model was asked to compare facts (the dedup judge), as opposed to classifying one. */
const askedToCompare = () =>
  client.complete.mock.calls.some((call) => /maintain a list of facts/.test(String(call[1].messages[0].content)));

// An embedding model set, as semantic memory needs (the default is none).
const config = (userName = '') => {
  const c = { ...structuredClone(DEFAULTS), userName };
  c.models.embed = 'embeddinggemma';
  return c;
};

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
    const first = await saveId(c, 'The user likes tea.');
    expect(await saveId(c, 'Dr. (Bob likes tea')).toBe(first);
    expect(await saveId(config('A+'), 'Aaa drinks water')).toBeGreaterThan(first);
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
    await memory.recall(c, 'tea', 8, false);
    await memory.recall(c, 'tea', 8, false);
    expect(client.embed).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(61_000);
    await memory.recall(c, 'tea', 8, false);
    expect(client.embed).toHaveBeenCalledTimes(2);
  });

  it('stops asking for the rest of the session when the model is not installed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    client.embed.mockResolvedValue(undefined);
    client.listModels.mockResolvedValue([{ name: 'qwen3.5:4b', size: 1, modified: new Date() }]);
    const c = config();
    await memory.recall(c, 'tea', 8, false);
    vi.advanceTimersByTime(10 * 60_000);
    await memory.recall(c, 'tea', 8, false);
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
    expect((await memory.recall(c, 'zzz', 8, false)).map((m) => m.id)).toEqual([]);
    await saveId(c, 'Moved to Lisbon.');
    expect(askedToCompare()).toBe(false);
    expect(store.allMemories().map((m) => m.text)).toContain('Lives in Porto.');
  });
});

describe('suggesting memories at the end of a chat', () => {
  // Chat memory once saved "The user has an NVIDIA API key set in their .zshrc file" and C++ lexer tips as facts
  // about the user; injected into every later chat, they sent the model reading ~/.zshrc for a key.
  it('asks for facts about the person and skips technical details of the work', async () => {
    client.complete.mockResolvedValue('{"facts": []}');
    await memory.suggestMemories(config(), [typedMessage('Add an NVIDIA provider; my key is in .zshrc')], {
      carries: undefined,
      holdsMoney: false,
    });
    const system = client.complete.mock.calls[0][1].messages[0].content as string;
    expect(system).toMatch(/who they are, a standing preference, a relationship, a routine, a goal/);
    // A long-running project the person names earns a memory; the details of the work on it never do.
    expect(system).toMatch(/a goal or a long-running project/);
    expect(system).toMatch(/code, files, bugs, tools, configuration/);
    expect(system).toMatch(/keys or secrets/);
  });

  // A stored user message starts with the <context> block (time, remembered facts, todos). Once that block was
  // longer than the 1500-character cap, the transcript held only the block and the user's words never reached the model.
  it('sees what the user typed after a long <context> block', async () => {
    client.complete.mockResolvedValue('{"facts": []}');
    const facts = Array.from({ length: 40 }, (_, i) => `- fact number ${i + 1} about something`).join('\n');
    const context = `<context>\nCurrent time: now\nWhat you remember about the user:\n${facts}\n</context>`;
    const words = 'I always want metric units, I am a nurse in Leeds.';
    const said: Message[] = [typedMessage(words, `${context}\n\n${words}`), { role: 'assistant', content: 'Noted.' }];
    await memory.suggestMemories(config(), said, { carries: undefined, holdsMoney: false });
    const transcript = client.complete.mock.calls[0][1].messages[1].content as string;
    expect(transcript).toContain('I always want metric units');
    expect(transcript).not.toContain('fact number 3 ');
  });

  it('leaves harness messages in the user role out of the transcript', async () => {
    client.complete.mockResolvedValue('{"facts": []}');
    const said: Message[] = [
      { role: 'user', content: '[automatic check] npm test failed: 3 tests broken' },
      typedMessage('I live in Leeds.'),
    ];
    await memory.suggestMemories(config(), said, { carries: undefined, holdsMoney: false });
    const transcript = client.complete.mock.calls[0][1].messages[1].content as string;
    expect(transcript).not.toContain('automatic check');
    expect(transcript).toContain('I live in Leeds.');
  });
});

describe('saving a fact when the fast model names a wrong candidate', () => {
  // Pepper is the closest existing fact to the new one and Porto the second (cosine 0.78 and 0.62).
  async function seedPepperAndPorto(c: ReturnType<typeof config>) {
    client.embed.mockResolvedValueOnce([[1, 0, 0]]);
    const pepper = await saveId(c, 'Has a beagle named Pepper.');
    client.embed.mockResolvedValueOnce([[0, 1, 0]]);
    const porto = await saveId(c, 'Lives in Porto.');
    return { pepper, porto };
  }

  it('keeps every fact when the index is out of range and there are two candidates', async () => {
    const c = config();
    const { pepper, porto } = await seedPepperAndPorto(c);
    client.embed.mockResolvedValueOnce([[1, 0.8, 0]]);
    client.complete.mockResolvedValue('{"match": 9, "relation": "update"}');
    const lisbon = await saveId(c, 'Moved to Lisbon.');
    expect(store.allMemories().map((m) => m.id)).toEqual(expect.arrayContaining([pepper, porto, lisbon]));
    expect(store.allMemories()).toHaveLength(3);
  });

  it('replaces the fact at the index the model named', async () => {
    const c = config();
    const { pepper } = await seedPepperAndPorto(c);
    client.embed.mockResolvedValueOnce([[1, 0.8, 0]]);
    client.complete.mockResolvedValue('{"match": 2, "relation": "update"}');
    await saveId(c, 'Moved to Lisbon.');
    expect(store.allMemories().map((m) => m.text)).toEqual(
      expect.arrayContaining(['Has a beagle named Pepper.', 'Moved to Lisbon.']),
    );
    expect(store.allMemories()).toHaveLength(2);
    expect(store.allMemories().map((m) => m.id)).toContain(pepper);
  });

  it('treats a lone candidate as the duplicate when the model answers index 0', async () => {
    const c = config();
    client.embed.mockResolvedValueOnce([[1, 0, 0]]);
    const pepper = await saveId(c, 'Has a beagle named Pepper.');
    client.embed.mockResolvedValueOnce([[1, 0, 0]]);
    client.complete.mockResolvedValue('{"match": 0, "relation": "duplicate"}');
    expect(await saveId(c, 'Has a dog called Pepper.')).toBe(pepper);
    expect(store.allMemories()).toHaveLength(1);
  });
});

describe('telling two facts apart when a symbol changes their meaning', () => {
  it('takes one fact in two spellings of its accents for the same, but not one without them', async () => {
    client.complete.mockResolvedValue('{"match": 1, "relation": "different"}');
    const c = config();
    const jose = await saveId(c, 'Has a brother named José.');
    expect(await saveId(c, 'Has a brother named José.'.normalize('NFD'))).toBe(jose);
    expect(await saveId(c, 'Has a brother named Jose.'.normalize('NFD'))).not.toBe(jose);
    expect(store.allMemories().map((m) => m.text)).toContain('Has a brother named José.');
  });

  it('keeps C# apart from C', async () => {
    client.embed.mockResolvedValue([[1, 0, 0]]);
    client.complete.mockResolvedValue('{"match": 1, "relation": "different"}');
    const c = config();
    const first = await saveId(c, 'Knows C.');
    expect(await saveId(c, 'Knows C#.')).not.toBe(first);
    expect(store.allMemories()).toHaveLength(2);
  });

  it('keeps 7.5 kg apart from 75 kg', async () => {
    client.embed.mockResolvedValue([[1, 0, 0]]);
    client.complete.mockResolvedValue('{"match": 1, "relation": "different"}');
    const c = config();
    const first = await saveId(c, 'Weighs 75 kg.');
    expect(await saveId(c, 'Weighs 7.5 kg.')).not.toBe(first);
    expect(store.allMemories()).toHaveLength(2);
  });

  it('still matches a fact that differs only by case and final punctuation', async () => {
    client.embed.mockResolvedValue([[1, 0, 0]]);
    const c = config();
    const first = await saveId(c, 'Lives in Porto.');
    expect(await saveId(c, 'lives in porto')).toBe(first);
    expect(askedToCompare()).toBe(false);
  });
});

describe('with no embedding model set (the default)', () => {
  it('saves and recalls by keyword without asking any server or saying anything', async () => {
    client.complete.mockResolvedValue('NONE');
    const c = { ...structuredClone(DEFAULTS) };
    expect(c.models.embed).toBe('');
    const id = await saveId(c, 'The user deploys with fly.io.');
    expect(id).toBeGreaterThan(0);
    await memory.backfillEmbeddings(c);
    expect((await memory.recall(c, 'fly.io', 8, false)).map((m) => m.text)).toContain('The user deploys with fly.io.');
    expect(client.embed).not.toHaveBeenCalled();
    expect(client.listModels).not.toHaveBeenCalled();
  });
});
