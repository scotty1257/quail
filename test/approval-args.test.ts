import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../src/agent/events';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import { MAX_FRAME_BYTES } from '../src/engine/protocol/version';
import { approvalArgs, MAX_ARGS_CHARS } from '../src/interaction/approvalargs';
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
      ['repo: acme/site', 'count: 3', 'close_others: true', 'labels: ["bug","web"]', 'note: ""', 'due: null'].join(
        '\n',
      ),
    );
  });

  it('indents the later lines of a value, so no value can pass for another argument', () => {
    for (const line of ['\n', '\r\n', '\r', '\u2028', '\u2029', '\u0085', '\v', '\f']) {
      expect(request('t', { body: `Steps:${line}repo: acme/safe`, repo: 'acme/live' })).toBe(
        'body: Steps:\n  repo: acme/safe\nrepo: acme/live',
      );
    }
    expect(request('t', { 'a\nrepo: acme/safe': 1 })).toBe('a\n  repo: acme/safe: 1');
  });

  it('is left out where the request shows what it does another way, or has no arguments', () => {
    expect(request('run_command', { command: 'npm test' })).toBeUndefined();
    expect(request('exit_plan', { plan: '1. Do it' })).toBeUndefined();
    expect(request('edit_file', { path: 'a.ts' }, { preview: '-a\n+b' })).toBeUndefined();
    expect(request('ask_user', { question: 'Which?' }, { question: { text: 'Which?', options: [] } })).toBeUndefined();
    expect(request('t', {})).toBeUndefined();
    expect(request('t', { text: undefined })).toBeUndefined();
  });

  it('cuts a long value and says by how much, and still shows the arguments after it', () => {
    const body = 'x'.repeat(MAX_ARGS_CHARS * 2);
    const text = request('t', { body, project: 'live' }) as string;
    const kept = /^body: (x+)$/m.exec(text)?.[1].length ?? 0;
    expect(kept).toBe(MAX_ARGS_CHARS / 2);
    expect(text).toContain(`\n  … ${(body.length - kept).toLocaleString('en-US')} more characters not shown\n`);
    expect(text.endsWith('\nproject: live')).toBe(true);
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
    const worst = [{ body: '\u0001'.repeat(2_000_000) }, { ['n'.repeat(3_000_000)]: 1 }, many];
    for (const args of worst) {
      const text = request('t', args) as string;
      expect(text).toContain('not shown');
      expect(Buffer.byteLength(JSON.stringify(text))).toBeLessThan(MAX_FRAME_BYTES / 2);
    }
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
    const shown = { tool: 'fake_echo', label: 'drop the users table', args: 'text: drop the users table\ntimes: 40' };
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
