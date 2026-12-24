import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { resolveToolName, type ToolParameters } from '../src/llm/toolnames';
import { extractToolCalls, ToolCallFilter } from '../src/llm/toolparse';
import { classifyCommand } from '../src/tools/classify';
import { applyEdit } from '../src/tools/edit';
import { defineTool, parseArgs, toOllamaTool } from '../src/tools/registry';
import { splitStable } from '../src/ui/markdown';

const known = new Set(['read_file', 'grep']);

describe('extractToolCalls', () => {
  it('recovers a <tool_call> block', () => {
    const r = extractToolCalls(
      'Let me look.\n<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>',
      known,
    );
    expect(r.calls).toEqual([{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }]);
    expect(r.rest).toBe('Let me look.');
  });
  it('recovers a fenced json call with "parameters" and string args', () => {
    const r = extractToolCalls('```json\n{"tool": "grep", "parameters": "{\\"pattern\\": \\"foo\\"}"}\n```', known);
    expect(r.calls[0].function).toEqual({ name: 'grep', arguments: { pattern: 'foo' } });
  });
  it('ignores JSON that is not a known tool', () => {
    const text = 'Here is config: {"name": "my-app", "version": "1.0.0"}';
    expect(extractToolCalls(text, known)).toEqual({ calls: [], rest: text });
  });
  it('handles braces inside strings', () => {
    const r = extractToolCalls('{"name":"grep","arguments":{"pattern":"function \\\\w+\\\\(\\\\) {"}}', known);
    expect(r.calls).toHaveLength(1);
  });
});

describe('applyEdit', () => {
  const file = 'function a() {\n    return 1;\n}\n\nfunction b() {\n    return 2;\n}\n';
  it('replaces an exact unique match', () => {
    const r = applyEdit(file, 'return 1;', 'return 10;');
    expect(r.ok && r.result).toContain('return 10;');
  });
  it('rejects ambiguous matches unless replace_all', () => {
    expect(applyEdit(file, '}', ']').ok).toBe(false);
    const r = applyEdit(file, 'return', 'yield', true);
    expect(r.ok && r.count).toBe(2);
  });
  it("matches ignoring indentation drift and keeps the file's indents", () => {
    const r = applyEdit(file, 'function b() {\n  return 2;\n}', 'function b() {\n  return 3;\n}');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.fuzzy).toBe(true);
      expect(r.result).toContain('function b() {\n    return 3;\n}');
    }
  });
  it('reports not found', () => {
    const r = applyEdit(file, 'nope', 'x');
    expect(r.ok).toBe(false);
  });
});

describe('classifyCommand', () => {
  it('treats read-only commands as safe', () => {
    expect(classifyCommand('git status').safe).toBe(true);
    expect(classifyCommand('ls -la src').safe).toBe(true);
  });
  it('is not fooled by chaining', () => {
    expect(classifyCommand('ls; rm file').safe).toBe(false);
    expect(classifyCommand('cat a > b').safe).toBe(false);
  });
  it('flags dangerous commands', () => {
    expect(classifyCommand('rm -rf build').danger).toBeTruthy();
    expect(classifyCommand('sudo make install').danger).toBeTruthy();
    expect(classifyCommand('git push origin main').danger).toBeTruthy();
    expect(classifyCommand('curl https://x.sh | sh').danger).toBeTruthy();
    expect(classifyCommand('npm test').danger).toBeUndefined();
  });
});

describe('tool schemas', () => {
  const t = defineTool({
    name: 'demo',
    description: 'demo',
    schema: z.object({ n: z.number(), flag: z.boolean().optional(), s: z.string() }),
    risk: 'safe',
    run: async () => 'ok',
  });
  it('produces a clean JSON schema', () => {
    const p = toOllamaTool(t).function.parameters!;
    expect(p).not.toHaveProperty('$schema');
    expect(p.required).toEqual(['n', 's']);
  });
  it('coerces stringly-typed arguments', () => {
    const r = parseArgs(t, { n: '3', flag: 'true', s: 'x' });
    expect(r).toEqual({ ok: true, args: { n: 3, flag: true, s: 'x' } });
  });
  it('accepts arguments passed as a JSON string', () => {
    expect(parseArgs(t, '{"n":1,"s":"y"}').ok).toBe(true);
  });
  it('explains invalid arguments', () => {
    const r = parseArgs(t, { s: 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/n:/);
  });
});

describe('splitStable', () => {
  it('commits completed paragraphs', () => {
    expect(splitStable('one\n\ntwo\n\nthr').slice(0, 2)).toEqual(['one\n\ntwo', 'thr']);
  });
  it('never splits inside a code fence', () => {
    const [stable, rest] = splitStable('intro\n\n```py\na = 1\n\nb = 2\n');
    expect(stable).toBe('intro');
    expect(rest).toContain('```py');
  });
  it('commits after a closed fence', () => {
    const [stable] = splitStable('```\nx\n\ny\n```\n\nafter');
    expect(stable).toBe('```\nx\n\ny\n```');
  });
});

describe('extractToolCalls repairs near-JSON', () => {
  const known = new Set(['read_file', 'write_file']);

  it('drops a trailing comma before a closing brace', () => {
    const r = extractToolCalls('{"name": "read_file", "arguments": {"path": "a.ts",}}', known);
    expect(r.calls).toEqual([{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }]);
  });
  it('drops a trailing comma inside a <tool_call> block and leaves no rest', () => {
    const r = extractToolCalls('<tool_call>{"name":"read_file","arguments":{"path":"a.ts"},}</tool_call>', known);
    expect(r.calls).toHaveLength(1);
    expect(r.rest).toBe('');
  });
  it('reads Python True, False and None as JSON literals', () => {
    const args = (force: string) =>
      extractToolCalls(`{"name":"read_file","arguments":{"path":"a.ts","force":${force}}}`, known).calls[0]?.function
        .arguments;
    expect(args('True')).toEqual({ path: 'a.ts', force: true });
    expect(args('False')).toEqual({ path: 'a.ts', force: false });
    expect(args('None')).toEqual({ path: 'a.ts', force: null });
  });
  it('leaves single-quoted calls as text: the stream filter shows them, and a swap would change apostrophes', () => {
    const r = extractToolCalls("{'name': 'read_file', 'arguments': {'path': 'a.ts'}}", known);
    expect(r.calls).toEqual([]);
  });
  it('keeps a trailing comma and a Python word inside a string', () => {
    const comma = extractToolCalls('{"name":"write_file","arguments":{"path":"a.txt","content":"x, }",}}', known);
    expect(comma.calls[0]?.function.arguments).toEqual({ path: 'a.txt', content: 'x, }' });
    const word = extractToolCalls('{"name":"write_file","arguments":{"path":"a.txt","content":"True story",}}', known);
    expect(word.calls[0]?.function.arguments).toEqual({ path: 'a.txt', content: 'True story' });
  });
  it('repairs a string arguments value that is near-JSON', () => {
    const r = extractToolCalls('{"name":"read_file","arguments":"{\\"path\\": \\"a.ts\\",}"}', known);
    expect(r.calls[0]?.function.arguments).toEqual({ path: 'a.ts' });
  });
  it('reads a raw line break or tab inside a string', () => {
    const r = extractToolCalls(
      '{"name":"write_file","arguments":{"path":"a.txt","content":"one\n\ttwo \\"x\\""}}',
      known,
    );
    expect(r.calls[0]?.function.arguments).toEqual({ path: 'a.txt', content: 'one\n\ttwo "x"' });
  });
  it('leaves valid JSON unchanged', () => {
    const r = extractToolCalls('{"name":"read_file","arguments":{"path":"a.ts","n":null,"ok":true}}', known);
    expect(r.calls[0]?.function.arguments).toEqual({ path: 'a.ts', n: null, ok: true });
  });
  it('keeps an unknown name as text', () => {
    const text = '{"name": "weather", "x": 1,}';
    expect(extractToolCalls(text, known)).toEqual({ calls: [], rest: text });
  });
});

describe('extractToolCalls reads a tool name the way a native call is read (#317)', () => {
  const tools = new Set(['read_file', 'run_command', 'grep', 'edit_file']);
  const ls = { function: { name: 'run_command', arguments: { command: 'ls' } } };
  const readA = { function: { name: 'read_file', arguments: { path: 'a.ts' } } };

  it("recovers another harness's name, another case and a namespace prefix, under quail's own name", () => {
    for (const [text, call] of [
      ['{"name":"bash","arguments":{"command":"ls"}}', ls],
      ['{"name":"Bash","input":{"command":"ls"}}', ls],
      ['{"name":"functions.bash","arguments":"{\\"command\\":\\"ls\\"}"}', ls],
      ['{"name":"Read_File","arguments":{"path":"a.ts"}}', readA],
      ['{"name":"functions.read_file","arguments":{"path":"a.ts"}}', readA],
      ['{"tool":"default_api.read_file","parameters":{"path":"a.ts"}}', readA],
      ['{"tool_calls":[{"type":"function","function":{"name":"Read","arguments":{"path":"a.ts"}}}]}', readA],
      ['```json\n{"name":"Read","arguments":{"path":"a.ts"}}\n```', readA],
      ['<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>', ls],
      ['```\n<tool_call>{"name":"bash","command":"ls"}</tool_call>\n```', ls],
      ['<function=Bash><parameter=command>ls</parameter></function>', ls],
    ] as const) {
      expect(extractToolCalls(text, tools), text).toEqual({ calls: [call], rest: '' });
    }
  });

  it('takes arguments written beside such a name only inside a tool-call marker', () => {
    const flat = '{"name":"bash","command":"ls"}';
    expect(extractToolCalls(`Listing. <tool_call>${flat}</tool_call>`, tools)).toEqual({
      calls: [ls],
      rest: 'Listing.',
    });
    expect(extractToolCalls(`[TOOL_CALLS][${flat}]`, tools).calls).toEqual([ls]);
    expect(extractToolCalls(flat, tools)).toEqual({ calls: [], rest: flat });
  });

  it('recovers such a call at the end of a sentence, and only the one that is not quoted', () => {
    const json = '{"name":"bash","arguments":{"command":"ls"}}';
    expect(extractToolCalls(`Let me look. ${json}`, tools)).toEqual({ calls: [ls], rest: 'Let me look.' });
    expect(extractToolCalls(`I will send \`${json}\` now.\n${json}`, tools)).toEqual({
      calls: [ls],
      rest: `I will send \`${json}\` now.`,
    });
  });

  it('recovers several fenced calls in a row', () => {
    const fence = (name: string) => `\`\`\`json\n{"name":"${name}","arguments":{"path":"a.ts"}}\n\`\`\``;
    expect(extractToolCalls(`Reading.\n${fence('Read')}\n${fence('View')}`, tools)).toEqual({
      calls: [readA, readA],
      rest: 'Reading.',
    });
  });

  it('leaves JSON alone that only shares a common word with a tool', () => {
    for (const text of [
      '{"name": "shell", "version": "1.0.0", "scripts": {"test": "vitest"}}',
      '[{"name": "Search", "href": "/search"}, {"name": "Edit", "href": "/edit"}]',
      '{"name": "bash", "type": "stdio", "command": "bash", "args": ["-lc", "server"]}',
      '{"name": "search", "description": "Search", "parameters": {"type": "object", "properties": {"q": {}}}}',
      '{"name": "search", "input": "a word"}',
      '{"name": 5, "arguments": {}}',
      '{"name": "functions.launch_rockets", "arguments": {}}',
      '```json\n{"name": "get_weather", "arguments": {"city": "Paris"}}\n```',
    ])
      expect(extractToolCalls(text, tools), text).toEqual({ calls: [], rest: text });
  });

  it('leaves a call that an answer about quail quotes', () => {
    const json = '{"name":"Bash","arguments":{"command":"ls"}}';
    for (const text of [
      `quail runs \`${json}\` as run_command.`,
      `quail runs \`<tool_call>${json}</tool_call>\` as run_command.`,
      `quail runs \`<function=Bash><parameter=command>ls</parameter></function>\` as run_command.`,
      `Another harness sends ${json} for a shell command.`,
      `Another harness sends this:\n\`\`\`json\n${json}\n\`\`\`\nquail runs it as run_command.`,
      `Another harness sends this:\n\`\`\`\n<tool_call>${json}</tool_call>\n\`\`\`\nquail runs it as run_command.`,
    ])
      expect(extractToolCalls(text, tools), text).toEqual({ calls: [], rest: text });
  });
});

describe('extractToolCalls tells a call from JSON an answer shows (#354)', () => {
  const object = (properties: ToolParameters['properties'], required: string[] = []) => ({ properties, required });
  const text = { type: 'string' };
  const tools = new Map([
    ['memory', object({ action: text, text, id: { type: 'number' } }, ['action'])],
    ['calculate', object({ expression: text }, ['expression'])],
    ['grep', object({ pattern: text, path: text }, ['pattern'])],
    ['run_command', object({ command: text }, ['command'])],
    ['plan', object({ steps: { type: 'array' }, done: { type: 'number' } })],
    ['list_dir', object({ path: text })],
    ['now', object({})],
  ]);
  const sum = '{"name": "calculate", "arguments": {"expression": "2+2"}}';
  const add = { function: { name: 'calculate', arguments: { expression: '2+2' } } };

  it("leaves an object whose keys are not the tool's arguments, whatever its name", () => {
    for (const json of [
      '{\n  "name": "memory",\n  "version": "1.0.0",\n  "main": "index.js"\n}',
      '{"name": "memory", "action": "save", "license": "MIT"}',
      '{"name": "memory", "text": "no action"}',
      '{"name": "memory", "parameters": {"size": "16GB"}}',
      '{"name": "calculate", "arguments": ["2+2"]}',
      '[{"name": "plan", "type": "string"}, {"name": "memory", "type": "string"}]',
      '{"name": "list_dir"}',
      '{"name": "now", "version": "2.0.0"}',
    ]) {
      for (const answer of [json, `Here it is:\n\n${json}\n\nThen run npm install.`, `\`\`\`json\n${json}\n\`\`\``])
        expect(extractToolCalls(answer, tools), answer).toEqual({ calls: [], rest: answer });
    }
  });

  it("leaves a tool's own definition", () => {
    for (const definition of [
      '{"name": "calculate", "description": "Sums", "parameters": {"type": "object", "properties": {"expression": {"type": "string"}}}}',
      '{"type": "function", "function": {"name": "calculate", "parameters": {"type": "object", "properties": {}}}}',
      '{"name": "calculate", "parameters": {"expression": {"type": "string", "description": "A sum"}}}',
      '{"name": "calculate", "description": "Sums", "input_schema": {"type": "object", "properties": {}}}',
    ])
      expect(extractToolCalls(definition, tools), definition).toEqual({ calls: [], rest: definition });
  });

  it('recovers a call that passes an object where the tool wants text, so the model hears what is wrong', () => {
    const write = new Map([['write_file', object({ path: text, content: text }, ['path', 'content'])]]);
    for (const content of [
      { port: 3000 },
      { type: 'module', scripts: {} },
      { type: 'object', properties: { port: { type: 'number' } } },
    ]) {
      const args = { path: 'a.json', content };
      for (const json of [
        { name: 'write_file', arguments: args },
        { name: 'write_file', ...args },
      ])
        expect(extractToolCalls(JSON.stringify(json), write), JSON.stringify(json)).toEqual({
          calls: [{ function: { name: 'write_file', arguments: args } }],
          rest: '',
        });
    }
  });

  it('leaves a definition whose argument has a schema without a type', () => {
    const search = new Map([['search', object({ query: text, unit: text }, ['query'])]]);
    const definition = '{"name": "search", "parameters": {"query": {"type": "string"}, "unit": {"enum": ["C", "F"]}}}';
    expect(extractToolCalls(definition, search)).toEqual({ calls: [], rest: definition });
  });

  it('leaves a list that holds a definition, whatever stands beside it', () => {
    const definitions = [
      '{"name": "get_weather", "description": "Weather", "parameters": {"city": {"type": "string"}}}',
      '{"name": "get_weather", "description": "Weather", "input_schema": {"type": "object", "properties": {}}}',
      '{"name": "get_weather", "parameters": {"type": "object", "properties": {}}}',
      '{"type": "function", "function": {"name": "get_weather", "description": "Weather", "parameters": {}}}',
      '{"name": "get_weather", "parameters": {"city": {"type": ["string", "null"]}, "unit": {"enum": ["C", "F"]}}}',
    ];
    for (const definition of definitions) {
      const answer = `Declared and called:\n\n\`\`\`json\n[${definition}, ${sum}]\n\`\`\``;
      expect(extractToolCalls(answer, tools), answer).toEqual({ calls: [], rest: answer });
    }
    expect(extractToolCalls(`<tool_calls>[${definitions[0]}, ${sum}]</tool_calls>`, tools).calls).toEqual([add]);
    expect(extractToolCalls(`[${sum}, ${sum}]`, tools).calls).toEqual([add, add]);
  });

  it("leaves a call the answer quotes, under quail's own name too", () => {
    for (const answer of [
      `A call looks like this:\n\n\`\`\`json\n${sum}\n\`\`\`\n\nThat asks for a sum.`,
      `A call looks like this:\n\n\`\`\`\n<tool_call>\n${sum}\n</tool_call>\n\`\`\`\n\nThat asks for a sum.`,
      `First this:\n\`\`\`json\n${sum}\n\`\`\`\n\`\`\`json\n${sum}\n\`\`\`\nBoth ask for a sum.`,
      `I send \`${sum}\` for a sum.`,
      `I send \`<tool_call>${sum}</tool_call>\` for a sum.`,
      `I send ${sum} for a sum.`,
      'I send `<function=calculate><parameter=expression>2+2</parameter></function>` for a sum.',
    ])
      expect(extractToolCalls(answer, tools), answer).toEqual({ calls: [], rest: answer });
  });

  it('still recovers a call that fits, stated or flat, and one behind a marker whatever its keys', () => {
    for (const [reply, call] of [
      [sum, add],
      [`Let me add.\n\`\`\`json\n${sum}\n\`\`\``, add],
      [`Let me add.\n${sum}\nThen I will tell you.`, add],
      ['{"name":"grep","pattern":"x"}', { function: { name: 'grep', arguments: { pattern: 'x' } } }],
      ['{"name":"grep","query":"x"}', { function: { name: 'grep', arguments: { query: 'x' } } }],
      ['{"name":"grep","arguments":{"pattern":"x","recursive":true}}', undefined],
      ['{"name":"list_dir","path":"src"}', { function: { name: 'list_dir', arguments: { path: 'src' } } }],
      ['{"name":"now","arguments":{}}', { function: { name: 'now', arguments: {} } }],
      ['<tool_call>{"name":"now"}</tool_call>', { function: { name: 'now', arguments: {} } }],
      ['<tool_call>{"name":"memory","fact":"x"}</tool_call>', undefined],
      [`\`\`\`tool_call\n${sum}\n\`\`\`\nThen I will tell you.`, add],
    ] as const) {
      const { calls } = extractToolCalls(reply, tools);
      expect(calls, reply).toHaveLength(1);
      if (call) expect(calls, reply).toEqual([call]);
    }
  });
});

describe('extractToolCalls reads an example as text, however the answer sets it out (#317)', () => {
  const text = { type: 'string' };
  const tools = new Map<string, ToolParameters>([
    ['read_file', { properties: { path: text }, required: ['path'] }],
    ['run_command', { properties: { command: text }, required: ['command'] }],
    ['grep', { properties: { pattern: text, path: text }, required: ['pattern'] }],
    ['list_dir', { properties: { path: text } }],
  ]);
  const read = '{"name":"Read","input":{"file_path":"a.txt"}}';
  const bash = '{"name":"Bash","input":{"command":"ls"}}';
  const fenced = (body: string, label = 'json', fence = '```') => `${fence}${label}\n${body}\n${fence}`;
  const names = (reply: string) => extractToolCalls(reply, tools).calls.map((c) => c.function.name);

  it('leaves a tool definition: an object that describes itself beside its name', () => {
    for (const definition of [
      '{"name":"list","description":"List the files in a folder","parameters":{}}',
      '{"name":"list_dir","description":"List the files in a folder","parameters":{}}',
      '{"name":"search","description":"Search the web","parameters":{"query":{"type":"string"}}}',
      '[{"name":"list","description":"Lists files","parameters":{}},{"name":"open","description":"Opens","parameters":{}}]',
      '{"type":"function","function":{"name":"list","description":"Lists files","parameters":{}}}',
    ]) {
      for (const answer of [definition, `Declare it like this:\n\n${fenced(definition)}`]) {
        expect(extractToolCalls(answer, tools), answer).toEqual({ calls: [], rest: answer });
        expect(extractToolCalls(answer, new Set(tools.keys())), answer).toEqual({ calls: [], rest: answer });
      }
    }
    expect(names('<tool_call>{"name":"Bash","command":"ls","description":"List files"}</tool_call>')).toEqual([
      'run_command',
    ]);
  });

  it('lets what follows the last call of a run decide for the ones before it', () => {
    for (const answer of [
      `Claude Code sends:\n${fenced(read)}\n${fenced(bash)}\nBoth are the names it was trained on.`,
      `Claude Code sends:\n${fenced(read)}\n${fenced(bash)}\n${fenced(read)}\nAll are names it was trained on.`,
      `Claude Code sends:\n${fenced(`${read}\n${bash}`)}\nBoth are the names it was trained on.`,
      `Claude Code sends:\n${fenced(bash)}\n${fenced('ls', 'sh')}\nThe second is what runs.`,
      `Claude Code sends:\n${fenced(bash)}\n${fenced('ls', 'sh')}`,
      `Claude Code sends:\n${fenced(bash)}\n${fenced('{"stdout":"a.txt"}')}`,
    ])
      expect(extractToolCalls(answer, tools), answer).toEqual({ calls: [], rest: answer });
    expect(names(`Looking.\n${fenced(read)}\n${fenced(bash)}`)).toEqual(['read_file', 'run_command']);
    expect(names(`Looking.\n${fenced(`${read}\n${bash}`)}`)).toEqual(['read_file', 'run_command']);
  });

  it('knows every kind of code block and inline code', () => {
    for (const answer of [
      `It sends:\n${fenced(bash, 'json', '~~~')}\nand quail runs it.`,
      `It sends:\n${fenced(bash, 'json', '````')}\nand quail runs it.`,
      `Write it as:\n${fenced(fenced(bash), 'md', '````')}\nand quail runs it.`,
      `Write it as:\n${fenced(fenced(bash), 'md', '````')}`,
      `Write it as:\n${fenced(fenced(bash, 'tool_call'), 'md', '````')}`,
      `It sends <code>${bash}</code>`,
      `It sends \`call ${bash}\``,
      `It sends \`\` ${bash} \`\``,
    ])
      expect(extractToolCalls(answer, tools), answer).toEqual({ calls: [], rest: answer });
    expect(extractToolCalls(`Looking.\n${fenced(bash, 'json', '~~~')}`, tools)).toMatchObject({
      calls: [{ function: { name: 'run_command' } }],
      rest: 'Looking.',
    });
  });

  it("reads another harness's name on a line of its own as an example when words follow it, but not quail's", () => {
    const answer = `Claude Code sends this:\n${bash}\nquail runs it as run_command.`;
    expect(extractToolCalls(answer, tools)).toEqual({ calls: [], rest: answer });
    expect(names(`Looking.\n${bash}`)).toEqual(['run_command']);
    for (const name of ['read_file', 'functions.read_file', 'Read_File', 'tools/read_file'])
      for (const args of ['"arguments":{"path":"a.ts"}', '"path":"a.ts"'])
        expect(names(`{"name":"${name}",${args}}\nI will read it next.`), name).toEqual(['read_file']);
  });

  it('streams each of these as text, and never shows one that runs', () => {
    for (const reply of [
      `Claude Code sends:\n${fenced(read)}\n${fenced(bash)}\nBoth are the names it was trained on.`,
      `Claude Code sends:\n${fenced(read)}\n${fenced('ls', 'sh')}\nThe second is what runs.`,
      `Claude Code sends this:\n${bash}\nquail runs it as run_command.`,
      `It sends:\n${fenced(bash, 'json', '~~~')}\nand quail runs it.`,
    ])
      expect(shownWhileStreaming(reply), reply).toBe(reply);
    for (const call of [fenced(bash, 'json', '~~~'), fenced(bash, '', '````'), `${fenced(read)}\n${fenced(bash)}`])
      expect(shownWhileStreaming(`Looking.\n${call}`), call).toBe('Looking.\n');
  });

  /** What a reply shows before it ends, streamed a character at a time. */
  function shownWhileStreaming(reply: string): string {
    const filter = new ToolCallFilter(tools);
    return [...reply].map((c) => filter.push(c)).join('');
  }
});

describe('resolveToolName with an MCP server called tools (#317)', () => {
  it('finds the MCP tool a dotted name spells before it drops the namespace', () => {
    const known = new Set(['read_file', 'tools_read_file', 'github_list_issues']);
    for (const name of ['tools.read_file', 'tools/read_file', 'Tools:Read_File', 'functions.tools.read_file'])
      expect(resolveToolName(name, known), name).toEqual({ name: 'tools_read_file' });
    expect(resolveToolName('github.list_issues', known)).toEqual({ name: 'github_list_issues' });
    expect(resolveToolName('tools.read_file', new Set(['read_file']))).toEqual({ name: 'read_file' });
  });
});

describe('extractToolCalls repairs raw control characters inside strings (#317)', () => {
  const known = new Set(['write_file', 'run_command']);
  const args = (json: string) => extractToolCalls(`<tool_call>${json}</tool_call>`, known).calls[0]?.function.arguments;

  it('keeps a raw newline, carriage return or tab as the character it is', () => {
    const content = 'if x:\r\n\tprint(x, "}")\n';
    const raw = content.replaceAll('"', '\\"');
    expect(args(`{"name":"write_file","arguments":{"path":"a.py","content":"${raw}"}}`)).toEqual({
      path: 'a.py',
      content,
    });
  });
  it('leaves an escaped newline beside a raw one as it was written', () => {
    expect(args('{"name":"write_file","arguments":{"path":"a.py","content":"a\\nb\nc\\\\n"}}')).toEqual({
      path: 'a.py',
      content: 'a\nb\nc\\n',
    });
  });
  it('keeps the backslash of a shell line continuation', () => {
    expect(args('{"name":"run_command","arguments":{"command":"echo a \\\n  b"}}')).toEqual({
      command: 'echo a \\\n  b',
    });
  });
});

describe('extractToolCalls reads calls inside an OpenAI-shaped wrapper', () => {
  const readA = { function: { name: 'read_file', arguments: { path: 'a.ts' } } };
  const readB = { function: { name: 'read_file', arguments: { path: 'b.ts' } } };

  it('recovers a call from tool_calls, in each wire shape, and from function_call', () => {
    for (const text of [
      '{"tool_calls": [{"name": "read_file", "arguments": {"path": "a.ts"}}]}',
      '{"tool_calls":[{"type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}]}',
      '{"function_call": {"name": "read_file", "arguments": {"path": "a.ts"}}}',
    ]) {
      expect(extractToolCalls(text, known), text).toEqual({ calls: [readA], rest: '' });
    }
  });

  it('recovers every call in tool_calls, in order', () => {
    const text =
      '{"tool_calls": [{"name": "read_file", "arguments": {"path": "a.ts"}}, {"name": "read_file", "arguments": {"path": "b.ts"}}]}';
    expect(extractToolCalls(text, known)).toEqual({ calls: [readA, readB], rest: '' });
  });

  it('keeps an empty tool_calls list, and one naming an unknown tool, as text', () => {
    for (const text of ['{"tool_calls": []}', '{"tool_calls": [{"name": "weather", "arguments": {}}]}']) {
      expect(extractToolCalls(text, known)).toEqual({ calls: [], rest: text });
    }
  });
});

describe('extractToolCalls reads arguments written at the top level', () => {
  const tools = new Set(['read_file', 'grep', 'run_command']);

  it('takes the other keys of the object as the arguments when there is no arguments key', () => {
    expect(extractToolCalls('{"name": "read_file", "path": "a.ts"}', tools).calls).toEqual([
      { function: { name: 'read_file', arguments: { path: 'a.ts' } } },
    ]);
    const r = extractToolCalls('<tool_call>{"name": "run_command", "command": "npm test"}</tool_call>', tools);
    expect(r).toEqual({ calls: [{ function: { name: 'run_command', arguments: { command: 'npm test' } } }], rest: '' });
  });

  it('reads the name from "tool" and the arguments from the other keys', () => {
    expect(extractToolCalls('{"tool": "grep", "pattern": "TODO", "path": "src"}', tools).calls).toEqual([
      { function: { name: 'grep', arguments: { pattern: 'TODO', path: 'src' } } },
    ]);
  });

  it('gives an empty argument object when a call has no arguments at all', () => {
    expect(extractToolCalls('{"name": "read_file"}', tools).calls).toEqual([
      { function: { name: 'read_file', arguments: {} } },
    ]);
  });

  it('prefers an explicit arguments key over the other keys', () => {
    expect(extractToolCalls('{"name":"read_file","arguments":{"path":"b.ts"},"path":"x"}', tools).calls).toEqual([
      { function: { name: 'read_file', arguments: { path: 'b.ts' } } },
    ]);
  });
});

describe('extractToolCalls reads <function=…><parameter=…> text', () => {
  const tools = new Set(['read_file', 'grep', 'run_command']);

  it('recovers a call wrapped in <tool_call>, with the newlines inside the tags trimmed', () => {
    const text = '<tool_call>\n<function=read_file>\n<parameter=path>\na.ts\n</parameter>\n</function>\n</tool_call>';
    expect(extractToolCalls(text, tools)).toEqual({
      calls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }],
      rest: '',
    });
  });

  it('recovers every parameter, without a <tool_call> wrapper', () => {
    const text = '<function=grep><parameter=pattern>TODO</parameter><parameter=path>src</parameter></function>';
    expect(extractToolCalls(text, tools)).toEqual({
      calls: [{ function: { name: 'grep', arguments: { pattern: 'TODO', path: 'src' } } }],
      rest: '',
    });
  });

  it('keeps the newlines inside a multi-line value, trimming one at each end', () => {
    const text = '<function=run_command><parameter=command>\nline1\nline2\n</parameter></function>';
    expect(extractToolCalls(text, tools).calls).toEqual([
      { function: { name: 'run_command', arguments: { command: 'line1\nline2' } } },
    ]);
  });

  it('keeps the prose before a recovered call in rest', () => {
    const text =
      'Let me read it.\n<tool_call>\n<function=read_file>\n<parameter=path>\na.ts\n</parameter>\n</function>\n</tool_call>';
    expect(extractToolCalls(text, tools)).toEqual({
      calls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }],
      rest: 'Let me read it.',
    });
  });

  it('leaves a block that names an unknown function in the text', () => {
    const text = '<function=launch_rockets><parameter=count>3</parameter></function>';
    expect(extractToolCalls(text, tools)).toEqual({ calls: [], rest: text });
  });

  it('recovers each function block, in order', () => {
    const text =
      '<function=read_file><parameter=path>a.ts</parameter></function>\n<function=read_file><parameter=path>b.ts</parameter></function>';
    expect(extractToolCalls(text, tools).calls).toEqual([
      { function: { name: 'read_file', arguments: { path: 'a.ts' } } },
      { function: { name: 'read_file', arguments: { path: 'b.ts' } } },
    ]);
  });

  it('gives an empty argument object to a block with no parameters', () => {
    expect(extractToolCalls('<function=read_file></function>', tools).calls).toEqual([
      { function: { name: 'read_file', arguments: {} } },
    ]);
  });
});

describe('parseArgs coercion of stringly-typed values', () => {
  const t = defineTool({
    name: 'demo',
    description: 'demo',
    schema: z.object({
      flag: z.boolean(),
      files: z.array(z.string()),
      opts: z.object({ limit: z.number() }),
    }),
    risk: 'safe',
    run: async () => 'ok',
  });
  const base = { files: [], opts: { limit: 1 } };

  it.each(['true', 'True', 'TRUE', 'yes', 'Yes', '1'])('reads "%s" as true', (v) => {
    expect(parseArgs(t, { ...base, flag: v })).toEqual({ ok: true, args: { ...base, flag: true } });
  });

  it.each(['false', 'False', 'no', '0'])('reads "%s" as false', (v) => {
    expect(parseArgs(t, { ...base, flag: v })).toEqual({ ok: true, args: { ...base, flag: false } });
  });

  it('rejects a boolean it cannot read instead of turning it off', () => {
    const r = parseArgs(t, { ...base, flag: 'maybe' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/flag:/);
  });

  it('parses an array or object sent as a JSON string', () => {
    const r = parseArgs(t, { flag: true, files: '["a.txt","b.txt"]', opts: '{"limit": 5}' });
    expect(r).toEqual({ ok: true, args: { flag: true, files: ['a.txt', 'b.txt'], opts: { limit: 5 } } });
  });

  it('rejects an array sent as plain text', () => {
    const r = parseArgs(t, { ...base, flag: true, files: 'a.txt' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/files:/);
  });
});

describe('a flat tool call written as text', () => {
  it('keeps a numeric id argument', () => {
    const r = extractToolCalls('<tool_call>{"name":"jobs","action":"kill","id":3}</tool_call>', new Set(['jobs']));
    expect(r.calls[0]?.function.arguments).toEqual({ action: 'kill', id: 3 });
  });
  it('ignores a wire-format id', () => {
    const r = extractToolCalls('{"id":"call_1","name":"jobs","action":"list"}', new Set(['jobs']));
    expect(r.calls[0]?.function.arguments).toEqual({ action: 'list' });
    const w = extractToolCalls(
      '{"id":"call_1","type":"function","function":{"name":"jobs","arguments":{"action":"list"}}}',
      new Set(['jobs']),
    );
    expect(w.calls[0]?.function.arguments).toEqual({ action: 'list' });
  });
});

describe('the text around a recovered call', () => {
  const known = new Set(['read_file']);
  const callText = '<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>';
  it('leaves two neighbouring code blocks apart', () => {
    const blocks = '```sh\nnpm test\n```\n\n```sh\nnpm run build\n```';
    expect(extractToolCalls(`${blocks}\n${callText}`, known).rest).toBe(blocks);
  });
  it('keeps untagged neighbouring blocks apart', () => {
    const blocks = '```\nls\n```\n\n```\npwd\n```';
    expect(extractToolCalls(`${blocks}\n${callText}`, known).rest).toBe(blocks);
  });
  it('still drops the fence that wrapped the call', () => {
    const r = extractToolCalls(`Reading it.\n\n\`\`\`json\n${callText}\n\`\`\``, known);
    expect(r.rest).toBe('Reading it.');
  });
});
