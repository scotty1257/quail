import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildRequest, canonicalMessage, freezeTools, normalizeText, stableStringify } from '../src/agent/request';
import { DEFAULTS, type Config } from '../src/config';
import type { AgentEvent } from '../src/agent/session';
import { FakeOllama } from './fake-ollama';

const prefix = { system: 'sys', tools: freezeTools([{ type: 'function', function: { name: 'read_file', description: 'd', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }]) };
const history: Message[] = [
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: '', thinking: 'plan', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a', offset: 2 } } }] },
  { role: 'tool', content: 'x', tool_name: 'read_file' },
];

describe('buildRequest', () => {
  it('produces identical bytes for the same state', () => {
    const a = JSON.stringify(buildRequest({ prefix, history, reasoning: 'preserve' }));
    const b = JSON.stringify(buildRequest({ prefix, history: structuredClone(history), reasoning: 'preserve' }));
    expect(a).toBe(b);
    expect(JSON.stringify(buildRequest({ prefix, history, reasoning: 'preserve' }))).toBe(a);
  });

  it('extends the previous request byte for byte as history grows', () => {
    const r1 = buildRequest({ prefix, history: history.slice(0, 1), reasoning: 'preserve' });
    const r2 = buildRequest({ prefix, history, reasoning: 'preserve' });
    expect(r2.messages.slice(0, r1.messages.length).map((m) => JSON.stringify(m))).toEqual(r1.messages.map((m) => JSON.stringify(m)));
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
    const fromServer: Message = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'edit', arguments: '{"path":"a.ts","old":"x","new":"y"}' as unknown as Record<string, unknown> } }] };
    const once = canonicalMessage(fromServer);
    const twice = canonicalMessage(structuredClone(once));
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
    expect(Object.keys(once.tool_calls![0].function.arguments)).toEqual(['path', 'old', 'new']);
  });

  it('uses a fixed key order and drops empty fields', () => {
    const m = canonicalMessage({ tool_name: 'x', content: 'c', role: 'tool', thinking: '', images: [] } as Message);
    expect(JSON.stringify(m)).toBe('{"role":"tool","content":"c","tool_name":"x"}');
  });

  it('normalizes line endings and terminal noise', () => {
    expect(normalizeText('a\r\nb\rc\x1b[31mred\x1b[0m\x00')).toBe('a\nb\ncred');
    expect(normalizeText('tab\tkept\n')).toBe('tab\tkept\n');
  });

  it('stableStringify sorts keys', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { f: 1, e: 2 }] } })).toBe('{"a":{"c":[3,{"e":2,"f":1}],"d":2},"b":1}');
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
    const config: Config = { ...structuredClone(DEFAULTS), host: fake.host, grounding: 'off', checkpoints: false, checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false }, ...patch, models: { ...DEFAULTS.models, code: 'small', fast: 'small' } };
    return createSession({ config, mode: 'code', cwd, model: 'small' });
  }
  const run = async (s: Awaited<ReturnType<typeof session>>, text: string) => {
    const evs: AgentEvent[] = [];
    for await (const e of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
    return evs;
  };
  const call = (name: string, args: Record<string, unknown>) => ({ tool_calls: [{ function: { name, arguments: args } }] });

  it('every request extends the previous one exactly, across turns, with reasoning preserved', async () => {
    const s = await session({ reasoning: { replay: { default: 'preserve' } } });
    fake.script = [{ thinking: 'look ', ...call('list_dir', {}) }, { thinking: 'ok ', content: 'empty' }, { content: 'bye' }];
    await run(s, 'what is here?');
    await run(s, 'thanks');
    const render = (i: number) => fake.requests[i].messages.map((m) => JSON.stringify(m));
    for (let i = 1; i < fake.requests.length; i++) expect(render(i).slice(0, render(i - 1).length)).toEqual(render(i - 1));
    expect(fake.requests[1].messages[2].thinking).toBe('look ');
    expect(s.perf.prefixBreaks).toBe(0);
  });

  it('drops reasoning from requests by default but keeps it in history', async () => {
    const s = await session();
    fake.script = [{ thinking: 'hmm ', content: 'a' }, { content: 'b' }];
    await run(s, 'one');
    await run(s, 'two');
    expect(fake.requests[1].messages[2].thinking).toBeUndefined();
    expect(s.messages[1].thinking).toBe('hmm ');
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

  it('puts a compaction summary into history, leaving the system prompt alone', async () => {
    const s = await session();
    fake.script = [{ content: 'a' }, { content: 'b' }, { content: '- the user said one and two' }, { content: 'c' }];
    await run(s, 'one');
    await run(s, 'two');
    const sys = s.system().content;
    expect(await s.compact()).toBe(true);
    // The summarize call uses the same num_ctx: a different value would reload the model on Ollama.
    expect(fake.requests[2].options?.num_ctx).toBe(fake.requests[0].options?.num_ctx);
    expect(s.system().content).toBe(sys);
    expect(s.messages[0].content).toMatch(/^<conversation_summary>\n- the user said one and two\n<\/conversation_summary>\n\ntwo/);
    await run(s, 'three');
    expect(fake.requests.at(-1)!.messages[0].content).toBe(sys);
  });
});
