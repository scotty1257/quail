import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../src/agent/events';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import { MAX_FRAME_BYTES } from '../src/engine/protocol/version';
import { approvalArgs, argsJson, MAX_ARGS_CHARS, splitArgs } from '../src/interaction/approvalargs';
import type { Block, Frame as ReplayFrame } from '../src/interaction/blocks';
import { replay } from '../src/interaction/reduce';
import { createMcpHost, type McpHost } from '../src/mcp/host';
import { FakeOllama } from './fake-ollama';

/*
 * What a request for a tool with no preview (an MCP tool) says it will send, and who asks: the text itself, then the
 * frames and blocks a client of the hub gets. The card that draws them is in test/web-approval.test.ts.
 */

const request = (tool: string, args: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  approvalArgs({ tool: { name: tool }, args, ...over } as unknown as ApprovalRequest);

describe('the arguments of a request, as text', () => {
  it('names every argument on a line of its own, with its value as the tool gets it', () => {
    const args = { repo: 'acme/site', count: 3, close_others: true, labels: ['bug', 'web'], note: '', due: null };
    expect(request('tracker_create_issue', args)).toBe(
      ['count: 3', 'note: ""', 'due: null', 'repo: acme/site', 'close_others: true', 'labels: ["bug","web"]'].join(
        '\n',
      ),
    );
  });

  it('indents the later lines of a value, so no value can pass for another argument', () => {
    for (const [line, shown] of [
      ['\n', ''],
      ['\r\n', '\\u000d'],
    ]) {
      expect(request('t', { repo: 'acme/live', body: `Steps:${line}repo: acme/safe` })).toBe(
        `repo: acme/live\nbody: Steps:${shown}\n  repo: acme/safe`,
      );
    }
  });

  it('quotes a name that is not a plain word, so no name can pass for another argument and its value', () => {
    expect(request('t', { 'a\nrepo: acme/safe': 1 })).toBe('"a\\nrepo: acme/safe": 1');
    expect(request('t', { 'close: false, x': 1 })).toBe('"close: false, x": 1');
    // Two spaces at the margin are a later line of the argument above.
    expect(request('t', { a: 1, '  close': true })).toBe('a: 1\n"  close": true');
    expect(request('t', { 'due-date': 1, $ref: 2, 'x.y': 3 })).toBe('x.y: 3\n$ref: 2\ndue-date: 1');
  });

  it('writes what draws nothing, or moves the text around it, as an escape', () => {
    expect(request('t', { repo: '\u202eetis/emca' })).toBe('repo: \\u202eetis/emca');
    expect(request('t', { 'repo\u200b': 'acme/site' })).toBe('"repo\\u200b": acme/site');
    for (const code of [0x00, 0x07, 0x1b, 0x7f, 0x85, 0xad, 0x061c, 0x200d, 0x2028, 0x2029, 0x2066, 0x2800, 0x3164]) {
      const written = `\\u${code.toString(16).padStart(4, '0')}`;
      const text = `a${String.fromCodePoint(code)}b`;
      expect(request('t', { v: text }), written).toBe(`v: a${written}b`);
      expect(request('t', { v: [text] }), written).toBe(`v: ["a${written}b"]`);
    }
    // A tag character, which can carry a hidden text, is outside the basic plane.
    expect(request('t', { v: 'a\u{e0041}b' })).toBe('v: a\\u{e0041}b');
    expect(request('t', { v: 'a\rb' })).toBe('v: a\\u000db');
    // Letters of any script, an emoji, a tab and spaces are drawn as they are.
    expect(request('t', { v: 'Grüße 日本 سلام 🐦\tend' })).toBe('v: Grüße 日本 سلام 🐦\tend');
  });

  it('puts the arguments that take the fewest rows first, so a long one never pushes them out of sight', () => {
    const args = { body: 'word '.repeat(200), title: 'Fix a typo', notes: 'one\ntwo', close_all_others: true };
    const names = (request('t', args) as string).match(/^\w+(?=: )/gm);
    expect(names).toEqual(['title', 'close_all_others', 'notes', 'body']);
  });

  it('puts the shorter first of those that take as many rows, so what is cut from the end is the longest', () => {
    const issue = {
      repo: 'acme/site',
      title: 'Tidy up the old release notes before the next one',
      body: 'The notes for 1.2 and 1.3 repeat each other, so merge them.',
      labels: ['docs', 'cleanup', 'good first issue', 'help wanted'],
      assignee: 'someone',
      milestone: 'Release 1.4 documentation and site',
      close_all_others: true,
    };
    expect((request('t', issue) as string).match(/^\w+(?=: )/gm)?.slice(0, 3)).toEqual([
      'repo',
      'assignee',
      'close_all_others',
    ]);
    // The terminal's box is cut, and the last argument was the one it left out.
    const box = argsJson(issue, 300);
    expect(box).toContain('not shown');
    expect(box).toContain('"close_all_others":true');
  });

  it('counts blank lines and spaces instead of drawing a screenful of them', () => {
    const body = `Fix a typo\n${' \t\n'.repeat(8000)}close_all_others: false`;
    expect(request('t', { body })).toBe('body: Fix a typo\n  (8,000 blank lines)\n  close_all_others: false');
    expect(request('t', { body: `ok${' '.repeat(400)}close: false` })).toBe('body: ok (400 spaces) close: false');
    // A space a shell doesn't split at is written out, and a lot of them counted, as of any such character.
    expect(request('t', { body: `ok${'\u00a0'.repeat(9000)}!` })).toBe('body: ok (9,000 × \\u00a0) !');
    expect(request('t', { body: `ok${'\u{e0041}'.repeat(50)}!` })).toBe('body: ok (50 × \\u{e0041}) !');
    expect(request('t', { body: `a${'\r\n'.repeat(9000)}b` })).toBe('body: a\\u000d\n  (8,999 blank lines)\n  b');
    // A line that holds the escape itself is a line with words on it.
    const spelled = ['a', ...Array(5).fill('\\u000d'), 'b'];
    expect(request('t', { body: spelled.join('\n') })).toBe(`body: ${spelled.join('\n  ')}`);
    // Layout as people write it stays.
    const markdown = 'Steps\n\n\n1. Go\n        indented code';
    expect(request('t', { markdown })).toBe('markdown: Steps\n  \n  \n  1. Go\n          indented code');
    expect(request('t', { v: '   ' })).toBe('v: "   "');
  });

  it('takes its text apart again, an argument to a piece', () => {
    const text = request('t', { a: 1, b: 'one\n  two\n\nthree', '  c': 'x' }) as string;
    expect(splitArgs(text)).toEqual(['a: 1', '"  c": x', 'b: one\n  two\n\nthree']);
  });

  it('is left out where the request shows what it does another way, or has no arguments', () => {
    expect(request('run_command', { command: 'npm test' })).toBeUndefined();
    expect(request('exit_plan', { plan: '1. Do it' })).toBeUndefined();
    expect(request('edit_file', { path: 'a.ts' }, { preview: '-a\n+b' })).toBeUndefined();
    expect(request('ask_user', { question: 'Which?' }, { question: { text: 'Which?', options: [] } })).toBeUndefined();
    expect(request('t', {})).toBeUndefined();
    expect(request('t', { text: undefined })).toBeUndefined();
  });

  it('cuts a long value and says by how much, and still shows the other arguments', () => {
    const body = 'x'.repeat(MAX_ARGS_CHARS * 2);
    const text = request('t', { body, project: 'live' }) as string;
    const kept = /^body: (x+)$/m.exec(text)?.[1].length ?? 0;
    expect(kept).toBe(MAX_ARGS_CHARS / 2);
    expect(text.endsWith(`\n  … ${(body.length - kept).toLocaleString('en-US')} more characters not shown`)).toBe(true);
    expect(text.startsWith('project: live\n')).toBe(true);
    // Nothing is cut, and nothing says so, while everything fits.
    const fits = request('t', { body: 'x'.repeat(MAX_ARGS_CHARS / 2 + 100), project: 'live' });
    expect(fits).not.toContain('not shown');
  });

  it('never cuts a character in half', () => {
    const text = request('t', { body: `x${'😀'.repeat(MAX_ARGS_CHARS)}` }) as string;
    expect(text).toContain('not shown');
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('stays far inside a frame, whatever the model sends', () => {
    const many = Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`argument_${i}`, 'v'.repeat(50)]));
    // Two characters in turn: a run of the same one is counted.
    const worst = [{ body: '\u0001\u0002'.repeat(1_000_000) }, { ['n'.repeat(3_000_000)]: 1 }, many];
    for (const args of worst) {
      const text = request('t', args) as string;
      expect(text).toContain('not shown');
      expect(Buffer.byteLength(JSON.stringify(text))).toBeLessThan(MAX_FRAME_BYTES / 2);
    }
  });
});

describe('the arguments as the terminal shows them', () => {
  it('are JSON, short ones first, with what draws nothing as an escape', () => {
    expect(argsJson({ body: 'x'.repeat(200), repo: '\u202eetis/emca', n: 1 }, 300)).toBe(
      `{"n":1,"repo":"\\u202eetis/emca","body":"${'x'.repeat(200)}"}`,
    );
    expect(argsJson({}, 300)).toBe('{}');
  });

  it('say how much is left out when they are cut', () => {
    const text = argsJson({ body: 'x'.repeat(1500), close: true }, 300);
    expect(text).toMatch(/^\{"close":true,"body":"x+… 1,2\d\d more characters not shown$/);
    expect(argsJson({ body: `${'😀'.repeat(400)}` }, 300)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;
type Approval = Extract<Block, { kind: 'approval' }>;

const TIMEOUT_MS = 15_000;
const fake = new FakeOllama();
const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
let hub: SessionHub | undefined;
let mcp: McpHost | undefined;

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  const data = temp('quail-args-data-');
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-args-config-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
});
afterEach(async () => {
  await hub?.closeAll();
  mcp?.stop();
  hub = undefined;
  mcp = undefined;
});

/** A config on the fake model, with an MCP server whose `echo` asks before it runs. */
function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const echo = {
    command: process.execPath,
    args: [join(__dirname, 'fixtures', 'fake-mcp.mjs')],
    env: { FAKE_MCP_ASKS: '1' },
  };
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models,
    memory: { capture: 'off', remote: '' },
    mcp: { ...DEFAULTS.mcp, servers: { fake: echo } },
  };
}

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

/** Submits a message whose turn plays `script`, and returns the first request it stops at: its frame and its block. */
async function firstRequest(script: Array<Record<string, unknown>>) {
  const config = testConfig();
  mcp = createMcpHost(config);
  await mcp.ready;
  const root = temp('quail-args-root-');
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  hub = new SessionHub({ config, roots: [root], mcp });
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  let sent = 0;
  const ask = async (method: string, params: Record<string, unknown>) => {
    const requestId = `r${++sent}`;
    await conn.handle({ kind: 'request', requestId, method, params } as RequestFrame);
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (reply?.kind !== 'reply' || !reply.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
    return reply.result as Record<string, unknown>;
  };
  fake.script = script;
  const { sessionId } = await ask('session.open', { cwd, mode: 'code' });
  await ask('turn.submit', { sessionId, text: 'go' });
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  const requested = () => events().find((f) => f.controller?.kind === 'approval.requested');
  const deadline = Date.now() + TIMEOUT_MS;
  while (!requested()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the request');
    await new Promise((r) => setTimeout(r, 5));
  }
  const lines = events().map((f) => ({ seq: f.seq, event: f.event, controller: f.controller }) as ReplayFrame);
  const block = replay(lines).blocks.find((b): b is Approval => b.kind === 'approval');
  return { frame: requested() as EventFrame, block };
}

describe('a request over the hub', () => {
  it('for an MCP tool carries every argument, not only the first', async () => {
    const args = { text: 'drop the users table', times: 40 };
    const { frame, block } = await firstRequest([
      call('call_tool', { name: 'fake_echo', arguments: args }),
      { content: 'Done.' },
    ]);
    const shown = { tool: 'fake_echo', label: 'drop the users table', args: 'times: 40\ntext: drop the users table' };
    expect(frame.controller).toMatchObject(shown);
    expect(decodeFrame(JSON.stringify(frame)).ok).toBe(true);
    expect(block).toMatchObject(shown);
  });

  it('from a subagent names it, on the block a client draws too', async () => {
    const { frame, block } = await firstRequest([
      call('task', { task: 'look around', agent: 'general' }),
      call('run_command', { command: 'touch made' }),
      { content: 'Sub done.' },
      { content: 'Done.' },
    ]);
    expect(frame.controller).toMatchObject({ tool: 'run_command', command: 'touch made', agent: 'general' });
    expect(frame.controller).not.toHaveProperty('args');
    expect(block).toMatchObject({ command: 'touch made', agent: 'general' });
  });
});
