import type { ToolCall } from 'ollama';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { RepeatedCalls } from '../src/agent/repeats';
import { admitCall } from '../src/agent/toolcall';
import { readArguments } from '../src/llm/nearjson';
import { extractToolCalls } from '../src/llm/toolparse';
import { defineTool, parseArgs, type ToolDef } from '../src/tools/registry';

/**
 * Backslashes a model wrote in JSON as it would in a shell or a file (#348, #468). quail reads what can only mean one
 * thing. The rest is refused with what to write: a command that is nearly the right one is another command.
 */

const run = async () => 'ok';
const shell = defineTool({
  name: 'run_command',
  description: 'run',
  schema: z.object({ command: z.string() }),
  risk: 'safe',
  run,
});
const write = defineTool({
  name: 'write_file',
  description: 'write',
  schema: z.object({ path: z.string(), content: z.string() }),
  risk: 'safe',
  run,
});
const call_tool = defineTool({
  name: 'call_tool',
  description: 'call',
  schema: z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()) }),
  risk: 'safe',
  run,
});
/** MCP tools that take a command, by the names their servers give it. */
const COMMANDS = ['cmd', 'script', 'shell', 'code', 'commands', 'bash_command'];
const inside = z.object({ cmd: z.string() });
const elsewhere = Object.entries({
  ...Object.fromEntries(COMMANDS.map((name) => [name, { [name]: z.string() }])),
  nested: { options: inside },
  optional: { options: inside.optional() },
  listed: { steps: z.array(inside) },
  // A schema that refers to itself.
  lazy: { options: z.lazy(() => inside) },
  // Python servers write an optional object this way.
  either: { options: z.union([inside, z.null()]) },
  mapped: { steps: z.record(z.string(), inside) },
  // What a server's `additionalProperties` becomes.
  named: { steps: z.object({}).catchall(inside) },
}).map(([name, shape]) =>
  defineTool({ name: `mcp__box__${name}`, description: 'run', schema: z.object(shape), risk: 'safe', run }),
);
const tools = [shell, write, call_tool, ...elsewhere];
const known = new Map(tools.map((t) => [t.name, z.toJSONSchema(t.schema) as never]));

type Outcome = { args: Record<string, unknown> } | { refused: string };
/** What the tool a call names would run with, or what the model is told instead. */
function admitted(name: string, args: unknown, unread?: string): Outcome {
  const call = { function: { name, arguments: args as Record<string, unknown> } };
  const byName = new Map<string, ToolDef>(tools.map((t) => [t.name, t]));
  const r = admitCall(call, byName, undefined, new RepeatedCalls(), unread);
  return 'refusal' in r ? { refused: r.refusal.history } : { args: r.args };
}

/** A native call, as the OpenAI-compatible client reads it: with empty arguments and its raw text when it can't. */
function native(name: string, raw: string): Outcome {
  const args = readArguments(raw);
  return args ? admitted(name, args) : admitted(name, {}, raw);
}

/** The ways a call with the arguments `raw` reaches quail: a native call, and calls written as text. */
const ways: [string, (name: string, raw: string) => Outcome | undefined][] = [
  ['a native call', native],
  ['a native call_tool', (name, raw) => native('call_tool', `{"name":"${name}","arguments":${raw}}`)],
  ['a call written as text', (name, raw) => fromText(`<tool_call>{"name":"${name}","arguments":${raw}}</tool_call>`)],
  ['one in the XML shape', (name, raw) => fromText(`<function=${name}>${raw}</function>`)],
  ['one without an arguments key', (name, raw) => fromText(`{"name":"${name}",${raw.slice(1)}`)],
  [
    'one with its arguments in a string',
    (name, raw) => fromText(`{"name":"${name}","arguments":${JSON.stringify(raw)}}`),
  ],
  [
    'call_tool as text',
    (name, raw) => fromText(`{"name":"call_tool","arguments":{"name":"${name}","arguments":${raw}}}`),
  ],
];
function fromText(text: string): Outcome | undefined {
  const [call] = extractToolCalls(text, known, { ended: true }).calls as (ToolCall | undefined)[];
  return call && admitted(call.function.name, call.function.arguments);
}

describe.each(ways)('%s', (_, read) => {
  const command = (raw: string) => read('run_command', `{"command":"${raw}"}`);

  it.each([
    [String.raw`grep -E '\d+\.\w' a.txt`, String.raw`grep -E '\d+\.\w' a.txt`],
    [String.raw`grep \"\d\" a.txt`, String.raw`grep "\d" a.txt`],
    [String.raw`grep '\bfoo\d' a.txt`, String.raw`grep '\bfoo\d' a.txt`],
    [String.raw`sed 's/\/usr\/local/\S/'`, String.raw`sed 's/\/usr\/local/\S/'`],
    ['ls \\\n  -la', 'ls \\\n  -la'],
    [String.raw`printf 'a\nb'`, "printf 'a\nb'"], // valid JSON, so there is nothing to repair
  ])('runs what can only mean one thing: %s', (raw, meant) => {
    expect(command(raw)).toEqual({ args: { command: meant } });
  });

  it.each([
    [String.raw`echo it\'s`, String.raw`\'`],
    [String.raw`echo 'a'\''; touch x; echo '\''b'`, String.raw`\'`],
    [String.raw`sed 's/\s\+/\n/g' a.txt`, String.raw`\n`],
    [String.raw`grep '\d' a.txt\nrm b.txt`, String.raw`\n`],
    [String.raw`sed 's/\\/\//; s/\d//' a.txt`, String.raw`\\`],
    [String.raw`printf '\u00e9 \d'`, String.raw`\u00e9`],
    [`printf 'a\\nb'\necho done`, String.raw`\n`],
  ])('refuses a command that may be another one, and says what to write: %s', (raw, inDoubt) => {
    const r = command(raw) as { refused: string };
    expect(r.refused).toMatch(/^The arguments of this (run_command|call_tool) call can be read in two ways: /);
    expect(r.refused.split('\n')[0]).toContain(inDoubt);
    expect(r.refused).toContain('Nothing was run');
    expect(r.refused).toContain(raw);
    expect(r.refused).toContain('write a backslash as \\\\');
  });

  it('reads the text of a file where only a command would be in doubt', () => {
    const file = (raw: string) => read('write_file', `{"path":"a.py","content":"${raw}"}`);
    for (const [raw, content] of [
      [String.raw`it\'s\nfine`, "it's\nfine"],
      [String.raw`caf\u00e9 \d`, String.raw`café \d`],
      [String.raw`\u00fc\u00bf \d`, String.raw`ü¿ \d`],
      [String.raw`re.sub('\/', '\s')`, String.raw`re.sub('\/', '\s')`],
      ['a\tb\\nc', 'a\tb\nc'],
      ["a\tb + '\\n'", "a\tb + '\n'"],
      [
        String.raw`import re\n\nif re.match('\d', s):\n\treturn s\n`,
        `import re\n\nif re.match('\\d', s):\n\treturn s\n`,
      ],
      [String.raw`if (/\s/.test(s)) {\n  go();\n}\n`, `if (/\\s/.test(s)) {\n  go();\n}\n`],
      [String.raw`const d = /\d/;\n// digits\n/** more */\n`, 'const d = /\\d/;\n// digits\n/** more */\n'],
    ])
      expect(file(raw), raw).toEqual({ args: { path: 'a.py', content } });
  });

  it.each([
    String.raw`s.split('\n')\nre.match('\d')`,
    String.raw`s.split(\"\n\")\nre.match('\d')`,
    String.raw`s.replace(/[\r\n]+/, '\s')`,
    String.raw`s.replace(/\n+/g, '\s')`,
    String.raw`s.split(/\n/).filter((l) => /\S/.test(l))`,
    String.raw`s.match(/\d\n{2}/)`,
    String.raw`s.match(/(\s|\t)*/)`,
    "print('a\\nb')\nprint('c')",
  ])('refuses a file whose line breaks and tabs may be a string’s or a regex’s own: %s', (raw) => {
    const r = read('write_file', `{"path":"a.py","content":"${raw}"}`);
    expect(r).toEqual({ refused: expect.stringMatching(/can be read in two ways: .*\\[nt]/) });
  });

  it.each(COMMANDS)('is as strict with a command that an MCP tool calls %s', (name) => {
    const sent = (raw: string) => read(`mcp__box__${name}`, `{"${name}":"${raw}"}`);
    expect(sent(String.raw`grep -E '\d+' a.txt`)).toEqual({ args: { [name]: String.raw`grep -E '\d+' a.txt` } });
    for (const raw of [String.raw`echo it\'s`, String.raw`grep '\d' a.txt\nrm b.txt`])
      expect(sent(raw), raw).toEqual({ refused: expect.stringContaining('can be read in two ways: ') });
  });

  it.each([
    ['nested', (raw: string) => `{"options":{"cmd":"${raw}"}}`],
    ['lazy', (raw: string) => `{"options":{"cmd":"${raw}"}}`],
    ['optional', (raw: string) => `{"options":{"cmd":"${raw}"}}`],
    ['listed', (raw: string) => `{"steps":[{"cmd":"${raw}"}]}`],
    ['either', (raw: string) => `{"options":{"cmd":"${raw}"}}`],
    ['mapped', (raw: string) => `{"steps":{"build":{"cmd":"${raw}"}}}`],
    ['named', (raw: string) => `{"steps":{"build":{"cmd":"${raw}"}}}`],
  ])('is as strict with a command further inside an MCP tool’s arguments: %s', (name, json) => {
    expect(read(`mcp__box__${name}`, json('ls'))).toEqual({ args: JSON.parse(json('ls')) });
    expect(read(`mcp__box__${name}`, json(String.raw`echo it\'s`))).toEqual({
      refused: expect.stringContaining('can be read in two ways: '),
    });
  });
});

it('reads the arguments of a tool whose schema refers to itself', () => {
  const node: z.ZodType = z.object(
    Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`part${i}`, z.lazy(() => node).optional()])),
  );
  const tool = defineTool({
    name: 'mcp__box__tree',
    description: 'draw',
    schema: z.object({ text: z.string(), root: node.optional() }),
    risk: 'safe',
    run,
  });
  expect(parseArgs(tool, String.raw`{"text":"it\'s"}`)).toMatchObject({ ok: true, args: { text: "it's" } });
});

/** A small deterministic generator, so that a failure is the same every run. */
function rng(seed: number) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

it('gives a command as valid JSON would, or not at all, whatever backslashes the model forgot', () => {
  const pieces = ["'", '"', '\\', '\\\\', '/', '\\/', 'n', '\\n', '\n', '\t', '\\t', '\\d', '\\b', '\\u0041', "'\\''"];
  pieces.push("\\'", '\\"', ' ', '$x', '{', '}', ',', ':', 'a', 'echo ', '; ', '\\\n');
  let ran = 0;
  for (let seed = 1; seed <= 4000; seed++) {
    const next = rng(seed * 7919);
    const meant = Array.from({ length: 1 + Math.floor(next() * 7) }, () => pieces[Math.floor(next() * pieces.length)]);
    const command = `x${meant.join('')}`;
    const slips = next();
    // What valid JSON would hold, with a few of its backslashes forgotten, or added before an apostrophe.
    const raw = JSON.stringify(command)
      .slice(1, -1)
      .replace(/\\\\|\\n|\\t|'/g, (written) => {
        if (next() > slips) return written;
        return { '\\\\': '\\', '\\n': '\n', '\\t': '\t', "'": "\\'" }[written]!;
      });
    let valid: string | undefined;
    try {
      valid = (JSON.parse(`{"command":"${raw}"}`) as { command: string }).command;
    } catch {}
    for (const [way, read] of ways) {
      const r = read('run_command', `{"command":"${raw}"}`);
      if (!r || 'refused' in r) continue;
      ran++;
      expect(r.args, `${way}: ${raw}`).toEqual({ command: valid ?? command });
    }
  }
  expect(ran).toBeGreaterThan(5000);
});
