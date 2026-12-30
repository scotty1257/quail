import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chatStream, type StreamEvent } from '../src/llm/client';
import type { ToolParameters } from '../src/llm/toolnames';
import { extractToolCalls, ToolCallFilter } from '../src/llm/toolparse';
import { FakeOllama } from './fake-ollama';

/** The shapes small models write a tool call in when they write it as text (#353), and text that only looks like one. */

const text = { type: 'string' };
const tools = new Map<string, ToolParameters>([
  ['read_file', { properties: { path: text, offset: { type: 'number' } }, required: ['path'] }],
  ['write_file', { properties: { path: text, content: text }, required: ['path', 'content'] }],
  ['run_command', { properties: { command: text, timeout: { type: 'number' } }, required: ['command'] }],
  [
    'edit_file',
    { properties: { path: text, old_string: text, new_string: text }, required: ['path', 'old_string', 'new_string'] },
  ],
  ['now', { properties: {} }],
]);

/** The calls in a reply the model ended itself, as `[name, arguments]`, and the text left around them. */
function calls(reply: string, o: { ended?: boolean } = { ended: true }) {
  const { calls, rest } = extractToolCalls(reply, tools, o);
  return { calls: calls.map((c) => [c.function.name, c.function.arguments]), rest };
}

/** What a reply shows before it ends, a character at a time, and what it has shown once it has ended. */
function stream(reply: string) {
  const filter = new ToolCallFilter(tools);
  const live = [...reply].map((c) => filter.push(c)).join('');
  const recovered = extractToolCalls(reply, tools, { ended: true }).calls.length > 0;
  return { live, all: live + filter.finish(recovered, true) };
}

const readA = ['read_file', { path: 'a.txt' }];

/** One read_file of a.txt in each shape. */
const SHAPES: Record<string, string> = {
  'a missing last brace in <tool_call>':
    '<tool_call>\n{"name": "read_file", "arguments": {"path": "a.txt"}\n</tool_call>',
  'both last braces missing': '<tool_call>{"name": "read_file", "arguments": {"path": "a.txt"</tool_call>',
  'a missing brace in a list': '[TOOL_CALLS][{"name": "read_file", "arguments": {"path": "a.txt"}[/TOOL_CALLS]',
  'a missing brace at the end of the reply': '<tool_call>{"name": "read_file", "arguments": {"path": "a.txt"}',
  'the name under "function"': '{"function": "read_file", "arguments": {"path": "a.txt"}}',
  'the name under "function", with parameters': '{"function": "read_file", "parameters": {"path": "a.txt"}}',
  'the name under "function", arguments beside it': '{"function": "read_file", "path": "a.txt"}',
  'doubled outer braces': '{{"name": "read_file", "arguments": {"path": "a.txt"}}}',
  'all braces doubled': '{{ "name": "read_file", "arguments": {{ "path": "a.txt" }} }}',
  'tool_name and tool_input': '{"tool_name": "read_file", "tool_input": {"path": "a.txt"}}',
  'tool_input first': '{"tool_input": {"path": "a.txt"}, "tool_name": "read_file"}',
  params: '{"name": "read_file", "params": {"path": "a.txt"}}',
  XML: '<function=read_file>\n<parameter=path>\na.txt\n</parameter>\n</function>',
  'XML in <tool_call>':
    '<tool_call>\n<function=read_file>\n<parameter=path>a.txt</parameter>\n</function>\n</tool_call>',
  'XML in a code block': '```xml\n<function=read_file>\n<parameter=path>a.txt</parameter>\n</function>\n```',
  'XML without </function>': '<function=read_file>\n<parameter=path>\na.txt\n</parameter>\n</tool_call>',
  'XML that ends after its last parameter': '<function=read_file>\n<parameter=path>\na.txt\n</parameter>',
  'XML without </parameter>': '<function=read_file>\n<parameter=path>\na.txt\n</function>',
  'XML with neither end tag': '<tool_call>\n<function=read_file>\n<parameter=path>\na.txt\n</tool_call>',
  'XML around JSON': '<function=read_file>{"path": "a.txt"}</function>',
};

describe('a tool call written as text in a common shape (#353)', () => {
  it('runs with its arguments, and leaves nothing in the answer', () => {
    for (const [what, call] of Object.entries(SHAPES))
      expect(calls(`Reading it.\n${call}`), what).toEqual({ calls: [readA], rest: 'Reading it.' });
  });

  it('never shows while it streams', () => {
    for (const [what, call] of Object.entries(SHAPES))
      expect(stream(`Reading it.\n${call}`), what).toEqual({ live: 'Reading it.\n', all: 'Reading it.\n' });
  });

  it('is recovered without its last brackets after an open one in the text', () => {
    const list = '[TOOL_CALLS][{"name": "read_file", "arguments": {"path": "a.txt"}';
    expect(calls(`The code ends in {\n${list}`).calls).toEqual([readA]);
  });

  it('is recovered next to another one, whichever of them lacks its end', () => {
    const needsTheEnd = ['a missing brace at the end of the reply', 'XML that ends after its last parameter'];
    for (const a of Object.values(SHAPES))
      for (const b of Object.values(SHAPES)) {
        if (needsTheEnd.some((what) => a === SHAPES[what])) continue;
        expect(calls(`${a}\n${b}`), `${a}\n${b}`).toEqual({ calls: [readA, readA], rest: '' });
      }
  });
});

describe('a call the reply did not finish is never completed (#353)', () => {
  it('leaves one whose last string, or last value, is still open', () => {
    for (const reply of [
      '<tool_call>{"name": "write_file", "arguments": {"path": "a.txt", "content": "half a',
      '<tool_call>{"name": "write_file", "arguments": {"path": "a.txt", "content": "half a</tool_call>',
      '<tool_call>{"name": "write_file", "arguments": {"path": "a.txt", "content":</tool_call>',
      '<function=write_file>\n<parameter=path>\na.txt\n</parameter>\n<parameter=content>\nhalf a',
      '<function=write_file>\n<parameter=path>\na.t',
    ])
      expect(calls(reply), reply).toEqual({ calls: [], rest: reply });
  });

  it('leaves one a length limit cut, though the values it has are whole', () => {
    for (const reply of [
      '<tool_call>{"name": "write_file", "arguments": {"path": "a.txt"',
      '<function=write_file>\n<parameter=path>\na.txt\n</parameter>',
    ])
      expect(calls(reply, {}), reply).toEqual({ calls: [], rest: reply });
  });

  it('adds a missing bracket only behind a marker', () => {
    for (const reply of [
      '{"name": "read_file", "arguments": {"path": "a.txt"}',
      '{"name": "read_file", "path": "a.txt"',
    ])
      expect(calls(reply), reply).toEqual({ calls: [], rest: reply });
  });
});

describe('the text of an XML parameter is kept whole (#353)', () => {
  const write = (content: string) =>
    `<function=write_file>\n<parameter=path>\ndoc.md\n</parameter>\n<parameter=content>\n${content}\n</parameter>\n</function>`;

  it('when it holds tags like the ones around it', () => {
    for (const content of [
      'An end tag, </function>, in a sentence.',
      'It ends with\n</tool_call>\nas always.',
      'Example:\n<function=read_file>\n<parameter=path>\na.txt\n</parameter>\n</function>\nThat reads a file.',
      'JSON too: {"name": "read_file", "arguments": {"path": "a.txt"}}',
      'x\n\n  y\n',
    ])
      expect(calls(write(content)), content).toEqual({
        calls: [['write_file', { path: 'doc.md', content }]],
        rest: '',
      });
  });

  it('when the parameter before it has no end tag', () => {
    const reply =
      '<function=write_file>\n<parameter=path>\ndoc.md\n<parameter=content>\nAn </function> tag.\n</parameter>\n</function>';
    expect(calls(reply).calls).toEqual([['write_file', { path: 'doc.md', content: 'An </function> tag.' }]]);
  });

  it('or the call is not run, when a tag in it could be its end or its text', () => {
    const reply =
      '<function=write_file>\n<parameter=content>\nSee\n<parameter=mode>\nfor more.\n</function>\n</tool_call>';
    expect(calls(reply)).toEqual({ calls: [], rest: reply });
  });
});

describe('a block in the XML shape that reads two ways is not run (#353)', () => {
  const run = (body: string, key = 'command') => `<function=run_command>\n<parameter=${key}>\n${body}\n</function>`;
  const edit = (body: string) =>
    `<function=edit_file>\n<parameter=path>\na.txt\n</parameter>\n<parameter=old_string>\n${body}\n</function>`;

  it.each([
    ['a line like another parameter', run("echo 'Tags:\n<parameter=timeout>\n5\n</parameter>")],
    ['the same under a synonym of the name', run("echo 'Tags:\n<parameter=timeout>\n5\n</parameter>", 'cmd')],
    ['the same with no </parameter>', run("echo 'Tags:\n<parameter=timeout>\n5")],
    ['another parameter in the middle of a line', run('echo a<parameter=timeout>5</parameter>')],
    [
      'a line like the next parameter of an edit',
      edit('one\n<parameter=new_string>\n</parameter>\n<parameter=new_string>\ntwo\n</parameter>'),
    ],
    ['</function> in a string, and no </parameter>', run('echo "</function>"; true')],
    ['</tool_call> in a string, and no </parameter>', run('echo "\n</tool_call>\n"; true')],
    ['</function> in the middle of a line, and nothing after it', run('echo "</function>"; true').slice(0, -12)],
    ['both end tags in a string', run('echo "</parameter></function>"; true\n</parameter>')],
    ['a parameter given twice', run('echo "\n</parameter>\n<parameter=command>\n"; true\n</parameter>')],
    ['a tag that only looks like the next call', run('echo "</function><function=x>"; true')],
    ['</parameter> and </tool_call> in a string', run('echo "</parameter></tool_call>"; true\n</parameter>')],
    ['both the end of a value and another call in a string', run('cat x</parameter><function=read_file>{"path": "a"}')],
    ['the same on two lines', run('cat x\n</parameter>\n<function=read_file>{"path": "a"}\n</parameter>')],
    [
      'the same with a whole call',
      run('cat x\n</parameter>\n<function=read_file>\n<parameter=path>\na\n</parameter>\n</function>\n</parameter>'),
    ],
    ['</tool_call> and another call in a string, and no </parameter>', run('cat x</tool_call><function=now>')],
    ['another call in a value without its end', run('echo a\n<function=run_command>{"command": "echo b"}')],
    [
      'another whole call in a value without its end',
      run('echo a\n<function=run_command>\n<parameter=command>\necho b\n</parameter>'),
    ],
  ])('with %s', (_what, reply) => {
    expect(calls(reply)).toEqual({ calls: [], rest: reply });
    expect(stream(reply).all).toBe(reply);
  });

  it('but one that reads one way is, with or without its end tags', () => {
    const asked = (command: string) => [['run_command', { command }]];
    expect(calls(run('echo a\n</parameter>')).calls).toEqual(asked('echo a'));
    expect(calls(run('echo a')).calls).toEqual(asked('echo a'));
    expect(calls(run('echo "</function>"; true\n</parameter>')).calls).toEqual(asked('echo "</function>"; true'));
    // Read whole, the timeout would leave the call without its command.
    const reply =
      '<function=run_command>\n<parameter=timeout>\n5\n<parameter=command>\necho a\n</parameter>\n</function>';
    expect(calls(reply).calls).toEqual([['run_command', { timeout: '5', command: 'echo a' }]]);
    // One that lacks its </function> ends where the next call starts, on a line of its own.
    const two = `<function=run_command>\n<parameter=command>\necho a\n</parameter>\n${run('echo b\n</parameter>')}`;
    expect(calls(two).calls).toEqual([...asked('echo a'), ...asked('echo b')]);
  });

  it('and neither is one before it kept from running', () => {
    const reply = run('echo "</function>"; true');
    expect(calls(`${SHAPES.XML}\n${reply}`)).toEqual({ calls: [readA], rest: reply });
  });
});

describe('text that only looks like a call stays (#353)', () => {
  it('in an answer about the markup, in code, and in a template', () => {
    for (const reply of [
      'Qwen writes <function=read_file> and then its parameters.',
      'The last tag is <function=read_file>',
      'Qwen writes `<function=read_file>` first.',
      'It sends:\n```xml\n<function=read_file>\n<parameter=path>a.txt</parameter>\n</function>\n```\nand quail runs it.',
      '<function=launch>\n<parameter=path>a.txt</parameter>\n</function>',
      'Use {{ name }} in the template, or {{"name": "value"}} for an object.',
      '```js\nstyle={{"name": "read_file"}}\n```',
      '{"function": "read_file", "calls": 3}',
      '{"function": "calculate_total", "arguments": {"path": "a.txt"}}',
      '{"name": "read_file", "params": ["path", "offset"]}',
    ]) {
      expect(calls(reply), reply).toEqual({ calls: [], rest: reply });
      expect(stream(reply).all, reply).toBe(reply);
    }
  });

  it('streams on once it is clear', () => {
    for (const reply of [
      'Qwen writes <function=read_file> and then its parameters, one by one.',
      'It sends:\n```xml\n<function=read_file>\n<parameter=path>a.txt</parameter>\n</function>\n```\nand quail runs it.',
      '<function=launch>\n<parameter=path>a.txt</parameter>\n</function> is not one of my tools.',
    ])
      expect(stream(reply).live, reply).toBe(reply);
  });

  it('streams on after an answer that only starts a call, one line later (#490)', () => {
    for (const mention of [
      'Qwen writes <function=read_file><parameter=path> and then the value.\n',
      'Qwen writes <function=read_file><parameter=path>, then the value.\r\n',
      'The line is:\n<function=read_file>\n<parameter=path> with the value.\n\n',
      '- <function=write_file><parameter=path> opens it\n- ',
      'Qwen writes `<function=read_file><parameter=path>` first, ',
    ]) {
      const reply = `${mention}The rest <b>shows</b> as it comes: {"a": 1}.\nAll of it.`;
      expect(stream(reply).live, reply).toBe(reply);
      expect(calls(reply), reply).toEqual({ calls: [], rest: reply });
    }
  });

  it('shows no markup of a call whose value starts with a blank, or has lines', () => {
    for (const [value, path] of [
      [' a.txt', ' a.txt'],
      [' a.txt\n', ' a.txt'],
      ['\na.txt\n', 'a.txt'],
      ['a\nb', 'a\nb'],
      ['.\n', '.'],
    ])
      for (const lead of ['', 'I read it: ', '<tool_call>\n']) {
        const reply = `${lead}<function=read_file><parameter=path>${value}</parameter>\n</function>`;
        expect(stream(reply).live, reply).toBe(lead.startsWith('<') ? '' : lead);
        expect(calls(reply).calls, reply).toEqual([['read_file', { path }]]);
      }
    const marked = '<tool_call><function=read_file><parameter=path> a\nb</parameter></function></tool_call>';
    expect(stream(marked).live).toBe('');
  });

  it("in a long run of open braces, which can't overflow the stack", () => {
    const braces = '{ '.repeat(10_000);
    expect(calls(braces)).toEqual({ calls: [], rest: braces });
    expect(stream(braces).all).toBe(braces);
  });

  it('when a JSON string holds the markup', () => {
    const content = 'Like <function=read_file><parameter=path>a.txt</parameter></function>.';
    const call = `<tool_call>${JSON.stringify({ name: 'write_file', arguments: { path: 'x.md', content } })}</tool_call>`;
    expect(calls(call)).toEqual({ calls: [['write_file', { path: 'x.md', content }]], rest: '' });
    const data = JSON.stringify({ example: content });
    expect(calls(data)).toEqual({ calls: [], rest: data });
  });
});

describe('such a call through chatStream (#353)', () => {
  const ollama = new FakeOllama();
  beforeAll(() => ollama.start());
  afterAll(() => ollama.close());
  afterEach(() => ollama.reset());

  const parameters = { type: 'object', ...tools.get('write_file') };
  const declared = [{ type: 'function', function: { name: 'write_file', description: 'write', parameters } }];
  const unfinished = '<function=write_file>\n<parameter=path>\na.txt\n</parameter>';

  async function reply(content: string, doneReason?: string) {
    ollama.script = [{ content, ...(doneReason ? { doneReason } : {}) }];
    const events: StreamEvent[] = [];
    const messages = [{ role: 'user', content: 'x' }];
    const o = { model: 'small', messages, carries: undefined, holdsMoney: false, tools: declared };
    for await (const ev of chatStream(ollama.host, o)) events.push(ev);
    const shown = events.flatMap((e) => (e.type === 'text' ? [e.text] : [])).join('');
    const { message } = events.at(-1) as Extract<StreamEvent, { type: 'done' }>;
    return { shown, calls: message.tool_calls?.map((c) => c.function.arguments) };
  }

  it('runs when the model ended the reply, not when the length limit did', async () => {
    expect(await reply(unfinished)).toEqual({ shown: '', calls: [{ path: 'a.txt' }] });
    expect(await reply(unfinished, 'length')).toEqual({ shown: '', calls: undefined });
  });
});
