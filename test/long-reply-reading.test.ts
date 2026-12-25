import { describe, expect, it } from 'vitest';
import { ThinkSplitter } from '../src/llm/openai';
import type { ToolParameters } from '../src/llm/toolnames';
import { extractEditBlocks, extractToolCalls, ToolCallFilter, withoutCalls } from '../src/llm/toolparse';

/**
 * A small model that gets stuck repeats itself up to the length limit. Reading such a reply must take time in line with
 * its length: at the square of it, 1 MB held quail up for minutes (#490).
 */

const text = { type: 'string' };
const tools = new Map<string, ToolParameters>([
  ['read_file', { properties: { path: text }, required: ['path'] }],
  ['write_file', { properties: { path: text, content: text }, required: ['path', 'content'] }],
  ['now', { properties: {} }],
]);

const fence = '```';
const REPEATED = [
  '`',
  '~',
  '<tool_call>{',
  '<tool_call> ',
  '<tool_call>{"name":"now"',
  '<tool_call>{"name":"now"}</tool_call>\n',
  '<TOOL_CALL>{',
  '<function_call>{',
  '[TOOL_CALLS][{"name":"now"}',
  '{"name":"now"}',
  '{"name":"now"} x ',
  '{"name":"now"}{"name":"',
  '{"name":"Bash","arguments":{"command":"ls"}}\n',
  '{"name":{"name":',
  '{"name":"\\"',
  '[{',
  `${fence}json\n{"name":"now"}\n${fence}\n`,
  `${fence}json\n`,
  `${fence}a\n`,
  '`{"name":"now"}` ',
  '<function=',
  '<function=read_file>{"path":"',
  '<function=read_file>\n<parameter=path>a</parameter>\n</function>\n',
  '<function=read_file>\n<parameter=path>\na\n</function>\n',
  '<function=read_file><parameter=path> and\n',
  '<function=read_file><parameter=path> and ',
  '<parameter=path>',
  '\n</function>',
  '</parameter>',
  '</',
  '\n',
  'const a = [1, 2].map((x) => ({ x }));\n',
  '</think>',
  'a </think> b ',
  'It is </think>',
  '`</think>',
  '`</think>` ',
  '"</think>"\n',
  `${fence}\na</think>\n${fence}\n`,
  '<|channel>thought a<channel|>',
];
/** What a repeated text stands behind: nothing, or the start of something that isn't finished. */
const BEFORE = {
  nothing: '',
  'a call by another name': '{"name":"Bash","arguments":{"command":"ls"}}',
  'an open parameter': '<function=write_file><parameter=path>a</parameter><parameter=content>',
  'an open string': '<tool_call>{"name":"write_file","arguments":{"path":"a","content":"',
  'an open path': '<function=read_file><parameter=path>a',
  'an open path in JSON': '<tool_call>{"name":"read_file","arguments":{"path":"a',
  'an open code block': `${fence}xml\n`,
  'a call': '{"name":"now"}\n',
};

/** Every way a reply is read, whole or as it streams in. */
const READERS: Record<string, (reply: string) => unknown> = {
  extractToolCalls: (reply) => extractToolCalls(reply, tools, { ended: true, mayReason: true }),
  'extractToolCalls, cut short': (reply) => extractToolCalls(reply, tools, { mayReason: true }),
  withoutCalls: (reply) => withoutCalls(reply, tools, { mayReason: true }),
  extractEditBlocks: (reply) => extractEditBlocks(reply),
  ToolCallFilter: (reply) => new ToolCallFilter(tools).push(reply),
  'ToolCallFilter in pieces': (reply) => {
    const filter = new ToolCallFilter(tools);
    for (const piece of pieces(reply)) filter.push(piece);
  },
  ThinkSplitter: (reply) => new ThinkSplitter().push(reply, true),
  'ThinkSplitter in pieces': (reply) => {
    const split = new ThinkSplitter();
    for (const piece of pieces(reply)) split.push(piece);
  },
};

function* pieces(reply: string): Generator<string> {
  for (let at = 0; at < reply.length; at += 100) yield reply.slice(at, at + 100);
}

/** The milliseconds a reply of some length may take. */
const LIMITS = [
  // Room for a slow machine; a reader whose time grows with the square takes minutes for the longer one.
  [20_000, 1000],
  [200_000, 1500],
];

/**
 * The processor time `run` takes in milliseconds, the least of three runs when the first is over `limit`: other programs
 * on a busy machine slow one run down, but not each of three by as much as a reader that is too slow.
 */
function busyFor(run: () => void, limit: number): number {
  let least = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3 && least >= limit; i++) {
    const before = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(before);
    least = Math.min(least, (user + system) / 1000);
  }
  return least;
}

describe('a reply that repeats itself is read in time that grows with its length (#490)', () => {
  it.each(Object.entries(BEFORE))('behind %s', { timeout: 300_000 }, (_what, before) => {
    // From small to large, so that a reader that is too slow fails in seconds and not in hours.
    for (const unit of REPEATED)
      for (const [reader, read] of Object.entries(READERS))
        for (const [size, limit] of LIMITS) {
          const reply = before + unit.repeat(size / unit.length);
          const what = `${reader}, ${size} characters of ${JSON.stringify(unit)}`;
          expect(
            busyFor(() => read(reply), limit),
            what,
          ).toBeLessThan(limit);
        }
  });

  it('for an ordinary answer that comes a few characters at a time', { timeout: 60_000 }, () => {
    const answer = 'A sentence with `code`, a [link](https://example.com) and {a: 1}.\n\n'.repeat(7000);
    const stream = () => {
      const filter = new ToolCallFilter(tools);
      for (let at = 0; at < answer.length; at += 17) filter.push(answer.slice(at, at + 17));
    };
    expect(busyFor(stream, 500)).toBeLessThan(500);
  });

  it('for edit blocks that lack their end', { timeout: 60_000 }, () => {
    for (const unit of [
      '<<<<<<< SEARCH\n',
      '<<<<<<< SEARCH\nx\n=======\n',
      'a.ts\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE\n',
    ])
      for (const [size, limit] of [[3000, 100], ...LIMITS]) {
        const reply = unit.repeat(size / unit.length);
        expect(
          busyFor(() => extractEditBlocks(reply), limit),
          `${size} characters of ${unit}`,
        ).toBeLessThan(limit);
      }
  });
});
