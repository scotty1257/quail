import { describe, expect, it } from 'vitest';
import type { ToolParameters } from '../src/llm/toolnames';
import { extractToolCalls, ToolCallFilter, withoutCalls } from '../src/llm/toolparse';

/** A reply that was cut short while the model wrote a tool call as text: the call goes, what the answer says stays (#533). */

const known = new Map<string, ToolParameters>([
  ['read_file', { properties: { path: { type: 'string' } }, required: ['path'] }],
  [
    'write_file',
    {
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
  ],
]);
// What these take comes from words that data can name as well: a workout plan, a route.
known.set('plan', { properties: { steps: { type: 'array' } }, required: ['steps'] });
const without = (text: string) => withoutCalls(text, known);

const READ = '{"name": "read_file", "arguments": {"path": "a.txt"}}';
const WRITE = '{"name": "write_file", "arguments": {"path": "a.txt", "content": "one \\"two\\", {three';
const XML = '<function=write_file>\n<parameter=path>\na.txt\n</parameter>\n<parameter=content>\none two';

describe('a cut reply', () => {
  it.each([
    ['a whole call', `<tool_call>\n${READ}\n</tool_call>`],
    ['a whole call without its end tag', `<tool_call>\n${READ}`],
    ['a whole call and half of the next', `<tool_call>${READ}</tool_call>\n<tool_call>${WRITE}`],
    ['half a call', `<tool_call>\n${WRITE}`],
    [
      'half a call with quotes it forgot to escape',
      '<tool_call>{"name": "write_file", "arguments": {"content": "<a href="b',
    ],
    ['half a call without a marker', WRITE],
    ['a call cut in a key', '{"name": "write_file", "arguments": {"path": "a.txt", "con'],
    ['a call cut after a key', '{"name": "write_file", "arguments": {"path": "a.txt", "content":'],
    ['a call cut in an escape', '{"name": "write_file", "arguments": {"path": "a.txt", "content": "one\\'],
    ['a call cut before its arguments', '<tool_call>{"name": "write_file", "arguments": {'],
    ['a call cut in its name', '<tool_call>{"name": "write_f'],
    ['a call cut before its name', '<tool_call>\n{"na'],
    ['the tag that opens one', '<tool_call>'],
    ["another model's tag", '<|tool_call|>{"name": "read_file", "arguments": {"path": "a'],
    ['a list of calls', `[TOOL_CALLS] [${READ}, {"name": "read_file", "arg`],
    ['a labelled block', `\`\`\`tool_call\n${WRITE}`],
    ['the XML shape', XML],
    ['the XML shape in a tag', `<tool_call>\n${XML}`],
    ['the XML shape cut after a tag', '<function=write_file>\n<parameter=path>'],
    ['the XML shape cut in its name', '<tool_call>\n<function=write_f'],
  ])('keeps the words before %s, and no more', (_what, call) => {
    expect(without(`I will do it now.\n\n${call}`)).toBe('I will do it now.');
    expect(without(call)).toBe('');
  });

  it.each([
    ['in backticks', `A model writes \`<tool_call>${READ}</tool_call>\` and then`],
    ['in backticks that are still open', `A model writes \`<tool_call>${WRITE}`],
    ['in a code block', `Like this:\n\n\`\`\`\n<tool_call>${READ}</tool_call>\n\`\`\`\n\nThen`],
    ['in a code block that is still open', `Like this:\n\n\`\`\`\n<tool_call>${READ}\n`],
    ['by half in a code block that is still open', `Like this:\n\n\`\`\`json\n${WRITE}`],
    ['in the XML shape, in a code block', `Like this:\n\n\`\`\`xml\n${XML}`],
    ['by its tag, in a sentence', 'The tag <tool_call> opens a call, and then'],
    ['by its tag, at the end', 'A call opens with <tool_call>'],
    ['by the XML tags, in a sentence', 'It writes <function=read_file><parameter=path> and then the val'],
  ])('keeps a call it only shows %s', (_where, text) => {
    expect(without(text)).toBe(text);
  });

  it.each([
    ['other JSON', '{"name": "my-app", "version": "1.0", "scripts": {"te'],
    ['a tool nobody has', '<tool_call>{"name": "launch_rocket", "arguments": {"to": "mo'],
    ["a tool's definition", '{"name": "read_file", "description": "Reads a fi'],
    ["a definition's schema", '{"name": "read_file", "parameters": {"path": {"ty'],
    ['a definition that has only begun', '{"name": "read_file", "parameters": {'],
    ['a name that a tool has too', '{"name": "read_file"'],
    ['a list', 'The steps are [1, 2, {"a'],
    ['nothing like it', 'The three steps are: first, open the'],
  ])('keeps what may be something else: %s', (_what, text) => {
    expect(without(text)).toBe(text);
    expect(without(`Here:\n\n${text}`)).toBe(`Here:\n\n${text}`);
  });

  it.each([
    ['a call it only thought of', '<function=read_file><parameter=path>a.txt</parameter></function>\n</think>\n'],
    ['half a call it only thought of', '<tool_call>{"name": "read_file", "arguments": {"path": "a\n</think>\n'],
    ['a call with a quote missing', '<tool_call>{"name": "read_file", "arguments": {"path": "a.txt}}</tool_call>\n'],
    ['a call that reads two ways', '<function=read_file><parameter=path>a</parameter> b</parameter></function>\n'],
  ])('keeps what the answer says after %s', (_what, call) => {
    const text = `${call}It says hello, and it goes on to`;
    expect(withoutCalls(text, known, { mayReason: true })).toBe(text);
  });

  const SAID = '\n\nThe file says hello, and\nthen it goes on to';
  it.each([
    ['a last bracket', '<tool_call>{"name": "read_file", "arguments": {"path": "a.txt"}'],
    ['a last bracket, in Japanese', '<tool_call>{"name": "read_file", "arguments": {"path": "a.txt"}', '\n\n内容は'],
    ['a quote', '<tool_call>{"name": "read_file", "arguments": {"path": "a.txt}}'],
    ['a quote, without a marker', '{"name": "read_file", "arguments": {"path": "a.txt}}'],
    ['the end of a parameter', '<function=read_file>\n<parameter=path>\na.txt'],
    ['the end of the block', '<function=write_file>\n<parameter=content>\none two\n</parameter>'],
  ])('keeps the answer after a call whose model forgot %s', (_what, call, said = SAID) => {
    expect(without(call + said)).toBe(call + said);
    expect(without(call)).toBe('');
  });

  it('keeps data that has a name and keys as a call of a tool has them', () => {
    for (const text of ['{"name": "Plan", "steps": ["Warm up", "Run thr', '{"name": "plan", "steps": ["Warm up"], "da'])
      expect(without(text)).toBe(text);
    expect(without('{"name": "write_file", "path": "a.txt", "content": "one tw')).toBe('');
    expect(without('{"name": "plan", "arguments": {"steps": ["Warm up", "Run thr')).toBe('');
  });

  it('keeps a tag the answer speaks of when it takes a call out', () => {
    const said = 'The tag `<tool_call>` opens a call, and <tool_call> is what I write now.';
    expect(without(`${said}\n\n<tool_call>${WRITE}`)).toBe(said);
  });

  it('shows on screen what is stored, wherever it is cut', () => {
    const call = '{"name": "write_file", "arguments": {"path": "a.txt", "content": "a \\"b\\"\\n{x: [1]}"}}';
    const xml =
      '<function=write_file>\n<parameter=path>\na\n</parameter>\n<parameter=content> b\n</parameter>\n</function>';
    const words = (text: string) => text.trim().split(/\s+/);
    const said = 'Some words with `code` and {a: 1}.\n\n';
    const replies = [
      `<tool_call>\n${call}\n</tool_call>\n<tool_call>${call}</tool_call> and more words`,
      `${call}\n\nThen more words, and\n\n${call}`,
      `<|tool_call_start|>[${call}]<|tool_call_end|>`,
      `[TOOL_CALLS] [${call}, ${call}]`,
      `\`\`\`tool_call\n${call}\n\`\`\`\nMore words.`,
      `\`\`\`json\n${call}\n\`\`\`\nMore words.`,
      `Words\n<tool_call>${call}</tool_call>right after it.`,
      `${xml}\n<tool_call>\n${xml}\n</tool_call>`,
      `\`<tool_call>${call}</tool_call>\` is a call, and so is <function=read_file><parameter=path> with a value.`,
      '{"name": "my-app", "version": "1.0"} and [{"name": "read_file", "description": "Reads"}] are none.',
    ];
    for (const reply of replies)
      for (let end = 1; end <= reply.length; end++) {
        const cut = said + reply.slice(0, end);
        const filter = new ToolCallFilter(known);
        const shown = [...cut].map((c) => filter.push(c)).join('') + filter.finish(false, false, true);
        expect(words(shown), JSON.stringify(cut)).toEqual(words(withoutCalls(cut, known, { mayReason: true })));
        expect(shown.startsWith(said.trimEnd()), JSON.stringify(cut)).toBe(true);
      }
  });

  it('still gives the whole calls to run, without half of the next in what is left', () => {
    const text = `I will.\n\n<tool_call>${READ}</tool_call>\n<tool_call>${WRITE}`;
    expect(extractToolCalls(text, known, { ended: false })).toEqual({
      calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }],
      rest: 'I will.',
    });
  });
});
