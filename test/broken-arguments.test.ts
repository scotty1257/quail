import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { readArguments } from '../src/llm/nearjson';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { onTelemetry, setTelemetry, type TelemetryRecord } from '../src/telemetry';
import { defineTool, parseArgs } from '../src/tools/registry';
import { FakeOpenAI } from './fake-openai';

/** A native tool call whose arguments are not quite JSON (#348). */

describe('readArguments', () => {
  it('reads what the model wrote, as it wrote it', () => {
    const grep = { command: String.raw`grep -E '\d+\.\w' a.txt` };
    for (const [raw, args] of [
      ['{"path":"a.txt"}', { path: 'a.txt' }],
      ['', {}],
      ['null', {}],
      ['{}', {}],
      [String.raw`{"command":"grep -E '\d+\.\w' a.txt"}`, grep],
      [String.raw`{"command":"grep -E '\bfoo\d' a.txt"}`, { command: String.raw`grep -E '\bfoo\d' a.txt` }],
      [String.raw`{"text":"echo \"\d\" \\ "}`, { text: 'echo "\\d" \\ ' }],
      [String.raw`{"path":"C:\users\me"}`, { path: String.raw`C:\users\me` }],
      [String.raw`{"text":"it\'s"}`, { text: "it's" }],
      [String.raw`{"text":"caf\u00e9 \d"}`, { text: String.raw`café \d` }],
      ['{"path":"a.txt"}{"path":"a.txt"}', { path: 'a.txt' }],
      ['{"path":"a.txt"}\n{"path": "a.txt"}', { path: 'a.txt' }],
      ['{}{"path":"a.txt"}', { path: 'a.txt' }],
      ['{}{}', {}],
      ['"{\\"path\\":\\"a.txt\\"}"', { path: 'a.txt' }],
      ["{'path':'a.txt'}", { path: 'a.txt' }],
      [
        `{'text': 'say "hi"', 'n': 2, 'all': True, 'other': "it's"}`,
        { text: 'say "hi"', n: 2, all: true, other: "it's" },
      ],
      [String.raw`{'text': 'it\'s'}`, { text: "it's" }],
      ['{"path":"a.txt","limit":5', { path: 'a.txt', limit: 5 }],
      ['{"path":"a.txt",}', { path: 'a.txt' }],
    ] as const)
      expect(readArguments(raw), raw).toEqual(args);
  });

  it('keeps a valid escape as it is, when nothing else in the text needs a repair', () => {
    expect(readArguments(String.raw`{"text":"a\bc\u0041\n"}`)).toEqual({ text: 'a\bcA\n' });
  });

  it('gives up where it would have to guess or finish a value', () => {
    for (const raw of [
      String.raw`{"content":"s.split(\"\n\"); s.match(/\d/)"}`,
      '{"path":"a.txt","content":"half of the fi',
      '{"path":"a.txt","content":',
      '{"path":"a.txt","content":"x\\',
      "{'path':'a.txt','content':'half of the fi",
      "{'text':'it's'}",
      '{"path":"a.txt"}{"path":"b.txt"}',
      '{"path":"a.txt"}{"path":"a.t',
      '{"path":"a.txt"} and then read it',
      '{"path":"a.txt"}5',
      '{"path":"a.txt"}{"path":"a.txt"',
      '{"path" "a.txt"}',
      '{path: a.txt}',
      '["a.txt"]',
      '5',
      '"a.txt"',
      'a.txt',
    ])
      expect(readArguments(raw), raw).toBeUndefined();
  });
});

describe('parseArgs with arguments that hold another layer', () => {
  const run = async () => 'ok';
  const read = defineTool({
    name: 'demo_read',
    description: 'read',
    schema: z.object({ path: z.string(), limit: z.number().optional() }),
    risk: 'safe',
    run,
  });

  it('opens it, and counts the repair', () => {
    for (const raw of [
      { arguments: { path: 'a.txt' } },
      { parameters: { path: 'a.txt' } },
      { arguments: '{"path":"a.txt"}' },
    ])
      expect(parseArgs(read, raw)).toEqual({ ok: true, args: { path: 'a.txt' }, repairs: ['arguments in arguments'] });
  });

  it('leaves one the tool itself takes, or that has other arguments beside it', () => {
    const args = z.object({ arguments: z.record(z.string(), z.unknown()) });
    const wraps = defineTool({ name: 'demo_wraps', description: 'wraps', schema: args, risk: 'safe', run });
    expect(parseArgs(wraps, { arguments: { path: 'a.txt' } })).toEqual({
      ok: true,
      args: { arguments: { path: 'a.txt' } },
    });
    expect(parseArgs(read, { arguments: { path: 'a.txt' }, limit: 2 }).ok).toBe(false);
  });

  it('says that text is not JSON, and shows it', () => {
    const r = parseArgs(read, '{"path" "a.txt"}');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('{"path" "a.txt"}');
      expect(r.error).toContain('demo_read(path: string, limit?: number)');
    }
  });
});

describe('a session with such a call', () => {
  const llama = new FakeOpenAI('llama');
  const records: TelemetryRecord[] = [];
  let off: () => void;
  beforeAll(async () => {
    setTelemetry(false);
    off = onTelemetry((r) => records.push(r));
    await llama.start();
  });
  afterAll(() => {
    off();
    llama.close();
  });
  beforeEach(() => {
    records.length = 0;
    llama.reset();
    setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${llama.base}/v1`, apiKey: 'k' } });
  });

  /** One turn in a folder with an a.txt, where the model's first reply calls `name` with `raw` as its arguments. */
  function turn(name: string, raw: string, then: object[] = [{ content: 'done' }]) {
    return turnOf([{ tool_calls: [{ function: { name, arguments: {} } }], cutArguments: raw }, ...then]);
  }

  /** One turn in such a folder with these replies. */
  async function turnOf(script: object[]) {
    const { createSession } = await import('../src/modes');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-broken-args-'));
    writeFileSync(join(cwd, 'a.txt'), 'one 1\n');
    const models = { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' };
    const config: Config = { ...structuredClone(DEFAULTS), grounding: 'off', checkpoints: false, models };
    const s = createSession({ config, mode: 'code', cwd, model: 'fake/m' });
    llama.script = script;
    const evs: AgentEvent[] = [];
    const o = { signal: new AbortController().signal, approve: async () => 'yes' as const };
    for await (const e of s.run('go', o)) evs.push(e);
    const ends = evs.flatMap((e) => (e.type === 'tool_end' ? [e] : []));
    const messages: readonly Message[] = s.conversation.view.messages;
    return { ends, result: messages.find((m) => m.role === 'tool')?.content ?? '', messages, cwd };
  }

  it.each([
    ['run_command', String.raw`{"command":"grep -E '\d' a.txt || grep 1 a.txt"}`],
    ['read_file', '{"path":"a.txt"}{"path":"a.txt"}'],
    ['read_file', '{}{"path":"a.txt"}'],
    ['read_file', '{"arguments":{"path":"a.txt"}}'],
    ['read_file', "{'path':'a.txt'}"],
  ])('runs it with the arguments the model wrote: %s %s', async (name, raw) => {
    const { ends, result } = await turn(name, raw);
    expect(ends.map((e) => [e.name, e.result.isError ?? false])).toEqual([[name, false]]);
    expect(result).toContain('one 1');
  });

  it('or tells the model its JSON was invalid, and shows it, without running anything', async () => {
    const raw = '{"path":"a.txt","content":"half of the fi';
    const { ends, result, messages } = await turn('write_file', raw, [{ content: 'Sorry.' }]);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ name: 'write_file', result: { isError: true, summary: 'bad arguments' } });
    expect(result).toContain(raw);
    expect(result).toMatch(/not valid JSON/);
    expect(result).toContain('write_file(path: string, content: string');
    expect(result).not.toMatch(/received undefined/);
    // What the server is sent back is valid, and the same in every later request.
    const sent = llama.requests.map((r) => FakeOpenAI.render(r as never));
    expect(sent[1].startsWith(sent[0])).toBe(true);
    const call = messages.find((m) => m.role === 'assistant')?.tool_calls?.[0];
    expect(call).toEqual({ function: { name: 'write_file', arguments: {} } });
    expect(records[0].parseFailures).toBe(1);
  });

  it.each([
    String.raw`{"command":"echo 'a'\''; echo ran > out.txt; echo '\''b'"}`,
    String.raw`{"command":"printf 'x\s' | tr '\s' '\n' > out.txt"}`,
  ])('runs no command that can be read in two ways, native or written as text: %s', async (raw) => {
    const asText = { content: `<tool_call>{"name":"run_command","arguments":${raw}}</tool_call>` };
    for (const { ends, result, cwd } of [await turn('run_command', raw), await turnOf([asText, { content: 'done' }])]) {
      expect(ends.map((e) => [e.name, e.result.summary])).toEqual([['run_command', 'bad arguments']]);
      expect(result).toMatch(/run_command call can be read in two ways/);
      expect(result).toContain(raw);
      expect(existsSync(join(cwd, 'out.txt'))).toBe(false);
    }
  });

  it('shows the start and the end of a long one, not all of it', async () => {
    const { result } = await turn(
      'write_file',
      `{"path":"a.txt" "content":"${Array.from({ length: 4000 }, (_, i) => i).join(' ')} THE END"}`,
    );
    expect(result).toContain('{"path":"a.txt" "content"');
    expect(result).toContain('THE END"}');
    expect(result.length).toBeLessThan(2_500);
  });

  it('says so too for a broken call_tool, and for text in call_tool that is not JSON', async () => {
    const outer = '{"name":"read_file" "arguments":{"path":"a.txt"}}';
    expect((await turn('call_tool', outer)).result).toContain(outer);
    const inner = '{"path" "a.txt"}';
    const { result } = await turn('call_tool', JSON.stringify({ name: 'read_file', arguments: inner }));
    expect(result).toContain(inner);
    expect(result).toMatch(/not valid JSON/);
  });
});
