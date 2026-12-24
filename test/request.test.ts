import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  buildRequest,
  canonicalMessage,
  freezeTools,
  type StoredMessage,
  saidAt,
  stableStringify,
} from '../src/agent/request';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { normalizeText } from '../src/util/text';
import { FakeOllama } from './fake-ollama';

const prefix = {
  system: 'sys',
  tools: freezeTools([
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'd',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    },
  ]),
};
const history: Message[] = [
  { role: 'user', content: 'hi' },
  {
    role: 'assistant',
    content: '',
    thinking: 'plan',
    tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a', offset: 2 } } }],
  },
  { role: 'tool', content: 'x', tool_name: 'read_file' },
];

describe('buildRequest', () => {
  it('sends the same bytes whether the messages carry their kind or not', () => {
    const kinded: StoredMessage[] = [
      { role: 'user', kind: 'owner', content: 'hi' },
      history[1],
      history[2],
      { role: 'user', kind: 'shell', content: '<user_shell command="ls" exit="0">\na\n</user_shell>' },
      { role: 'assistant', content: 'noted' },
      { role: 'user', kind: 'harness', content: '[automatic check] failed' },
    ];
    const bare = kinded.map(({ kind: _, ...m }) => m);
    for (const reasoning of ['preserve', 'drop'] as const) {
      const a = JSON.stringify(buildRequest({ prefix, history: kinded, reasoning }));
      expect(a).toBe(JSON.stringify(buildRequest({ prefix, history: bare, reasoning })));
      expect(a).not.toContain('"kind"');
    }
  });

  it('produces identical bytes for the same state', () => {
    const a = JSON.stringify(buildRequest({ prefix, history, reasoning: 'preserve' }));
    const b = JSON.stringify(buildRequest({ prefix, history: structuredClone(history), reasoning: 'preserve' }));
    expect(a).toBe(b);
    expect(JSON.stringify(buildRequest({ prefix, history, reasoning: 'preserve' }))).toBe(a);
  });

  it('extends the previous request byte for byte as history grows', () => {
    const r1 = buildRequest({ prefix, history: history.slice(0, 1), reasoning: 'preserve' });
    const r2 = buildRequest({ prefix, history, reasoning: 'preserve' });
    expect(r2.messages.slice(0, r1.messages.length).map((m) => JSON.stringify(m))).toEqual(
      r1.messages.map((m) => JSON.stringify(m)),
    );
  });

  it('applies the reasoning policy to assistant messages only', () => {
    const keep = buildRequest({ prefix, history, reasoning: 'preserve' }).messages;
    const drop = buildRequest({ prefix, history, reasoning: 'drop' }).messages;
    expect(keep[2].thinking).toBe('plan');
    expect(drop[2].thinking).toBeUndefined();
    expect(canonicalMessage({ role: 'user', content: 'x', thinking: 'no' } as Message).thinking).toBeUndefined();
  });
});

describe('canonical serialization', () => {
  it('round-trips an assistant tool call byte-stably, arguments in the model’s order', () => {
    const fromServer: Message = {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          function: {
            name: 'edit',
            arguments: '{"path":"a.ts","old":"x","new":"y"}' as unknown as Record<string, unknown>,
          },
        },
      ],
    };
    const once = canonicalMessage(fromServer);
    const twice = canonicalMessage(structuredClone(once));
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
    expect(Object.keys(once.tool_calls![0].function.arguments)).toEqual(['path', 'old', 'new']);
  });

  it('never sends when a stored message was said: the time is for the transcript, not the model', () => {
    const stored = { role: 'user', content: 'hi', at: 1_797_170_700_000 } as Message;
    expect(JSON.stringify(canonicalMessage(stored))).toBe('{"role":"user","content":"hi"}');
    expect(saidAt(stored)).toBe(1_797_170_700_000);
    expect(saidAt({ role: 'user', content: 'hi' })).toBeUndefined();
    expect(saidAt({ role: 'user', content: 'hi', at: 'noon' } as unknown as Message)).toBeUndefined();
    const sent = buildRequest({ prefix: { system: 's', tools: [] }, history: [stored], reasoning: 'preserve' });
    expect(JSON.stringify(sent.messages)).not.toContain('"at"');
  });

  it('uses a fixed key order and drops empty fields', () => {
    const m = canonicalMessage({ tool_name: 'x', content: 'c', role: 'tool', thinking: '', images: [] } as Message);
    expect(JSON.stringify(m)).toBe('{"role":"tool","content":"c","tool_name":"x"}');
  });

  it('normalizes line endings and terminal noise', () => {
    expect(normalizeText('a\r\nb\rc\x1b[31mred\x1b[0m\x00')).toBe('a\nb\ncred');
    expect(normalizeText('tab\tkept\n')).toBe('tab\tkept\n');
  });

  it('takes out a terminal title, but no lines with it when one runs over a line end', () => {
    expect(normalizeText('a\x1b]0;title\x07b\n')).toBe('ab\n');
    expect(normalizeText('  1│a\x1b]0;my\n  2│b\n  3│title\x07c\n')).toBe('  1│a0;my\n  2│b\n  3│titlec\n');
  });

  it('stableStringify sorts keys', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { f: 1, e: 2 }] } })).toBe(
      '{"a":{"c":[3,{"e":2,"f":1}],"d":2},"b":1}',
    );
  });

  it('freezes tool schemas', () => {
    expect(() => {
      (prefix.tools[0].function as { name: string }).name = 'changed';
    }).toThrow();
  });
});

describe('session prefix stability', () => {
  const fake = new FakeOllama();
  beforeAll(async () => {
    process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-req-'));
    process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
    await fake.start();
  });
  afterAll(() => fake.close());
  beforeEach(() => fake.reset());

  async function session(patch: Partial<Config> = {}) {
    const { createSession } = await import('../src/modes');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-req-proj-'));
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      ...patch,
      models: { ...DEFAULTS.models, code: 'small', fast: 'small' },
    };
    return createSession({ config, mode: 'code', cwd, model: 'small' });
  }
  const run = async (s: Awaited<ReturnType<typeof session>>, text: string) => {
    const evs: AgentEvent[] = [];
    for await (const e of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' }))
      evs.push(e);
    return evs;
  };
  const call = (name: string, args: Record<string, unknown>) => ({
    tool_calls: [{ function: { name, arguments: args } }],
  });

  it('every request extends the previous one exactly, across turns, with reasoning preserved', async () => {
    const s = await session({ reasoning: { replay: { default: 'preserve' } } });
    fake.script = [
      { thinking: 'look ', ...call('list_dir', {}) },
      { thinking: 'ok ', content: 'empty' },
      { content: 'bye' },
    ];
    await run(s, 'what is here?');
    await run(s, 'thanks');
    const render = (i: number) => fake.requests[i].messages.map((m) => JSON.stringify(m));
    for (let i = 1; i < fake.requests.length; i++)
      expect(render(i).slice(0, render(i - 1).length)).toEqual(render(i - 1));
    expect(fake.requests[1].messages[2].thinking).toBe('look ');
    expect(s.perf.prefixBreaks).toBe(0);
    // The session keeps when each message was said, and no request holds that key anywhere.
    expect(s.conversation.view.messages.filter((m) => saidAt(m) !== undefined).map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'assistant',
      'user',
      'assistant',
    ]);
    const holdsAt = (v: unknown): boolean =>
      Array.isArray(v)
        ? v.some(holdsAt)
        : !!v && typeof v === 'object' && ('at' in v || Object.values(v as object).some(holdsAt));
    expect(fake.requests).toHaveLength(3);
    expect(holdsAt(fake.requests)).toBe(false);
  });

  it('stamps the reply an interruption cut off, like any other reply', async () => {
    const s = await session();
    fake.script = [{ content: 'Parsers are programs that read text, one token after another.' }];
    const before = Date.now();
    const stop = new AbortController();
    const cutOff = async () => {
      for await (const e of s.run('tell me about parsers', { signal: stop.signal, approve: async () => 'yes' })) {
        if (e.type === 'text') stop.abort();
      }
    };
    // The run ends by throwing the interruption; the reply is recorded on the way out.
    await expect(cutOff()).rejects.toThrow('Interrupted');
    const cut = s.conversation.view.messages.at(-1);
    expect(cut?.role).toBe('assistant');
    expect(cut?.content).toContain('[Interrupted by the user');
    expect(saidAt(cut as Message)).toBeGreaterThanOrEqual(before);
  });

  it('drops reasoning from requests by default but keeps it in history', async () => {
    const s = await session();
    fake.script = [{ thinking: 'hmm ', content: 'a' }, { content: 'b' }];
    await run(s, 'one');
    await run(s, 'two');
    expect(fake.requests[1].messages[2].thinking).toBeUndefined();
    expect(s.conversation.view.messages[1].thinking).toBe('hmm ');
  });

  it('freezes the system prompt and tools at the first request', async () => {
    const s = await session();
    fake.script = [{ content: 'a' }, { content: 'b' }];
    await run(s, 'one');
    s.tools = s.tools.slice(0, 2); // a late change must not reach the cached prefix
    s.planMode = true;
    await run(s, 'two');
    expect(fake.requests[1].tools).toEqual(fake.requests[0].tools);
    expect(fake.requests[1].messages[0]).toEqual(fake.requests[0].messages[0]);
  });
});

describe('tool surface', () => {
  const fake = new FakeOllama();
  beforeAll(async () => {
    process.env.QUAIL_DATA_DIR ??= mkdtempSync(join(tmpdir(), 'quail-surf-'));
    process.env.QUAIL_DB ??= join(process.env.QUAIL_DATA_DIR, 't.db');
    await fake.start();
  });
  afterAll(() => fake.close());
  beforeEach(() => fake.reset());

  async function session(surface: 'core' | 'all' = 'core') {
    const { createSession } = await import('../src/modes');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-surf-proj-'));
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      tools: { surface, maxOutputTokens: 4000 },
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      models: { ...DEFAULTS.models, code: 'small', fast: 'small' },
    };
    return createSession({ config, mode: 'code', cwd, model: 'small' });
  }
  const go = async (s: Awaited<ReturnType<typeof session>>, text: string) => {
    const evs: AgentEvent[] = [];
    for await (const e of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' }))
      evs.push(e);
    return evs;
  };
  const call = (name: string, args: Record<string, unknown>) => ({
    tool_calls: [{ function: { name, arguments: args } }],
  });

  it('declares the core set plus tool_search and call_tool, and lists the long tail in the system prompt', async () => {
    const s = await session();
    fake.script = [{ content: 'ok' }];
    await go(s, 'hi');
    const names = fake.requests[0].tools!.map((t) => t.function.name);
    expect(names).toEqual(
      expect.arrayContaining(['read_file', 'edit_file', 'run_command', 'tool_search', 'call_tool']),
    );
    expect(names).not.toContain('calculate');
    expect(names).not.toContain('jobs');
    expect(fake.requests[0].messages[0].content).toMatch(/## More tools[\s\S]*- calculate:/);
  });

  it('tool_search returns schemas as a tool result; call_tool runs the real tool with validated arguments', async () => {
    const s = await session();
    fake.script = [
      call('tool_search', { query: 'arithmetic math' }),
      call('call_tool', { name: 'calculate', arguments: { expression: '6*7' } }),
      call('call_tool', { name: 'calculate', arguments: { nope: 1 } }),
      { content: '42' },
    ];
    const evs = await go(s, 'what is 6*7?');
    const results = fake.requests.slice(1).map((r) => r.messages.at(-1)!.content);
    expect(results[0]).toMatch(/"name": "calculate"[\s\S]*"parameters"/);
    expect(results[1]).toMatch(/42/);
    expect(results[2]).toMatch(/Invalid arguments for calculate/);
    expect(evs.filter((e) => e.type === 'tool_end').map((e) => (e as { name: string }).name)).toEqual([
      'tool_search',
      'calculate',
      'calculate',
    ]);
    // History keeps the call as the model made it.
    expect(s.conversation.view.messages.filter((m) => m.role === 'tool').map((m) => m.tool_name)).toEqual([
      'tool_search',
      'call_tool',
      'call_tool',
    ]);
  });

  it('still accepts a long-tail tool called directly by name', async () => {
    const s = await session();
    fake.script = [call('calculate', { expression: '2+2' }), { content: '4' }];
    await go(s, '2+2');
    expect(fake.requests[1].messages.at(-1)!.content).toMatch(/4/);
  });

  it('surface = "all" declares everything', async () => {
    const s = await session('all');
    fake.script = [{ content: 'ok' }];
    await go(s, 'hi');
    const names = fake.requests[0].tools!.map((t) => t.function.name);
    expect(names).toEqual(expect.arrayContaining(['calculate', 'jobs']));
    expect(names).not.toContain('call_tool');
  });
});
