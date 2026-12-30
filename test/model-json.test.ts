import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredMessage } from '../src/agent/request';

/** The fast model's JSON with the small mistakes local models make, in every background job that reads it (#468). */

const client = vi.hoisted(() => ({ embed: vi.fn(), listModels: vi.fn(), complete: vi.fn() }));
vi.mock('../src/llm/client', async (orig) => ({
  ...(await orig<typeof import('../src/llm/client')>()),
  ...client,
}));
vi.mock('../src/tools/web', async (orig) => ({
  ...(await orig<typeof import('../src/tools/web')>()),
  searchProvider: () => 'duckduckgo',
  search: vi.fn(async () => []),
}));

const { DEFAULTS } = await import('../src/config');
const { suggestCommand } = await import('../src/cli/shellcmd');
const memory = await import('../src/memory');
const { classifyFact } = await import('../src/memory/classify');
const { recentEpisodes, summariseEpisode } = await import('../src/memory/episodes');
const { rebuildProfile, storedProfile } = await import('../src/memory/profile');
const { groundTurn } = await import('../src/modes/grounding');
const store = await import('../src/store/db');
const journal = await import('../src/store/memory');

const config = () => ({
  ...structuredClone(DEFAULTS),
  local: { ...DEFAULTS.local, start: false },
  models: { ...DEFAULTS.models, chat: 'fake/m', code: 'fake/m', heavy: '', fast: 'fake/m' },
});

beforeEach(() => {
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-model-json-')), 'quail.db'));
  memory.resetEmbedState();
  client.embed.mockReset().mockResolvedValue(undefined);
  client.listModels.mockReset().mockResolvedValue([]);
  client.complete.mockReset();
});
afterEach(() => store.closeDb());

describe('sorting a fact', () => {
  const pepper = { kind: 'relationship', sensitive: true, entities: [{ name: 'Pepper', kind: 'pet' }] };

  it.each([
    [
      'a trailing comma',
      '{"kind": "relationship", "sensitive": true, "entities": [{"name": "Pepper", "kind": "pet"},]}',
    ],
    ["Python's True", '{"kind": "relationship", "sensitive": True, "entities": [{"name": "Pepper", "kind": "pet"}]}'],
    [
      'a code fence',
      '```json\n{"kind": "relationship", "sensitive": true, "entities": [{"name": "Pepper", "kind": "pet"}]}\n```',
    ],
  ])('keeps the kind, the names and that it is sensitive after %s', async (_, reply) => {
    client.complete.mockResolvedValue(reply);
    expect(
      await classifyFact(config(), 'Has a sick beagle named Pepper.', { carries: undefined, holdsMoney: false }),
    ).toEqual(pepper);
  });

  it('is a plain fact when the reply was cut off', async () => {
    client.complete.mockResolvedValue(
      '{"kind": "relationship", "sensitive": true, "entities": [{"name": "Pepper", "kind": "pet"}, {"name": "An',
    );
    expect(await classifyFact(config(), 'Has a sick beagle.', { carries: undefined, holdsMoney: false })).toEqual({
      kind: 'fact',
      sensitive: false,
      entities: [],
    });
  });
});

describe('summarising a conversation', () => {
  const session = {
    id: 'kyoto',
    mode: 'chat',
    cwd: '/work',
    holdsMoney: false,
    messages: [1, 2, 3].flatMap((n): Message[] => [
      { role: 'user', content: `Question ${n} about Kyoto` },
      { role: 'assistant', content: 'An answer.' },
    ]),
  };

  it('keeps a summary with a raw line break and a trailing comma', async () => {
    client.complete.mockResolvedValue(
      '{"title": "A week in Kyoto", "summary": "The user wants a ryokan.\nThey chose Gion.", "topics": ["kyoto",]}',
    );
    await summariseEpisode(config(), session);
    expect(recentEpisodes()).toMatchObject([
      { title: 'A week in Kyoto', summary: 'The user wants a ryokan.\nThey chose Gion.', topics: ['kyoto'] },
    ]);
  });

  it('stores nothing from a summary that was cut off', async () => {
    client.complete.mockResolvedValue('{"title": "A week in Kyoto", "summary": "The user wants a {quiet} ryok');
    expect(await summariseEpisode(config(), session)).toBeUndefined();
    expect(recentEpisodes()).toEqual([]);
  });
});

describe('building the profile', () => {
  beforeEach(() => void journal.addRecord({ text: 'Is a nurse in Leeds.', source: 'user' }));

  it('keeps a profile with a raw line break and a trailing comma', async () => {
    client.complete.mockResolvedValue('{"identity": "A nurse.\nLives in Leeds.", "goals": "A half marathon.",}');
    await rebuildProfile(config());
    expect(storedProfile()?.sections).toMatchObject({
      identity: 'A nurse.\nLives in Leeds.',
      goals: 'A half marathon.',
    });
  });

  it('keeps the old profile when the new one was cut off', async () => {
    client.complete.mockResolvedValueOnce('{"identity": "A nurse."}');
    await rebuildProfile(config());
    client.complete.mockResolvedValueOnce('{"identity": "A nurse in Leeds.", "work": "Nights at th');
    await expect(rebuildProfile(config())).rejects.toThrow(/didn't return a profile/);
    expect(storedProfile()?.sections.identity).toBe('A nurse.');
  });
});

describe('finding facts in a conversation', () => {
  const words = 'I am vegetarian and I live in Leeds.';
  const said: StoredMessage[] = [{ role: 'user', kind: 'owner', content: words, ownWords: words }];

  it('keeps every fact of a list with a trailing comma', async () => {
    client.complete.mockResolvedValue('{"facts": ["Is vegetarian.", "Lives in Leeds.",]}');
    expect(await memory.suggestMemories(config(), said, { carries: undefined, holdsMoney: false })).toEqual([
      'Is vegetarian.',
      'Lives in Leeds.',
    ]);
  });

  it('takes no fact from a list that was cut off', async () => {
    client.complete.mockResolvedValue('{"facts": ["Is vegetarian.", "Lives in Lee');
    expect(await memory.suggestMemories(config(), said, { carries: undefined, holdsMoney: false })).toEqual([]);
  });
});

describe('comparing a fact with what is remembered', () => {
  /** Save "Lives in Porto.", then a fact as close to it as `reply` is asked about. */
  async function moveToLisbon(reply: string) {
    const c = config();
    c.models.embed = 'embeddinggemma';
    client.embed.mockResolvedValue([[1, 0, 0]]);
    client.complete.mockImplementation(async (_host: string, req: { messages: Message[] }) =>
      /maintain a list of facts/.test(req.messages[0].content) ? reply : '',
    );
    await memory.rememberFact(c, 'Lives in Porto.');
    await memory.rememberFact(c, 'Moved to Lisbon.');
    return store.allMemories().map((m) => m.text);
  }

  it('replaces the old fact when the answer has a trailing comma', async () => {
    expect(await moveToLisbon('{"match": 1, "relation": "update",}')).toEqual(['Moved to Lisbon.']);
  });

  it('keeps both facts when the answer was cut off', async () => {
    expect(await moveToLisbon('{"match": 1, "relation": "upd')).toHaveLength(2);
  });
});

describe('deciding whether to search first', () => {
  /** What the search row says, or undefined when nothing was searched. */
  async function searched(reply: string) {
    client.complete.mockResolvedValue(reply);
    const first = await groundTurn(config(), 'who won?', [], 'auto', new AbortController().signal).next();
    return first.value && typeof first.value === 'object' && first.value.type === 'tool_start'
      ? first.value.label
      : undefined;
  }

  it.each([
    ['a trailing comma', '{"search": true, "query": "world cup winner",}'],
    ["Python's True", '{"search": True, "query": "world cup winner"}'],
  ])('searches when the decision has %s', async (_, reply) => {
    expect(await searched(reply)).toBe('world cup winner');
  });

  it('does not search for half a query, or for one that is not text', async () => {
    expect(await searched('{"search": true, "query": "world c')).toBeUndefined();
    expect(await searched('{"search": true, "query": ["world cup"]}')).toBeUndefined();
  });
});

describe('a command for ??', () => {
  const suggested = (reply: string) => {
    client.complete.mockResolvedValue(reply);
    return suggestCommand(config(), 'find the numbers', mkdtempSync(join(tmpdir(), 'quail-cmd-')));
  };

  it('is the command, not the JSON around it, when the model wrote a backslash as it is', async () => {
    expect(
      await suggested(String.raw`{"command": "grep -E '\d+' log.txt", "explanation": "Lines with numbers"}`),
    ).toEqual({
      command: String.raw`grep -E '\d+' log.txt`,
      explanation: 'Lines with numbers',
    });
  });

  it.each([
    '{"command": "rm -rf build',
    'Here you go: {"command": "rm -rf build',
    'Sure!\n{ "explanation": "x", "command": "rm -rf build',
    '{command: rm -rf build',
    '["rm", "-rf", "build"]',
    '["rm", "-rf',
    '[{"command": "rm -rf build"}]',
    '{"command": "rm -rf build"}\n{"command": "rm -rf /',
  ])('is nothing when the JSON was cut off or is no answer, never half a command: %s', async (reply) => {
    expect((await suggested(reply)).command).toBe('');
  });

  it('is nothing when the backslashes in it may make another command of it', async () => {
    const reply = String.raw`{"command": "echo 'it'\''s; rm x'", "explanation": ""}`;
    expect((await suggested(reply)).command).toBe('');
    expect((await suggested(String.raw`{"command": "tr '\s' '\n'", "explanation": ""}`)).command).toBe('');
  });

  it.each([
    `curl -s -X POST http://localhost:3000/run -d '{"command": "reboot"}'`,
    `echo '{"command": "reboot"}' | nc localhost 9000`,
    `curl -s localhost:3000/run \\\n  -d '{\n  "command": "reboot"\n}'`,
    `curl -s localhost:3000/run -d '\n{"command": "reboot"}\n'`,
    `curl -s localhost:3000/run -d @- <<EOF\n{"command": "reboot"}\nEOF`,
    `The server takes {"command": "reboot"}, for example.`,
    // The quote that is still open can be lines away.
    `curl -s localhost:3000/run -d '[\n{"command": "reboot"}\n]'`,
    `curl -s localhost:3000/run -d'[\n{"command": "reboot"}\n]'`,
    `curl -s localhost:3000/run -d' [\n{"command": "reboot"}\n]'`,
    `curl -s localhost:3000/run --data'a=1\n{"command": "reboot"}\n'`,
    `curl -s localhost:3000/run -d 'it'\\''s [\n{"command": "reboot"}\n]'`,
    `printf '%s' '{"x": 1}\n{"command": "reboot"}' | nc localhost 9000`,
    `node -e "\n// it's sent as it is\nsend(\n{"command": "reboot"})"`,
    `echo "say \\"hi\\" to\n{"command": "reboot"}"`,
  ])('is never taken from the data that a command sends, or from the middle of a line: %s', async (reply) => {
    expect((await suggested(reply)).command).toBe('');
    expect((await suggested(`\`\`\`sh\n${reply}\n\`\`\``)).command).toBe('');
  });

  it('is read from JSON that starts a line, whatever the model wrote around it', async () => {
    const answer = '{"command": "ls -la", "explanation": "Lists the files"}';
    for (const reply of [
      `Sure!\n${answer}`,
      `Here it is:\n\n\`\`\`json\n  ${answer}\n\`\`\`\nIt lists the files.`,
      `Here's what you're after, and it's the users' own 'ls' with "-la":\n${answer}`,
    ])
      expect(await suggested(reply)).toEqual({ command: 'ls -la', explanation: 'Lists the files' });
    const sends = `{"command": "curl localhost -d '{\\"command\\": \\"reboot\\"}'", "explanation": "Reboots"}`;
    expect((await suggested(sends)).command).toBe(`curl localhost -d '{"command": "reboot"}'`);
  });

  it('is the text itself when the model wrote no JSON', async () => {
    for (const command of [
      String.raw`find . -name '*.ts' -exec wc -l {} \;`,
      "awk '{print $1}' log.txt",
      '[ "$a" = "$b" ] && echo same',
      '[[ -f x ]] && { command -v node; }',
    ])
      expect((await suggested(`\`\`\`sh\n${command}\n\`\`\``)).command).toBe(command);
  });
});
