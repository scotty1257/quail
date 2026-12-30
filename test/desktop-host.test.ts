import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentEvent, type ApprovalRequest, Session } from '../src/agent/session';
import { SPOKEN_CONTEXT } from '../src/agent/spoken';
import { type Config, DEFAULTS } from '../src/config';
import { diffReply, projectEvent, queuedAt, SessionHost } from '../src/engine/host';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import { HELPER_CAPABILITIES, MAX_FRAME_BYTES } from '../src/engine/protocol/version';
import { FrameTransport } from '../src/engine/transport';
import type { Frame as ReplayFrame } from '../src/interaction/blocks';
import { COMMAND_DESCRIPTORS } from '../src/interaction/commands';
import type { ContextBreakdown } from '../src/interaction/contextview';
import { offeredModels } from '../src/interaction/modellist';
import { replay } from '../src/interaction/reduce';
import { stripContext } from '../src/interaction/strip';
import { forgetThinkMarks, rememberAlwaysThinks } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { killAllLsp } from '../src/lsp';
import { startMcp, stopMcp } from '../src/mcp';
import { skillsDir } from '../src/paths';
import { trustProject } from '../src/settings';
import * as store from '../src/store/db';
import { addRecord } from '../src/store/memory';
import { FakeOllama, held } from './fake-ollama';

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;
type Controller = NonNullable<EventFrame['controller']>;

const fake = new FakeOllama();
const TIMEOUT_MS = 15_000;

let frames: Frame[] = [];
let host: SessionHost;
let nextRequest = 0;

beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-test-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
});

afterEach(async () => {
  await host.closeAll();
});

beforeEach(() => {
  fake.reset();
  frames = [];
  host = newHost();
});

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  // Automatic memory capture off: it would add fast-model calls after turns; its own test below turns it on.
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models,
    memory: { capture: 'off', remote: '' },
  };
}

function newHost(): SessionHost {
  return new SessionHost({
    config: testConfig(),
    send: (f) => frames.push(f),
    offeredModels: async () => ({ ids: OFFERED }),
  });
}

/** What the engine's model list offers in these tests (the real one asks the machine and the hosted catalogues). */
const OFFERED = ['small', 'big', 'openrouter/qwen/qwen3-coder'];

function request<M extends RequestFrame['method']>(
  method: M,
  params: Extract<RequestFrame, { method: M }>['params'],
): RequestFrame {
  nextRequest += 1;
  return { kind: 'request', requestId: `r${nextRequest}`, method, params } as RequestFrame;
}

function replyFor(requestId: string): ReplyFrame {
  const reply = frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === requestId);
  if (!reply) throw new Error(`no reply for ${requestId}`);
  return reply;
}

function controllers<K extends Controller['kind']>(kind: K): Extract<Controller, { kind: K }>[] {
  return frames.flatMap((f) =>
    f.kind === 'event' && f.controller?.kind === kind ? [f.controller as Extract<Controller, { kind: K }>] : [],
  );
}

/** Polls the frames until `pick` returns something, so a test can wait for a turn to reach a point. */
async function waitFor<T>(pick: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const found = pick();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const waitForController = (kind: Controller['kind']) =>
  waitFor(() => controllers(kind)[0], `a ${kind} controller frame`);

const waitForApprovals = (count: number) =>
  waitFor(
    () => (controllers('approval.requested').length >= count ? controllers('approval.requested') : undefined),
    `${count} approval request(s)`,
  );

async function openSession(
  cwd: string,
  params: { mode?: 'code' | 'work' | 'chat' | 'ask'; resume?: string; continue?: boolean; model?: string } = {},
) {
  const open = request('session.open', { cwd, ...params });
  await host.handle(open);
  const reply = replyFor(open.requestId);
  if (!reply.ok) throw new Error(`open failed: ${reply.error.code} ${reply.error.message}`);
  return reply.result as { sessionId: string; mode: string; model: string; title: string | null };
}

async function submit(sessionId: string, text: string) {
  const sub = request('turn.submit', { sessionId, text });
  await host.handle(sub);
  return replyFor(sub.requestId);
}

async function answer(sessionId: string, decisionId: string, answerValue: unknown) {
  const req = request('decision.answer', { sessionId, decisionId, answer: answerValue } as never);
  await host.handle(req);
  return replyFor(req.requestId);
}

async function setAuto(sessionId: string, auto: boolean) {
  const req = request('session.setAuto', { sessionId, auto });
  await host.handle(req);
  return replyFor(req.requestId);
}

/** The mode events sent to the app, in order. */
function modeEvents() {
  return frames.flatMap((f) => (f.kind === 'event' && f.event?.type === 'mode' ? [f.event] : []));
}

function projectDir(): string {
  return mkdtempSync(join(tmpdir(), 'quail-desktop-proj-'));
}

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

/** A code-mode project with a.txt, and the script for one edit: read, edit to v2, then finish. */
function editScript() {
  fake.script = [
    call('read_file', { path: 'a.txt' }),
    call('edit_file', { path: 'a.txt', old_string: 'v1', new_string: 'v2' }),
    { content: 'done' },
  ];
}

function codeProject(): string {
  const dir = projectDir();
  writeFileSync(join(dir, 'a.txt'), 'v1\n');
  return dir;
}

describe('session.open with a model', () => {
  it('opens the conversation on a model the engine offers', async () => {
    expect((await openSession(projectDir(), { mode: 'chat', model: 'big' })).model).toBe('big');
  });

  it('opens on the model the mode starts on without asking the list', async () => {
    host = new SessionHost({
      config: testConfig(),
      send: (f) => frames.push(f),
      offeredModels: async () => {
        throw new Error('the list is not needed for the default');
      },
    });
    expect((await openSession(projectDir(), { mode: 'chat', model: 'small' })).model).toBe('small');
  });

  it('refuses a model the engine does not offer, and says so', async () => {
    const open = request('session.open', { cwd: projectDir(), mode: 'chat', model: 'local/not-here' });
    await host.handle(open);
    const reply = replyFor(open.requestId);
    expect(reply.ok === false && reply.error).toEqual({
      code: 'invalid',
      message: 'This engine does not offer the model local/not-here. Choose one from the model list.',
    });
    // Nothing was opened: the next open is not answered busy.
    expect((await openSession(projectDir(), { mode: 'chat' })).model).toBe('small');
  });

  it('opens one conversation when two opens arrive together, and answers the other busy', async () => {
    host = new SessionHost({
      config: testConfig(),
      send: (f) => frames.push(f),
      offeredModels: async () => {
        await new Promise((r) => setTimeout(r, 50));
        return { ids: OFFERED };
      },
    });
    const first = request('session.open', { cwd: projectDir(), mode: 'chat', model: 'big' });
    const second = request('session.open', { cwd: projectDir(), mode: 'chat', model: 'big' });
    await Promise.all([host.handle(first), host.handle(second)]);
    const replies = [replyFor(first.requestId), replyFor(second.requestId)];
    expect(replies.filter((r) => r.ok)).toHaveLength(1);
    expect(replies.find((r) => !r.ok)).toMatchObject({ error: { code: 'busy' } });
    // The slot is free again after a refused open.
    await host.closeAll();
    const refused = request('session.open', { cwd: projectDir(), mode: 'chat', model: 'local/not-here' });
    await host.handle(refused);
    expect((await openSession(projectDir(), { mode: 'chat', model: 'big' })).model).toBe('big');
  });

  it('refuses, saying to try again, when the model list takes too long to read', async () => {
    host = new SessionHost({
      config: testConfig(),
      send: (f) => frames.push(f),
      modelCheckMs: 20,
      offeredModels: () => new Promise(() => {}),
    });
    const open = request('session.open', { cwd: projectDir(), model: 'big' });
    await host.handle(open);
    const reply = replyFor(open.requestId);
    expect(reply.ok === false && reply.error).toEqual({
      code: 'unavailable',
      message: 'The model list could not be read in time, so big could not be checked. Try again.',
    });
  });

  it('says the list could not be read, not that the model is missing, when a catalogue is offline', async () => {
    for (const key of ['NVIDIA_API_KEY', 'NOUS_API_KEY']) vi.stubEnv(key, '');
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const config = testConfig();
    config.local = { ...config.local, port: 1, models: join(tmpdir(), 'quail-no-such-models'), start: false };
    const asked: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      asked.push(String(url));
      return new Response('no', { status: 503 });
    }) as typeof fetch;
    host = new SessionHost({
      config,
      send: (f) => frames.push(f),
      offeredModels: (c, wanted) => offeredModels(c, wanted, { fetchImpl }),
    });
    const open = request('session.open', { cwd: projectDir(), model: 'openrouter/qwen/qwen3-coder' });
    await host.handle(open);
    const reply = replyFor(open.requestId);
    expect(reply.ok === false && reply.error).toEqual({
      code: 'unavailable',
      message:
        'The model list could not be read in full, so openrouter/qwen/qwen3-coder could not be checked. Try again.',
    });
    expect(asked).toHaveLength(1);
    // A model on this machine, or a configured one, is found without asking a catalogue.
    asked.length = 0;
    expect((await openSession(projectDir(), { model: 'big' })).model).toBe('big');
    expect(asked).toEqual([]);
  });

  it('refuses when the model list cannot be read', async () => {
    host = new SessionHost({
      config: testConfig(),
      send: (f) => frames.push(f),
      offeredModels: async () => {
        throw new Error('offline');
      },
    });
    const open = request('session.open', { cwd: projectDir(), model: 'big' });
    await host.handle(open);
    expect(replyFor(open.requestId).ok).toBe(false);
  });

  it('checks against the shared model list unless told otherwise', async () => {
    // A key exported in the shell must not add a provider; nothing of the developer's llama-server is asked.
    for (const key of ['OPENROUTER_API_KEY', 'NVIDIA_API_KEY', 'NOUS_API_KEY']) vi.stubEnv(key, '');
    const config = testConfig();
    config.local = { ...config.local, port: 1, models: join(tmpdir(), 'quail-no-such-models'), start: false };
    host = new SessionHost({ config, send: (f) => frames.push(f) });
    const refused = request('session.open', { cwd: projectDir(), model: 'openrouter/qwen/qwen3-coder' });
    await host.handle(refused);
    expect(replyFor(refused.requestId).ok).toBe(false);
    // The fake Ollama lists `big`.
    expect((await openSession(projectDir(), { model: 'big' })).model).toBe('big');
  });
});

describe('session host', () => {
  it('streams a text turn with the reply first, contiguous seq and frames the app can decode', async () => {
    const cwd = projectDir();
    fake.script = [{ content: 'Hello there.' }];
    const { sessionId, mode } = await openSession(cwd, { mode: 'chat' });
    expect(mode).toBe('chat');

    const sub = request('turn.submit', { sessionId, text: 'hi' });
    await host.handle(sub);
    const ended = await waitForController('turn.ended');

    const submitAt = frames.findIndex((f) => f.kind === 'reply' && f.requestId === sub.requestId);
    const startedAt = frames.findIndex((f) => f.kind === 'event' && f.controller?.kind === 'turn.started');
    expect(submitAt).toBeGreaterThanOrEqual(0);
    expect(submitAt).toBeLessThan(startedAt);

    const seqs = frames.flatMap((f) => (f.kind === 'event' ? [f.seq] : []));
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));

    const assistant = frames.some(
      (f) => f.kind === 'event' && f.event?.type === 'assistant' && f.event.message.content === 'Hello there.',
    );
    expect(assistant).toBe(true);
    expect(ended).toEqual({ kind: 'turn.ended', turnId: 't1', outcome: 'done', turn: 1 });
    for (const f of frames) expect(decodeFrame(JSON.stringify(f)).ok).toBe(true);
  });

  it("says once, as a new conversation opens, what in the project waits for the owner's trust", async () => {
    const cwd = projectDir();
    mkdirSync(join(cwd, '.quail', 'commands'), { recursive: true });
    writeFileSync(join(cwd, '.quail', 'commands', 'review.md'), 'Review this: !`git diff`\n');
    const notes = () => frames.flatMap((f) => (f.kind === 'event' && f.event?.type === 'notice' ? [f.event.text] : []));
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    expect(frames[0].kind).toBe('reply');
    expect(notes()).toEqual([
      '.quail/commands/review.md runs shell commands. They stay off until you trust this project: /trust, or `quail trust` in a shell.',
    ]);
    fake.script = [{ content: 'Hello.' }];
    await submit(sessionId, 'hi');
    await waitForController('turn.ended');
    await host.handle(request('session.close', { sessionId }));
    frames = [];
    host = newHost();
    await openSession(cwd, { resume: sessionId });
    expect(notes()).toEqual([]);
  });

  it('remembers facts from a turn when the session closes and says so in a notice', async () => {
    host = new SessionHost({
      config: { ...testConfig(), memory: { capture: 'auto', remote: '' } },
      send: (f) => frames.push(f),
    });
    fake.script = [
      { content: 'Nice, jazz it is.' },
      { content: '{"facts": ["Likes jazz."]}' },
      { content: '{"kind": "preference", "sensitive": false, "entities": []}' },
    ];
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    await host.handle(request('turn.submit', { sessionId, text: 'I love jazz.' }));
    await waitForController('turn.ended');
    await host.handle(request('session.close', { sessionId }));
    const notice = frames.find((f) => f.kind === 'event' && f.event?.type === 'notice');
    expect(notice?.kind === 'event' && notice.event?.type === 'notice' && notice.event.text).toBe(
      'Remembered 1 thing about you. /memory undo takes it back.',
    );
    // Remembering is routine, not a problem: the page draws it as information, as the terminal draws it with a tick.
    expect(notice?.kind === 'event' && notice.event?.type === 'notice' && notice.event.tone).toBe('info');
  });

  it('denies an edit with no and changes it with yes, one approval per turn', async () => {
    const cwd = codeProject();
    const file = join(cwd, 'a.txt');
    const { sessionId } = await openSession(cwd, { mode: 'code' });

    editScript();
    await submit(sessionId, 'change it');
    const first = await waitForApprovals(1);
    expect(first[0].tool).toBe('edit_file');
    expect(first[0].choices).toEqual(expect.arrayContaining(['yes', 'no']));
    expect((await answer(sessionId, first[0].decisionId, 'no')).ok).toBe(true);
    await waitForController('turn.ended');
    expect(readFileSync(file).equals(Buffer.from('v1\n'))).toBe(true);

    frames = [];
    editScript();
    await submit(sessionId, 'again');
    const second = await waitForApprovals(1);
    expect((await answer(sessionId, second[0].decisionId, 'yes')).ok).toBe(true);
    await waitForController('turn.ended');
    expect(readFileSync(file).equals(Buffer.from('v2\n'))).toBe(true);
  });

  it('offers a command for editing with its exact text, and runs the edited command', async () => {
    const cwd = codeProject();
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    fake.script = [call('run_command', { command: 'echo one > out.txt' }), { content: 'done' }];
    await submit(sessionId, 'write it');
    const [req] = await waitForApprovals(1);
    expect(req.choices).toContain('edit');
    expect(req.command).toBe('echo one > out.txt');
    expect((await answer(sessionId, req.decisionId, { edit: { command: 'echo two > out.txt' } })).ok).toBe(true);
    await waitForController('turn.ended');
    expect(readFileSync(join(cwd, 'out.txt'), 'utf8')).toBe('two\n');
    for (const f of frames) expect(decodeFrame(JSON.stringify(f)).ok).toBe(true);
  });

  it('runs nothing when a client sends a changed command that can’t run, and says why', async () => {
    const cwd = codeProject();
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    fake.script = [call('run_command', { command: 'echo one > out.txt' }), { content: 'done' }];
    await submit(sessionId, 'write it');
    const [req] = await waitForApprovals(1);
    expect((await answer(sessionId, req.decisionId, { edit: { command: ['echo', 2] } })).ok).toBe(true);
    await waitForController('turn.ended');
    expect(() => readFileSync(join(cwd, 'out.txt'))).toThrow();
    const events = frames.flatMap((f) => (f.kind === 'event' && f.event ? [f.event] : []));
    expect(events.some((e) => e.type === 'notice' && /can't run as you changed it \(command: /.test(e.text))).toBe(
      true,
    );
    expect(events.find((e) => e.type === 'tool_end')).toMatchObject({ result: { isError: true } });
    for (const f of frames) expect(decodeFrame(JSON.stringify(f)).ok).toBe(true);
  });

  it('refuses an answer that was not offered as invalid and keeps the turn waiting', async () => {
    // A write outside the project carries a reason, and a reason takes away the project-wide rule, so 'project' is
    // not offered.
    const root = projectDir();
    const cwd = join(root, 'project');
    mkdirSync(cwd);
    writeFileSync(join(root, 'outside.txt'), 'v1\n');
    const { sessionId } = await openSession(cwd, { mode: 'code' });

    fake.script = [
      call('edit_file', { path: '../outside.txt', old_string: 'v1', new_string: 'v2' }),
      { content: 'done' },
    ];
    await submit(sessionId, 'change it');
    const [req] = await waitForApprovals(1);
    expect(req.choices).not.toContain('project');

    const refused = await answer(sessionId, req.decisionId, 'project');
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('invalid');
    expect(controllers('turn.ended')).toEqual([]);

    expect((await answer(sessionId, req.decisionId, 'no')).ok).toBe(true);
    await waitForController('turn.ended');
  });

  it('ends an interrupted turn and answers a late decision as stale, leaving the file alone', async () => {
    const cwd = codeProject();
    const file = join(cwd, 'a.txt');
    const { sessionId } = await openSession(cwd, { mode: 'code' });

    editScript();
    await submit(sessionId, 'change it');
    const [req] = await waitForApprovals(1);

    const interrupt = request('turn.interrupt', { sessionId });
    await host.handle(interrupt);
    expect(replyFor(interrupt.requestId)).toMatchObject({ ok: true, result: { interrupted: true } });

    const ended = await waitForController('turn.ended');
    expect(ended).toMatchObject({ outcome: 'interrupted' });

    const late = await answer(sessionId, req.decisionId, 'yes');
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe('stale');
    expect(readFileSync(file).equals(Buffer.from('v1\n'))).toBe(true);
  });

  it('stops nothing for an interrupt that names another turn', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'one two three', delayMs: 60 }];
    await submit(sessionId, 'count');
    const other = request('turn.interrupt', { sessionId, turnId: 't7' });
    await host.handle(other);
    expect(replyFor(other.requestId)).toMatchObject({ ok: true, result: { interrupted: false } });
    expect(await waitForController('turn.ended')).toMatchObject({ turnId: 't1', outcome: 'done' });
  });

  it('says "Interrupted" for a step that Stop ended, and not what the step threw', async () => {
    const cwd = codeProject();
    writeFileSync(join(cwd, 'a.ts'), 'export {};\n');
    const server = fileURLToPath(new URL('./fixtures/fake-lsp-held.mjs', import.meta.url));
    const control = projectDir(); // holds nothing that lets the server finish starting
    const lsp = { ts: `${process.execPath} ${server} ${control}` };
    host = new SessionHost({ config: { ...testConfig(), lsp }, send: (f) => frames.push(f) });
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    fake.script = [call('code_nav', { action: 'diagnostics', path: 'a.ts' })];
    await submit(sessionId, 'check a.ts');
    await waitFor(() => existsSync(join(control, 'starts')) || undefined, 'the language server to be started');
    await host.handle(request('turn.interrupt', { sessionId }));
    expect(await waitForController('turn.ended')).toMatchObject({ outcome: 'interrupted' });
    const notices = frames.flatMap((f) => (f.kind === 'event' && f.event?.type === 'notice' ? [f.event.text] : []));
    expect(notices.at(-1)).toBe('Interrupted');
    killAllLsp();
  });

  // An interrupt that lands while the model is answering makes the request throw; the turn was stopped, not broken.
  it.each([
    ['while the answer streams', { content: 'one two three four five six seven eight', delayMs: 40 }, 'agent' as const],
    ['before the first token', { hang: true }, 'controller' as const],
  ])('ends a turn interrupted %s as interrupted, and keeps the queue', async (_when, reply, waitsFor) => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [reply, { content: 'the queued answer' }];
    await submit(sessionId, 'hi');
    // Mid-stream: the first words have arrived. Before the first token: the request is with the model.
    if (waitsFor === 'agent') {
      await waitFor(() => frames.find((f) => f.kind === 'event' && f.event?.type === 'text'), 'the first words');
    } else await waitFor(() => (fake.requests.length ? true : undefined), 'the request');
    await host.handle(request('turn.submit', { sessionId, text: 'next', queue: true }));
    await host.handle(request('turn.interrupt', { sessionId }));
    expect(await waitForController('turn.ended')).toMatchObject({ outcome: 'interrupted' });
    // A stopped turn leaves what was queued for the owner to send. (The terminal, which has no Send, runs it at once.)
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(controllers('turn.started')).toHaveLength(1);
    expect(controllers('queue.updated').at(-1)).toEqual({
      kind: 'queue.updated',
      items: ['next'],
      ids: expect.any(Array),
      forOwner: [0],
    });
    expect(fake.requests).toHaveLength(1);
  });

  it('says how many images each waiting message has, and nothing when none has any', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'one two three four five six seven eight', delayMs: 60 }];
    await submit(sessionId, 'hi');
    await host.handle(request('turn.submit', { sessionId, text: 'next', queue: true }));
    expect(controllers('queue.updated').at(-1)).not.toHaveProperty('images');
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await host.handle(request('turn.submit', { sessionId, text: 'look', images: [png, png], queue: true }));
    expect(controllers('queue.updated').at(-1)).toMatchObject({ items: ['next', 'look'], images: [0, 2] });
    await host.handle(request('turn.interrupt', { sessionId }));
  });

  it('ends a turn the model failed as an error, interrupt or no interrupt asked', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ error: { status: 500, message: 'the model gave up' } }];
    await submit(sessionId, 'hi');
    expect(await waitForController('turn.ended')).toMatchObject({ outcome: 'error' });
  });

  it("names a sandbox rerun's remembered prefix and a background command on their approvals, and only there", async () => {
    // The terminal's "always" for a rerun names the prefix it will remember; the frame carries it so a page can too.
    // Only what the host reads: the tool's name, not a whole ToolDef.
    const ask = (label: string, extra: Partial<ApprovalRequest> = {}) =>
      ({
        tool: { name: 'run_command' },
        label,
        args: { command: label },
        risk: 'exec',
        ...extra,
      }) as unknown as ApprovalRequest;
    const rerun = (prefix: string | undefined) =>
      ask('npm install -g node-gyp', { reason: 'it would run outside the sandbox', sandboxBlocked: { prefix } });
    const plain = ask('ls');
    const server = ask('npm run dev &', { args: { command: 'npm run dev', background: true } });
    vi.spyOn(Session.prototype, 'run').mockImplementation(async function* (_text, opts) {
      for (const req of [rerun('npm install -g'), rerun(undefined), plain, server]) await opts.approve(req);
      yield { type: 'notice', text: 'asked' } as AgentEvent;
    });
    try {
      const { sessionId } = await openSession(projectDir(), { mode: 'code' });
      expect((await submit(sessionId, 'install')).ok).toBe(true);
      for (let n = 1; n <= 4; n++) {
        const asked = await waitForApprovals(n);
        expect((await answer(sessionId, asked[n - 1].decisionId, 'no')).ok).toBe(true);
      }
      await waitForController('turn.ended');
      const [withPrefix, withoutPrefix, ordinary, background] = controllers('approval.requested');
      expect(withPrefix).toMatchObject({ rerunPrefix: 'npm install -g', choices: ['yes', 'always', 'feedback', 'no'] });
      expect(withoutPrefix).not.toHaveProperty('rerunPrefix');
      expect(withoutPrefix.choices).toEqual(['yes', 'feedback', 'no']);
      expect(ordinary).not.toHaveProperty('rerunPrefix');
      // The label only ends in &, which a command can do itself: the frame says that this one goes on after the call.
      expect(background).toMatchObject({ command: 'npm run dev', background: true });
      expect(ordinary).not.toHaveProperty('background');
      for (const f of frames) expect(decodeFrame(JSON.stringify(f)).ok).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('answers no without asking the app when the engine asks for approval after an interrupt', async () => {
    // Some engine paths (automatic checks, plans, subagents) can reach approve after the signal fired. The app must
    // not be shown a fresh prompt for a turn the user already stopped, or a click could still run the tool.
    const asked: unknown[] = [];
    vi.spyOn(Session.prototype, 'run').mockImplementation(async function* (_text, opts) {
      await new Promise<void>((resolve) => opts.signal.addEventListener('abort', () => resolve(), { once: true }));
      const req = { tool: { name: 'run_command' }, label: 'rm -rf build', args: {}, risk: 'exec' } as ApprovalRequest;
      asked.push(await opts.approve(req));
      yield { type: 'notice', text: 'stopped' } as AgentEvent;
    });
    try {
      const { sessionId } = await openSession(projectDir(), { mode: 'code' });
      expect((await submit(sessionId, 'build')).ok).toBe(true);
      await waitForController('turn.started');
      await host.handle(request('turn.interrupt', { sessionId }));
      const ended = await waitForController('turn.ended');
      expect(ended).toMatchObject({ outcome: 'interrupted' });
      expect(asked).toEqual(['no']);
      expect(controllers('approval.requested')).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('opens a work conversation, asks before its edit as code mode does, and resumes it in work mode', async () => {
    const cwd = codeProject();
    const { sessionId, mode } = await openSession(cwd, { mode: 'work' });
    expect(mode).toBe('work');

    editScript();
    await submit(sessionId, 'change it');
    const [req] = await waitForApprovals(1);
    expect(req.tool).toBe('edit_file');
    await answer(sessionId, req.decisionId, 'no');
    await waitForController('turn.ended');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v1\n');
    const sent = fake.requests[0].tools?.map((t) => t.function.name) ?? [];
    expect(sent).toContain('write_file');
    expect(sent).not.toContain('plan');
    await host.closeAll();

    host = newHost();
    expect((await openSession(cwd, { resume: sessionId })).mode).toBe('work');
    await host.closeAll();
    host = newHost();
    expect((await openSession(cwd, { mode: 'work', continue: true })).sessionId).toBe(sessionId);
  });

  it('answers a second turn.submit while one waits on an approval with busy', async () => {
    const cwd = codeProject();
    const { sessionId } = await openSession(cwd, { mode: 'code' });

    editScript();
    await submit(sessionId, 'change it');
    const [req] = await waitForApprovals(1);

    const second = await submit(sessionId, 'another');
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error.code).toBe('busy');

    await answer(sessionId, req.decisionId, 'no');
    await waitForController('turn.ended');
  });

  it('refuses a second open as busy, an unknown session as notFound, and session.live as unavailable', async () => {
    const cwd = projectDir();
    const { sessionId } = await openSession(cwd, { mode: 'chat' });

    const again = request('session.open', { cwd, mode: 'chat' });
    await host.handle(again);
    const busy = replyFor(again.requestId);
    expect(busy.ok).toBe(false);
    if (!busy.ok) expect(busy.error.code).toBe('busy');

    const unknown = request('session.snapshot', { sessionId: 'nope' });
    await host.handle(unknown);
    const notFound = replyFor(unknown.requestId);
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.error.code).toBe('notFound');

    const live = request('session.live', {});
    await host.handle(live);
    const unavailable = replyFor(live.requestId);
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) expect(unavailable.error.code).toBe('unavailable');
    expect(sessionId).toBeTruthy();
  });

  it('ticks no todo: only the session hub serves the data methods', async () => {
    const id = store.addTodo('Feed');
    const tick = request('todos.set', { id, done: true });
    await host.handle(tick);
    expect(replyFor(tick.requestId)).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(store.listTodos().map((t) => t.id)).toContain(id);
  });

  it('has no assistant: only the session hub serves that', async () => {
    expect(HELPER_CAPABILITIES).not.toContain('assistant');
    const give = request('assistant.allow', { starter: 'calendar.create:own' });
    for (const asked of [request('assistant.get', {}), give]) {
      await host.handle(asked);
      expect(replyFor(asked.requestId)).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    }
  });

  it('has no pictures: only the session hub serves those', async () => {
    expect(HELPER_CAPABILITIES).not.toContain('pictures');
    const draw = request('pictures.draw', { prompt: 'an owl', shape: 'square', quality: 'quick' });
    for (const asked of [request('pictures.list', {}), draw]) {
      await host.handle(asked);
      expect(replyFor(asked.requestId)).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    }
  });

  it('queues a message sent with queue while a turn runs, runs it next, and recall takes the newest back', async () => {
    const cwd = projectDir();
    const { sessionId } = await openSession(cwd, { mode: 'chat' });
    const { until, release } = held();
    fake.script = [{ content: 'one two three four five', until }, { content: 'second' }];
    await submit(sessionId, 'first');
    for (const text of ['next', 'later']) {
      const q = request('turn.submit', { sessionId, text, queue: true });
      await host.handle(q);
      expect(replyFor(q.requestId)).toMatchObject({ ok: true, result: { queued: true } });
    }
    const recall = request('queue.recall', { sessionId });
    await host.handle(recall);
    expect(replyFor(recall.requestId)).toMatchObject({ ok: true, result: { text: 'later' } });
    release();
    await waitFor(() => (controllers('turn.ended').length >= 2 ? true : undefined), 'the queued turn to end');
    expect(controllers('turn.started').map((c) => (c as { input: string }).input)).toEqual(['first', 'next']);
    expect(controllers('queue.updated').at(-1)).toEqual({ kind: 'queue.updated', items: [] });
  });

  it('takes a queued message back by its place, finding it where it went, and nothing once it is not queued', async () => {
    const cwd = projectDir();
    const { sessionId } = await openSession(cwd, { mode: 'chat' });
    const { until, release } = held();
    fake.script = [{ content: 'one two three four five', until }, { content: 'second' }];
    await submit(sessionId, 'first');
    for (const text of ['next', 'later', 'last'])
      await host.handle(request('turn.submit', { sessionId, text, queue: true }));
    const recall = async (params: { index: number; text: string }) => {
      const r = request('queue.recall', { sessionId, ...params });
      await host.handle(r);
      return replyFor(r.requestId);
    };
    // The middle one, named by its place and its words.
    expect(await recall({ index: 1, text: 'later' })).toMatchObject({ ok: true, result: { text: 'later' } });
    expect(controllers('queue.updated').at(-1)).toEqual({
      kind: 'queue.updated',
      items: ['next', 'last'],
      ids: expect.any(Array),
    });
    // The queue moved since the client read it: the message named is found where it went, never the one now there.
    expect(await recall({ index: 1, text: 'next' })).toMatchObject({ ok: true, result: { text: 'next' } });
    expect(controllers('queue.updated').at(-1)).toEqual({
      kind: 'queue.updated',
      items: ['last'],
      ids: expect.any(Array),
    });
    // One that is no longer queued takes nothing.
    expect(await recall({ index: 0, text: 'later' })).toMatchObject({ ok: true, result: { text: null } });
    expect(controllers('queue.updated').at(-1)).toEqual({
      kind: 'queue.updated',
      items: ['last'],
      ids: expect.any(Array),
    });
    release();
    await waitFor(() => (controllers('turn.ended').length >= 2 ? true : undefined), 'the queued turn to end');
    expect(controllers('turn.started').map((c) => (c as { input: string }).input)).toEqual(['first', 'last']);
  });

  describe('a spoken message (turn.submit spoken, 1.5)', () => {
    type Sent = { messages: { role: string; content: string }[]; tools?: unknown[] };
    const lastUser = (req: Sent) => req.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';

    async function say(sessionId: string, text: string, spoken: boolean) {
      const ended = controllers('turn.ended').length;
      await host.handle(request('turn.submit', { sessionId, text, ...(spoken ? { spoken: true } : {}) }));
      await waitFor(() => (controllers('turn.ended').length > ended ? true : undefined), 'the turn to end');
    }

    it("asks for a spoken answer inside the message's <context> block, leaving the words as said", async () => {
      fake.script = [{ content: 'Ten past nine.' }];
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      await say(sessionId, 'what time is it', true);
      const sent = lastUser(fake.requests[0] as Sent);
      const context = /^<context>\n[\s\S]*?\n<\/context>/.exec(sent)?.[0] ?? '';
      expect(context).toContain('Current time:');
      expect(context).toContain(SPOKEN_CONTEXT);
      expect(sent.endsWith('\n\nwhat time is it')).toBe(true);
      expect(stripContext(sent)).toBe('what time is it');
      expect(controllers('turn.started').at(-1)).toMatchObject({ input: 'what time is it' });
    });

    it('caps the length of a spoken answer, since the owner has to sit through all of it', async () => {
      fake.script = [{ content: 'Yes, it opens at nine.' }];
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      await say(sessionId, 'when does it open', true);
      const sent = lastUser(fake.requests[0] as Sent);
      expect(sent).toContain('one or two short sentences, at most about 40 words');
      expect(sent).toContain('Go longer only when they ask');
    });

    it('gives a message without a <context> block one of its own (code mode)', async () => {
      fake.script = [{ content: 'Done.' }];
      const { sessionId } = await openSession(codeProject(), { mode: 'code' });
      await say(sessionId, 'tidy up', true);
      const sent = lastUser(fake.requests[0] as Sent);
      expect(sent.startsWith(`<context>\n${SPOKEN_CONTEXT}\n</context>\n\n`)).toBe(true);
      expect(stripContext(sent)).toBe('tidy up');
    });

    it('says nothing of speech in a message that was typed', async () => {
      fake.script = [{ content: 'Hi.' }];
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      await say(sessionId, 'hi', false);
      expect(lastUser(fake.requests[0] as Sent)).not.toContain(SPOKEN_CONTEXT);
    });

    it('keeps the request prefix byte-identical with and without spoken', async () => {
      fake.script = [{ content: 'One.' }, { content: 'Two.' }, { content: 'Three.' }];
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      await say(sessionId, 'first', false);
      await say(sessionId, 'second', true);
      await say(sessionId, 'third', false);
      const [typed, spoken, after] = fake.requests as Sent[];
      expect(JSON.stringify(spoken.tools)).toBe(JSON.stringify(typed.tools));
      expect(JSON.stringify(after.tools)).toBe(JSON.stringify(typed.tools));
      expect(JSON.stringify(spoken.messages.slice(0, typed.messages.length))).toBe(JSON.stringify(typed.messages));
      expect(JSON.stringify(after.messages.slice(0, spoken.messages.length))).toBe(JSON.stringify(spoken.messages));
      expect(spoken.messages[0].content).not.toContain('spoke');
    });
  });

  it('passes images from turn.submit to a model that can see, with the message', async () => {
    fake.capabilities = ['completion', 'tools', 'vision'];
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'A cat.' }];
    const sub = request('turn.submit', { sessionId, text: 'what is this?', images: ['iVBORw0KGgo='] });
    await host.handle(sub);
    await waitForController('turn.ended');
    const sent = fake.requests[0] as { messages: { role: string; images?: string[] }[] };
    expect(sent.messages.filter((m) => m.role === 'user').at(-1)?.images).toEqual(['iVBORw0KGgo=']);
  });

  it('keeps a message that waits for the server out of a new conversation', async () => {
    fake.capabilities = ['completion', 'tools', 'vision'];
    const server = held();
    fake.showing = server.until;
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    const clear = async () => {
      const req = request('command.invoke', { sessionId, line: '/clear' });
      await host.handle(req);
      return replyFor(req.requestId);
    };
    const sub = request('turn.submit', { sessionId, text: 'what is this?', images: ['iVBORw0KGgo='] });
    const sent = host.handle(sub);
    expect(await clear()).toMatchObject({ ok: false, error: { code: 'busy' } });
    await host.handle(request('turn.interrupt', { sessionId }));
    server.release();
    await sent;
    await waitForController('turn.ended');
    expect(await clear()).toMatchObject({ ok: true });
    await fake.idle();
    expect(JSON.stringify(fake.requests)).not.toContain('what is this?');
  });

  describe('while the server never says whether the model sees images', () => {
    let server: ReturnType<typeof held>;
    beforeEach(() => {
      fake.capabilities = ['completion', 'tools', 'vision'];
      server = held();
      // Only the test ends the question: its own time limit never runs out.
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(new AbortController().signal);
    });
    afterEach(() => {
      server.release();
      vi.restoreAllMocks();
    });

    it('Stop ends the turn at once, and the message stays in the conversation', async () => {
      fake.showing = server.until;
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      const sent = host.handle(request('turn.submit', { sessionId, text: 'what is this?', images: ['iVBORw0KGgo='] }));
      await waitForController('turn.started');
      await host.handle(request('turn.interrupt', { sessionId }));
      expect(await waitForController('turn.ended')).toMatchObject({ outcome: 'interrupted', turn: 1 });
      await sent;
      await fake.idle();
      expect(fake.requests).toEqual([]);
    });

    it('a message without an image goes at once, though the conversation holds one', async () => {
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      fake.script = [{ content: 'A cat.' }, { content: 'Grey.' }, { content: 'Two.' }];
      await host.handle(request('turn.submit', { sessionId, text: 'what is this?', images: ['iVBORw0KGgo='] }));
      await waitForController('turn.ended');
      fake.showing = server.until;
      for (const [k, text] of ['what colour is it?', 'how old?'].entries()) {
        await host.handle(request('turn.submit', { sessionId, text }));
        await vi.waitFor(() => expect(fake.requests).toHaveLength(k + 2), 3000);
        await vi.waitFor(() => expect(controllers('turn.ended')).toHaveLength(k + 2), 3000);
      }
    });
  });

  describe('images sent with a custom command (protocol 1.25)', () => {
    const lastImages = (request: unknown) =>
      (request as { messages: { role: string; images?: string[] }[] }).messages.filter((m) => m.role === 'user').at(-1)
        ?.images;

    beforeEach(() => {
      const config = mkdtempSync(join(tmpdir(), 'quail-desktop-command-'));
      vi.stubEnv('QUAIL_CONFIG_DIR', config);
      mkdirSync(join(config, 'commands'));
      writeFileSync(join(config, 'commands', 'describe.md'), 'Describe what you see. $ARGUMENTS');
      fake.capabilities = ['completion', 'tools', 'vision'];
    });
    afterEach(() => vi.unstubAllEnvs());

    it('go to the model with the turn the command starts, which the reply names', async () => {
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      fake.script = [{ content: 'A cat.' }];
      const inv = request('command.invoke', { sessionId, line: '/describe in detail', images: ['iVBORw0KGgo='] });
      await host.handle(inv);
      const started = (await waitForController('turn.started')) as { turnId: string };
      expect(replyFor(inv.requestId)).toMatchObject({
        ok: true,
        result: { ran: true, turn: true, turnId: started.turnId },
      });
      await waitForController('turn.ended');
      expect(lastImages(fake.requests[0])).toEqual(['iVBORw0KGgo=']);
    });

    it('wait in the queue with it, and come back with it when it is taken back', async () => {
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      fake.script = [{ content: 'one two three four five', delayMs: 20 }];
      await submit(sessionId, 'first');
      const inv = request('command.invoke', { sessionId, line: '/describe', images: ['iVBORw0KGgo='] });
      await host.handle(inv);
      expect(replyFor(inv.requestId)).toMatchObject({ ok: true, result: { ran: true, turn: true } });
      const recall = request('queue.recall', { sessionId });
      await host.handle(recall);
      expect(replyFor(recall.requestId)).toMatchObject({
        ok: true,
        result: { text: '/describe', images: ['iVBORw0KGgo='] },
      });
    });

    it('leave the queue with a turn that names the line, and shows it in place of what the command wrote', async () => {
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      fake.script = [{ content: 'one two three', delayMs: 20 }, { content: 'A cat.' }];
      await submit(sessionId, 'first');
      await host.handle(request('command.invoke', { sessionId, line: '/describe', images: ['iVBORw0KGgo='] }));
      await vi.waitFor(() => expect(controllers('turn.ended')).toHaveLength(2), { timeout: 10_000 });
      expect(controllers('turn.started')).toEqual([
        { kind: 'turn.started', turnId: 't1', input: 'first' },
        {
          kind: 'turn.started',
          turnId: 't2',
          input: '/describe',
          line: '/describe',
          images: [expect.stringMatching(/^[0-9a-f]{64}$/)],
        },
      ]);
      expect(lastImages(fake.requests.at(-1))).toEqual(['iVBORw0KGgo=']);
      // The line is for the page alone: the model gets what the command wrote.
      expect(fake.requests.at(-1)?.messages.at(-1)?.content).toContain('Describe what');
    });
  });

  it('tells the client the status changed when command.invoke runs /model <id>, so its model button follows', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    const before = controllers('status.changed').length;
    const inv = request('command.invoke', { sessionId, line: '/model big' });
    await host.handle(inv);
    expect(replyFor(inv.requestId)).toMatchObject({ ok: true, result: { ran: true } });
    const changes = controllers('status.changed');
    expect(changes).toHaveLength(before + 1);
    expect(changes.at(-1)).toMatchObject({ mode: 'chat', model: 'big' });
  });

  it('runs a slash command from command.invoke and sends its output as command.output', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    const inv = request('command.invoke', { sessionId, line: '/help' });
    await host.handle(inv);
    expect(replyFor(inv.requestId)).toMatchObject({ ok: true, result: { ran: true } });
    expect(String((controllers('command.output')[0] as { markdown: string }).markdown)).toMatch(/\/model/);
    const unknown = request('command.invoke', { sessionId, line: '/no-such-thing' });
    await host.handle(unknown);
    expect(replyFor(unknown.requestId)).toMatchObject({ ok: false, error: { code: 'invalid' } });
  });

  it('names in /help only the keys and commands a client has, not the terminal’s', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    await host.handle(request('command.invoke', { sessionId, line: '/help' }));
    const { markdown } = controllers('command.output')[0] as { markdown: string };
    for (const key of ['`enter`', '`shift+enter`', '`esc`', '`shift+tab`', '`@path`']) expect(markdown).toContain(key);
    // In a browser these do nothing, or something else: earlier messages and clearing the box, scrolling, the editor.
    for (const key of ['esc esc', '`↓` history', 'ctrl+', 'PgUp', '$EDITOR', '!cmd', 'alt+enter'])
      expect(markdown).not.toContain(key);
    // Refused in a client, which opens an earlier conversation itself.
    for (const name of ['/resume', '/sessions']) expect(markdown).not.toContain(`- \`${name}\``);
    expect(markdown).toContain('- `/model`');
  });

  it('runs /memory profile rebuild typed in a client, and shows the new profile as command.output', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    addRecord({ text: 'Is a nurse in Leeds.', kind: 'identity', source: 'user' });
    fake.script = [{ content: JSON.stringify({ identity: 'A nurse in Leeds.' }) }];
    const inv = request('command.invoke', { sessionId, line: '/memory profile rebuild' });
    await host.handle(inv);
    expect(replyFor(inv.requestId)).toMatchObject({ ok: true, result: { ran: true } });
    expect(String((controllers('command.output').at(-1) as { markdown: string }).markdown)).toContain(
      '**Identity**: A nurse in Leeds.',
    );
  });

  it('tells the app whether edits run without asking (auto mode) when it opens and in a snapshot', async () => {
    // The app must show auto mode: with autoApprove set, code mode edits files without an approval bar.
    host = new SessionHost({ config: { ...testConfig(), autoApprove: true }, send: (f) => frames.push(f) });
    const code = await openSession(codeProject(), { mode: 'code' });
    expect(code).toMatchObject({ auto: true, planMode: false });
    const snap = request('session.snapshot', { sessionId: code.sessionId });
    await host.handle(snap);
    expect(replyFor(snap.requestId)).toMatchObject({ ok: true, result: { auto: true, planMode: false } });
    await host.closeAll();

    host = new SessionHost({ config: { ...testConfig(), autoApprove: true }, send: (f) => frames.push(f) });
    expect(await openSession(projectDir(), { mode: 'chat' })).toMatchObject({ auto: false });
  });

  it("names the conversation's folder in a snapshot, so a page can say which project needs it", async () => {
    const dir = projectDir();
    const { sessionId } = await openSession(dir, { mode: 'chat' });
    const snap = request('session.snapshot', { sessionId });
    await host.handle(snap);
    expect(replyFor(snap.requestId)).toMatchObject({ ok: true, result: { cwd: dir } });
  });

  it("opens today's briefing as a chat whose first turn is the briefing prompt, as quail today does", async () => {
    host = new SessionHost({
      config: testConfig(),
      send: (f) => frames.push(f),
      briefing: async () => 'BRIEFING DATA',
    });
    fake.script = [{ content: 'Good morning.' }];
    const open = request('session.open', { cwd: projectDir(), today: true });
    await host.handle(open);
    expect(replyFor(open.requestId)).toMatchObject({ ok: true, result: { mode: 'chat' } });
    // The page shows the briefing's name, not the prompt quail wrote: that read as a message already sent.
    const started = await waitForController('turn.started');
    expect(started).toMatchObject({ input: "Today's briefing", untyped: true });
    await waitForController('turn.ended');
    // The model still gets the whole prompt.
    const sent = fake.requests[0] as { messages: { role: string; content: string }[] };
    expect(sent.messages.filter((m) => m.role === 'user').at(-1)?.content).toContain('BRIEFING DATA');
  });

  it("titles the briefing Today's briefing and shows it so when it is opened again", async () => {
    host = new SessionHost({
      config: testConfig(),
      send: (f) => frames.push(f),
      briefing: async () => 'BRIEFING DATA',
    });
    fake.script = [{ content: 'Good morning.' }];
    const cwd = projectDir();
    const open = request('session.open', { cwd, today: true });
    await host.handle(open);
    const reply = replyFor(open.requestId);
    if (!reply.ok) throw new Error(reply.error.message);
    await waitForController('turn.ended');
    const sessionId = String(reply.result.sessionId);
    expect(store.loadSessionById(sessionId)?.title).toBe("Today's briefing");
    await host.closeAll();

    frames.length = 0;
    host = new SessionHost({ config: testConfig(), send: (f) => frames.push(f) });
    await openSession(cwd, { resume: sessionId });
    expect(await waitForController('turn.started')).toMatchObject({ input: "Today's briefing", untyped: true });
  });

  it("tells the app the config's notify settings when it opens", async () => {
    const config = testConfig();
    host = new SessionHost({
      config: { ...config, ui: { ...config.ui, notify: false, notifyAfter: 45 } },
      send: (f) => frames.push(f),
    });
    expect(await openSession(projectDir(), { mode: 'chat' })).toMatchObject({
      notify: { on: false, afterSeconds: 45 },
    });
  });

  it('turns auto mode off on request, so the next edit asks for approval', async () => {
    host = new SessionHost({ config: { ...testConfig(), autoApprove: true }, send: (f) => frames.push(f) });
    const cwd = codeProject();
    const { sessionId } = await openSession(cwd, { mode: 'code' });

    const off = await setAuto(sessionId, false);
    expect(off).toMatchObject({ ok: true, result: { auto: false, planMode: false } });
    // The app follows auto mode through mode events, as it does when the engine changes it.
    expect(modeEvents().at(-1)).toEqual({ type: 'mode', planMode: false, auto: false });

    editScript();
    await submit(sessionId, 'change it');
    const [req] = await waitForApprovals(1);
    expect(req.tool).toBe('edit_file');
    await answer(sessionId, req.decisionId, 'no');
    await waitForController('turn.ended');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v1\n');
  });

  it('turns auto off when plan mode goes on, and leaves it as it is when plan mode goes off', async () => {
    host = new SessionHost({ config: { ...testConfig(), autoApprove: true }, send: (f) => frames.push(f) });
    const { sessionId } = await openSession(codeProject(), { mode: 'code' });

    const on = request('command.invoke', { sessionId, line: '/plan on' });
    await host.handle(on);
    expect(replyFor(on.requestId)).toMatchObject({ ok: true });
    expect(modeEvents().at(-1)).toEqual({ type: 'mode', planMode: true, auto: false });

    const off = request('command.invoke', { sessionId, line: '/plan off' });
    await host.handle(off);
    expect(modeEvents().at(-1)).toEqual({ type: 'mode', planMode: false, auto: false });
  });

  it('refuses to change auto mode while an approval waits, so the switch never answers it', async () => {
    // The terminal allows the waiting request when auto goes on; a switch in the app must not run a tool by itself.
    const cwd = codeProject();
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    editScript();
    await submit(sessionId, 'change it');
    const [req] = await waitForApprovals(1);

    const on = await setAuto(sessionId, true);
    expect(on.ok).toBe(false);
    if (!on.ok) expect(on.error.code).toBe('busy');
    expect(modeEvents()).toEqual([]);
    expect(controllers('approval.answered')).toEqual([]);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v1\n');

    await answer(sessionId, req.decisionId, 'no');
    await waitForController('turn.ended');
  });

  it('resumes a closed session by id in a fresh host, with the same id and mode', async () => {
    const cwd = projectDir();
    fake.script = [{ content: 'Noted.' }];
    const { sessionId } = await openSession(cwd, { mode: 'chat' });
    await submit(sessionId, 'remember the blue door');
    await waitForController('turn.ended');

    const close = request('session.close', { sessionId });
    await host.handle(close);
    expect(replyFor(close.requestId)).toMatchObject({ ok: true, result: { closed: true } });

    host = newHost();
    const resumed = await openSession(cwd, { resume: sessionId });
    expect(resumed.sessionId).toBe(sessionId);
    expect(resumed.mode).toBe('chat');

    const snap = request('session.snapshot', { sessionId });
    await host.handle(snap);
    expect(replyFor(snap.requestId)).toMatchObject({ ok: true, result: { sessionId, busy: false } });
  });

  it('refuses to open a conversation whose saved messages are damaged, by resume or continue', async () => {
    const cwd = projectDir();
    const save = (id: string, messages?: string) => {
      store.saveSession({ id, mode: 'chat', model: 'small', title: id, cwd }, [{ role: 'user', content: 'hi' }]);
      if (messages !== undefined)
        store
          .getDb()
          .prepare('UPDATE sessions SET messages = ?, updated = updated + 5000 WHERE id = ?')
          .run(messages, id);
    };
    save('host-older-0000');
    save('host-cut-0000', '[{"role":"user","content":"cut of');
    save('host-shape-0000', '{"role":"user"}');
    const refused = async (params: { resume?: string; continue?: boolean }) => {
      const open = request('session.open', { cwd, ...params });
      await host.handle(open);
      const reply = replyFor(open.requestId);
      return reply.ok ? reply.result : reply.error;
    };
    for (const id of ['host-cut-0000', 'host-shape-0000'])
      expect(await refused({ resume: id })).toEqual({ code: 'unavailable', message: store.damagedSessionText(id) });
    // The newest conversation in the folder is damaged: continue says so, and does not open the older one.
    store.getDb().prepare(`UPDATE sessions SET updated = updated + 9000 WHERE id = 'host-cut-0000'`).run();
    expect(await refused({ continue: true })).toEqual({
      code: 'unavailable',
      message: `The newest conversation in this folder is “host-cut-0000” (host-cut). ${store.damagedSessionText('host-cut-0000')}`,
    });
    expect(host.info()).toBeUndefined();
    // The refusals left the helper free: the older conversation still opens when it is named.
    expect((await openSession(cwd, { resume: 'host-older-0000' })).sessionId).toBe('host-older-0000');
  });

  it('sends the saved conversation after the open reply, so a resumed session shows its earlier turns', async () => {
    const cwd = projectDir();
    fake.script = [{ content: 'Hello there.' }];
    const { sessionId } = await openSession(cwd, { mode: 'chat' });
    await submit(sessionId, 'hi');
    await waitForController('turn.ended');
    const close = request('session.close', { sessionId });
    await host.handle(close);

    host = newHost();
    const open = request('session.open', { cwd, resume: sessionId });
    await host.handle(open);
    const at = frames.findIndex((f) => f.kind === 'reply' && f.requestId === open.requestId);
    const after = frames.slice(at + 1).filter((f): f is EventFrame => f.kind === 'event');

    const started = after.flatMap((f) => (f.controller?.kind === 'turn.started' ? [f.controller] : []));
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ kind: 'turn.started', input: expect.stringContaining('hi') });
    const shown = replay(
      after.map(
        (f) =>
          ({ seq: f.seq, ...(f.event ? { event: f.event } : { controller: f.controller }) }) as unknown as ReplayFrame,
      ),
    );
    expect(shown.blocks.map((b) => [b.kind, b.kind === 'user' || b.kind === 'assistant' ? b.text : ''])).toEqual([
      ['user', 'hi'],
      ['assistant', 'Hello there.'],
    ]);
  });

  it('stamps every live frame with the time, and a resumed conversation keeps the time of each message', async () => {
    const cwd = projectDir();
    fake.script = [{ content: 'Hello there.' }];
    const before = Date.now();
    const { sessionId } = await openSession(cwd, { mode: 'chat' });
    await submit(sessionId, 'hi');
    await waitForController('turn.ended');
    const live = frames.filter((f): f is EventFrame => f.kind === 'event');
    expect(live.length).toBeGreaterThan(2);
    for (const f of live) {
      expect(f.at, `seq ${f.seq}`).toBeGreaterThanOrEqual(before);
      expect(f.at, `seq ${f.seq}`).toBeLessThanOrEqual(Date.now());
    }
    const asked = live.find((f) => f.controller?.kind === 'turn.started')?.at as number;
    const answered = live.find((f) => f.event?.type === 'assistant')?.at as number;
    const close = request('session.close', { sessionId });
    await host.handle(close);

    host = newHost();
    const open = request('session.open', { cwd, resume: sessionId });
    await host.handle(open);
    const from = frames.findIndex((f) => f.kind === 'reply' && f.requestId === open.requestId);
    const replayed = frames.slice(from + 1).filter((f): f is EventFrame => f.kind === 'event');
    // The saved messages were stamped a moment after their frames, in the same turn.
    const near = (at: number | undefined, live: number) =>
      at !== undefined && at >= before && Math.abs(at - live) < 5000;
    expect(near(replayed.find((f) => f.controller?.kind === 'turn.started')?.at, asked)).toBe(true);
    expect(near(replayed.find((f) => f.event?.type === 'text')?.at, answered)).toBe(true);
    // The line that closes a saved turn has no message behind it, so it says no time: none is made up.
    expect(replayed.find((f) => f.controller?.kind === 'turn.ended')).not.toHaveProperty('at');
    for (const f of replayed) expect(decodeFrame(JSON.stringify(f)).ok).toBe(true);
  });

  it("keeps each message's time in the replay a client that fell behind is reset with", async () => {
    fake.script = [{ content: 'Hello there.' }];
    const before = Date.now();
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    await submit(sessionId, 'hi');
    await waitForController('turn.ended');
    const reset = host.replayForReset();
    const said = (f: EventFrame | undefined) =>
      f?.at !== undefined && f.at >= before && f.at <= Date.now() ? 'timed' : f?.at;
    expect(said(reset.find((f) => f.controller?.kind === 'turn.started'))).toBe('timed');
    expect(said(reset.find((f) => f.event?.type === 'text'))).toBe('timed');
    expect(reset.find((f) => f.controller?.kind === 'turn.ended')).not.toHaveProperty('at');
    for (const f of reset) expect(decodeFrame(JSON.stringify(f)).ok).toBe(true);
  });

  it('projects a long tool output to 16384 characters, flagged truncated, and drops display', () => {
    const event: AgentEvent = {
      type: 'tool_end',
      id: 'x',
      name: 'read_file',
      label: 'Read',
      ms: 1,
      result: { output: 'a'.repeat(20_000), display: '\u001b[32mcoloured\u001b[0m' },
    };
    const projected = projectEvent(event);
    if (projected.type !== 'tool_end') throw new Error('expected a tool_end');
    expect(projected.result.output).toHaveLength(16_384);
    expect(projected.result).toMatchObject({ truncated: true });
    expect('display' in projected.result).toBe(false);
  });

  it('leaves a short tool output and every other event unchanged', () => {
    const short: AgentEvent = {
      type: 'tool_end',
      id: 'y',
      name: 'read_file',
      label: 'Read',
      ms: 1,
      result: { output: 'hi' },
    };
    expect(projectEvent(short)).toEqual(short);
    const text: AgentEvent = { type: 'text', text: 'hello' };
    expect(projectEvent(text)).toBe(text);
  });

  it('serves command.list from the shared descriptors', async () => {
    const list = request('command.list', {});
    await host.handle(list);
    const reply = replyFor(list.requestId);
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    const names = (reply.result.commands as { name: string }[]).map((c) => c.name);
    expect(names).toEqual(COMMAND_DESCRIPTORS.map((d) => d.name));
  });

  it('refuses a cwd that is not an existing directory with notFound', async () => {
    const file = join(projectDir(), 'plain.txt');
    writeFileSync(file, 'x');
    for (const cwd of [join(tmpdir(), 'quail-no-such-dir-xyz'), file]) {
      const open = request('session.open', { cwd, mode: 'chat' });
      await host.handle(open);
      const reply = replyFor(open.requestId);
      expect(reply.ok).toBe(false);
      if (!reply.ok) expect(reply.error.code).toBe('notFound');
    }
  });
});

describe('which thinking levels the status line offers', () => {
  const LLAMA = 'lvl/ornith';
  const ROUTER = 'openrouter/qwen/qwen3-coder';
  const statusHost = () =>
    new SessionHost({
      config: testConfig(),
      send: (f) => frames.push(f),
      offeredModels: async () => ({ ids: [...OFFERED, LLAMA] }),
    });

  beforeEach(() => {
    setProviders({ ...DEFAULT_PROVIDERS, lvl: { kind: 'llama-server', baseUrl: 'http://127.0.0.1:1/v1' } });
    forgetThinkMarks();
    host = statusHost();
  });
  afterEach(() => {
    setProviders(DEFAULT_PROVIDERS);
    forgetThinkMarks();
  });

  async function run(sessionId: string, line: string) {
    const inv = request('command.invoke', { sessionId, line });
    await host.handle(inv);
    return replyFor(inv.requestId);
  }

  it('lists all four levels for a llama-server model and follows /think and /model', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    expect(await run(sessionId, `/model ${LLAMA}`)).toMatchObject({ ok: true });
    expect(controllers('status.changed').at(-1)).toMatchObject({
      model: LLAMA,
      thinkLevels: ['off', 'low', 'medium', 'high'],
    });
    expect(await run(sessionId, '/think low')).toMatchObject({ ok: true });
    expect(controllers('status.changed').at(-1)).toMatchObject({ think: 'low' });
    expect(await run(sessionId, '/model small')).toMatchObject({ ok: true });
    expect(controllers('status.changed').at(-1)).toMatchObject({ model: 'small', thinkLevels: ['off', 'high'] });
  });

  it('says the level and the levels in the open reply and the snapshot, before any /model', async () => {
    const opened = await openSession(projectDir(), { mode: 'chat', model: LLAMA });
    expect(opened).toMatchObject({ model: LLAMA, think: false, thinkLevels: ['off', 'low', 'medium', 'high'] });
    const snap = request('session.snapshot', { sessionId: opened.sessionId });
    await host.handle(snap);
    expect(replyFor(snap.requestId)).toMatchObject({
      ok: true,
      result: { model: LLAMA, think: false, thinkLevels: ['off', 'low', 'medium', 'high'] },
    });
    expect(await run(opened.sessionId, '/think high')).toMatchObject({ ok: true });
    const again = request('session.snapshot', { sessionId: opened.sessionId });
    await host.handle(again);
    expect(replyFor(again.requestId)).toMatchObject({ ok: true, result: { think: 'high' } });
  });

  it('sends status again when only the offered levels changed', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    expect(await run(sessionId, `/model ${ROUTER}`)).toMatchObject({ ok: true });
    expect(controllers('status.changed').at(-1)?.thinkLevels).toEqual(['off', 'low', 'medium', 'high']);
    const told = controllers('status.changed').length;
    // The model refused Off: same model and context, so only the levels differ at the next check.
    rememberAlwaysThinks(ROUTER);
    expect(await run(sessionId, '/help')).toMatchObject({ ok: true });
    const changes = controllers('status.changed');
    expect(changes).toHaveLength(told + 1);
    expect(changes.at(-1)?.thinkLevels).toEqual(['low', 'medium', 'high']);
    expect(await run(sessionId, '/help')).toMatchObject({ ok: true });
    expect(controllers('status.changed')).toHaveLength(told + 1);
  });
});

describe('how full the context is', () => {
  /** A host with these `[context]` windows, and whatever else of the config a test sets. */
  const hostWith = (context: Config['context'], extra: Partial<Config> = {}): SessionHost =>
    new SessionHost({
      config: { ...testConfig(), context, ...extra },
      send: (f) => frames.push(f),
      offeredModels: async () => ({ ids: OFFERED }),
    });
  const WINDOWS = { default: 131_072, big: 32_768 };
  /** Where compaction starts in each: 78% of the window less the 8,192 tokens kept for the reply. */
  const COMPACT_AT = { default: 95_846, big: 19_169 };

  async function invoke(sessionId: string, line: string) {
    const inv = request('command.invoke', { sessionId, line });
    await host.handle(inv);
    return replyFor(inv.requestId);
  }

  async function snapshot(sessionId: string) {
    const snap = request('session.snapshot', { sessionId });
    await host.handle(snap);
    const reply = replyFor(snap.requestId);
    if (!reply.ok) throw new Error(reply.error.message);
    return reply.result;
  }

  const eventFrames = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  const turnsEnded = (count: number) =>
    waitFor(() => (controllers('turn.ended').length >= count ? true : undefined), `turn ${count} to end`);

  /**
   * Each step the model answered: the tokens the server counted for it (the prompt and the reply; the fake model
   * does not think) and the context count in the frame sent straight after the `assistant` event, if that frame is
   * a status frame.
   */
  function steps(): { measured: number; told: number | undefined }[] {
    const sent = eventFrames();
    return sent.flatMap((f, i) => {
      if (f.event?.type !== 'assistant') return [];
      const next = sent[i + 1]?.controller;
      return [
        {
          measured: f.event.stats.promptTokens + f.event.stats.evalTokens,
          told: next?.kind === 'status.changed' ? next.contextUsed : undefined,
        },
      ];
    });
  }

  /** The frames that say something about the context, in the order they were sent. */
  const contextLine = () =>
    eventFrames().flatMap((f) => {
      if (f.controller?.kind === 'status.changed')
        return [`status ${f.controller.model} ${f.controller.contextUsed}/${f.controller.contextLimit}`];
      const kind = f.event?.type ?? f.controller?.kind ?? '';
      return ['request', 'assistant', 'escalated', 'compacted', 'turn.started', 'turn.ended'].includes(kind)
        ? [kind]
        : [];
    });

  it("session.open says the model's window and where compaction starts, with nothing used yet", async () => {
    host = hostWith(WINDOWS);
    expect(await openSession(projectDir(), { mode: 'chat' })).toMatchObject({
      contextUsed: 0,
      contextLimit: WINDOWS.default,
      contextCompactAt: COMPACT_AT.default,
    });
  });

  it('opens on a model with its own [context] entry at that window', async () => {
    host = hostWith(WINDOWS);
    expect(await openSession(projectDir(), { mode: 'chat', model: 'big' })).toMatchObject({
      contextLimit: WINDOWS.big,
      contextCompactAt: COMPACT_AT.big,
    });
  });

  it('tells the client the new window when /model moves the conversation to a model with another', async () => {
    host = hostWith(WINDOWS);
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    expect(await invoke(sessionId, '/model big')).toMatchObject({ ok: true });
    const changes = controllers('status.changed');
    // Once: the command's own status frame carries the window, so nothing follows it.
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ model: 'big', contextLimit: WINDOWS.big, contextCompactAt: COMPACT_AT.big });
  });

  it('follows /heavy to the heavy model and back', async () => {
    host = new SessionHost({
      config: { ...testConfig(), context: WINDOWS, models: { ...testConfig().models, heavy: 'big' } },
      send: (f) => frames.push(f),
      offeredModels: async () => ({ ids: OFFERED }),
    });
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    await invoke(sessionId, '/heavy on');
    expect(controllers('status.changed').at(-1)).toMatchObject({ model: 'big', contextLimit: WINDOWS.big });
    await invoke(sessionId, '/heavy off');
    expect(controllers('status.changed').at(-1)).toMatchObject({ model: 'small', contextLimit: WINDOWS.default });
  });

  it('leaves the window out, in the reply and in status frames, when [context] is not a whole number above zero', async () => {
    for (const unknown of [0, 4096.5, -1]) {
      frames = [];
      host = hostWith({ default: unknown });
      const opened = await openSession(projectDir(), { mode: 'chat' });
      expect(opened, String(unknown)).toMatchObject({ contextUsed: 0 });
      expect(opened).not.toHaveProperty('contextLimit');
      expect(opened).not.toHaveProperty('contextCompactAt');
      await invoke(opened.sessionId, '/model big');
      const [changed] = controllers('status.changed');
      expect(changed).toMatchObject({ model: 'big', contextUsed: 0 });
      expect(changed).not.toHaveProperty('contextLimit');
      expect(changed).not.toHaveProperty('contextCompactAt');
      await host.closeAll();
    }
  });

  /** The count in the status frame that titles a new conversation as its first turn starts: nothing is in it yet. */
  const TITLED = 0;

  it('a snapshot says what the conversation holds after a turn, as the engine counts it', async () => {
    host = hostWith(WINDOWS);
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'A covey is a small flock.' }];
    await submit(sessionId, 'What is a covey?');
    await waitForController('turn.ended');
    const snap = await snapshot(sessionId);
    expect(snap).toMatchObject({ contextLimit: WINDOWS.default, contextCompactAt: COMPACT_AT.default });
    // The same number the turn's status frame carried: what the server counted for the prompt and the reply.
    const [step] = steps();
    expect(step.measured).toBeGreaterThan(0);
    expect(snap.contextUsed).toBe(step.measured);
    expect(controllers('status.changed').map((c) => c.contextUsed)).toEqual([TITLED, step.measured]);
  });

  it('tells the client the measured count after every step of a tool turn, never the estimate a request went out with', async () => {
    host = hostWith(WINDOWS);
    const cwd = codeProject();
    writeFileSync(join(cwd, 'a.txt'), 'lorem ipsum dolor sit amet\n'.repeat(200));
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    const read = call('read_file', { path: 'a.txt' });
    fake.script = [read, read, read, read, { content: 'All read. '.repeat(100) }];
    await submit(sessionId, 'read a.txt four times');
    await waitForController('turn.ended');

    const answered = steps();
    expect(answered).toHaveLength(5);
    // Straight after each reply, in a status frame: the count the terminal's status line is drawn from.
    for (const step of answered) expect(step.told).toBe(step.measured);
    // Those are the only status frames after the title's, so nothing a `request` event estimated was sent as the count.
    expect(controllers('status.changed').map((c) => c.contextUsed)).toEqual([
      TITLED,
      ...answered.map((step) => step.measured),
    ]);
    const estimates = eventFrames().flatMap((f) => (f.event?.type === 'request' ? [f.event.promptTokens] : []));
    expect(estimates).toHaveLength(5);
    for (const told of controllers('status.changed')) expect(estimates).not.toContain(told.contextUsed);
    expect((await snapshot(sessionId)).contextUsed).toBe(answered.at(-1)?.measured);
  });

  /** Answers the engine's summary request with pinned facts, as a model does; every other request takes the script. */
  function answerCompaction() {
    fake.responder = (r) =>
      r.messages.at(-1)?.content.startsWith('[compaction]')
        ? {
            content: JSON.stringify({
              task: 'look at big.txt',
              constraints: [],
              decisions: [],
              files: [],
              progress: 'read',
            }),
          }
        : undefined;
  }

  it('tells the client the smaller count after /compact, and nothing after a command that leaves it alone', async () => {
    // A real summary on the fake model: a small window, so two short turns are worth compacting.
    host = hostWith({ default: 6700 }, { watchdog: { ...DEFAULTS.watchdog, requestSec: 0, maxTokens: 1000 } });
    const cwd = projectDir();
    writeFileSync(join(cwd, 'big.txt'), 'lorem ipsum dolor sit amet '.repeat(120));
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    fake.script = [call('read_file', { path: 'big.txt' }), { content: 'It is filler.' }];
    await submit(sessionId, 'look at big.txt');
    await turnsEnded(1);
    fake.script = [{ content: 'Yes.' }];
    await submit(sessionId, 'sure?');
    await turnsEnded(2);
    const before = (await snapshot(sessionId)).contextUsed as number;
    const told = controllers('status.changed').length;

    await invoke(sessionId, '/help');
    expect(controllers('status.changed')).toHaveLength(told);

    answerCompaction();
    expect(await invoke(sessionId, '/compact')).toMatchObject({ ok: true });
    // One frame as the command starts (busy), and one as it ends, with the new count.
    const changes = controllers('status.changed');
    expect(changes).toHaveLength(told + 2);
    const after = (await snapshot(sessionId)).contextUsed as number;
    expect(changes.at(-2)).toMatchObject({ busy: true, contextUsed: before });
    expect(changes.at(-1)).toMatchObject({ model: 'small', contextUsed: after, contextLimit: 6700, busy: false });
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThan(before);
  });

  it('a compaction during a turn reaches a stdio client whole: every frame decodes, and the count follows', async () => {
    // A real summary in the middle of a turn, on the fake model: a small window that one read fills past the trigger.
    const config: Config = {
      ...testConfig(),
      context: { default: 8000 },
      watchdog: { ...DEFAULTS.watchdog, requestSec: 0, maxTokens: 1000 },
      compaction: { trigger: 0.5, target: 0.3, cooldownSteps: 3 },
    };
    // What `quail desktop-helper` does with a frame: the transport checks it against the protocol before writing.
    const wire = new PassThrough();
    const written: string[] = [];
    wire.on('data', (chunk) => written.push(String(chunk)));
    const refused: string[] = [];
    const transport = new FrameTransport({
      input: new PassThrough(),
      output: wire,
      onFrame: () => {},
      onError: (e) => refused.push(`${e.code}: ${e.message}`),
      onClose: () => {},
    });
    host = new SessionHost({
      config,
      send: (f) => {
        frames.push(f);
        transport.send(f);
      },
      offeredModels: async () => ({ ids: OFFERED }),
    });
    const cwd = projectDir();
    writeFileSync(join(cwd, 'big.txt'), 'lorem ipsum dolor sit amet '.repeat(300));
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    answerCompaction();
    const grep = (pattern: string) => call('grep', { pattern });
    fake.script = [
      call('read_file', { path: 'big.txt' }),
      grep('lorem'),
      grep('ipsum'),
      grep('dolor'),
      grep('amet'),
      { content: 'done' },
    ];
    await submit(sessionId, 'look at big.txt');
    await waitForController('turn.ended');

    const sent = eventFrames();
    const compacted = sent.flatMap((f) => (f.event?.type === 'compacted' ? [f.event] : []));
    expect(sent.filter((f) => f.event?.type === 'compacting')).toHaveLength(compacted.length);
    expect(compacted.length).toBeGreaterThan(0);
    // How full the usable context was, as a share: past the trigger, and not a count of tokens.
    for (const event of compacted) {
      expect(event.before).toBeGreaterThan(config.compaction.trigger);
      expect(event.before).toBeLessThan(3);
    }
    // Every frame is valid protocol, so the transport wrote each one: the client hears the compaction finish.
    for (const f of frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f).slice(0, 300)).toBe(true);
    expect(refused).toEqual([]);
    const lines = written.join('').split('\n').filter(Boolean);
    expect(lines).toHaveLength(frames.length);
    expect(lines.filter((l) => l.includes('"type":"compacted"'))).toHaveLength(compacted.length);
    // The transcript a client folds from those frames says the summary is done, with the share it was given.
    const transcript = replay(sent.map((f) => ({ ...f }) as ReplayFrame));
    const rows = transcript.blocks.filter((b) => b.kind === 'compaction');
    expect(rows.map((b) => [b.state, b.before])).toEqual(compacted.map((event) => ['done', event.before]));
    // And the status frame straight after it carries the engine's new count for what the summary left. That count
    // is an estimate until the next reply is measured, and it holds the tool output the last measure had not seen.
    const at = sent.findIndex((f) => f.event?.type === 'compacted');
    const before = [...sent.slice(0, at)].reverse().find((f) => f.controller?.kind === 'status.changed')?.controller;
    const after = sent[at + 1]?.controller;
    if (before?.kind !== 'status.changed' || after?.kind !== 'status.changed') throw new Error('no status frames');
    expect(after.contextUsed).toBeGreaterThan(0);
    expect(after.contextUsed).not.toBe(before.contextUsed);
    expect((await snapshot(sessionId)).contextUsed).toBe(steps().at(-1)?.measured);
  });

  it('says nothing is used once /clear has emptied the conversation', async () => {
    host = hostWith(WINDOWS);
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'A covey is a small flock.' }];
    await submit(sessionId, 'What is a covey?');
    await waitForController('turn.ended');
    await invoke(sessionId, '/clear');
    expect(controllers('status.changed').at(-1)).toMatchObject({ contextUsed: 0, contextLimit: WINDOWS.default });
  });

  it('follows a turn handed to the heavy model, and back when the turn ends', async () => {
    // The real hand-over: two tool calls fail on the first model, so the turn moves to the heavy one for its last step.
    host = hostWith(WINDOWS, {
      escalateAfter: 2,
      escalation: 'handover',
      models: { ...testConfig().models, heavy: 'big' },
    });
    const { sessionId } = await openSession(projectDir(), { mode: 'code' });
    fake.script = [
      call('read_file', { path: 'missing1.txt' }),
      call('read_file', { path: 'missing2.txt' }),
      { content: 'Neither file exists.' },
    ];
    await submit(sessionId, 'look around');
    await waitForController('turn.ended');
    // The fake server counts in the order it was asked: the last step is the heavy model's.
    expect(fake.requests.map((r) => r.model)).toEqual(['small', 'small', 'big']);

    const [first, second, third] = steps().map((step) => step.measured);
    // The heavy model's window arrives before the request that goes to it, with the count the conversation had
    // then; the count the heavy model measured after its reply; and the first model's window once the turn is over.
    expect(contextLine()).toEqual([
      'turn.started',
      `status small ${TITLED}/${WINDOWS.default}`,
      'request',
      'assistant',
      `status small ${first}/${WINDOWS.default}`,
      'request',
      'assistant',
      `status small ${second}/${WINDOWS.default}`,
      'escalated',
      `status big ${second}/${WINDOWS.big}`,
      'request',
      'assistant',
      `status big ${third}/${WINDOWS.big}`,
      'turn.ended',
      `status small ${third}/${WINDOWS.default}`,
    ]);
    const onBig = controllers('status.changed').filter((c) => c.model === 'big');
    for (const c of onBig) expect(c.contextCompactAt).toBe(COMPACT_AT.big);
    expect(await snapshot(sessionId)).toMatchObject({
      model: 'small',
      contextUsed: third,
      contextLimit: WINDOWS.default,
      contextCompactAt: COMPACT_AT.default,
    });
  });

  it('names the first model again before it answers when the heavy one sends nothing (#474)', async () => {
    host = hostWith(WINDOWS, {
      escalateAfter: 2,
      escalation: 'handover',
      models: { ...testConfig().models, heavy: 'big' },
    });
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: '' }, { content: '' }, { content: 'Hello.' }];
    await submit(sessionId, 'Say hello.');
    await waitForController('turn.ended');
    expect(fake.requests.map((r) => r.model)).toEqual(['small', 'big', 'small']);
    const line = contextLine();
    const last = line.lastIndexOf('request');
    expect(line.slice(0, last).findLast((l) => l.startsWith('status'))).toMatch(/^status big /);
    expect(line[last + 1]).toMatch(/^status small /);
  });

  it('/retry cuts the count to nothing, then says what the second attempt measured', async () => {
    host = hostWith(WINDOWS);
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'A covey is a small flock. '.repeat(40) }, { content: 'A small flock.' }];
    await submit(sessionId, 'What is a covey?');
    await turnsEnded(1);
    const [firstTry] = steps();
    expect(await invoke(sessionId, '/retry')).toMatchObject({ ok: true });
    await turnsEnded(2);
    const [, secondTry] = steps();
    // As the terminal's status line: 0% once the reply is cut away, until the next reply is measured. The frames that
    // say /retry holds the conversation, for its files, after the transcript is drawn again and then for its message,
    // carry the count as it is then.
    expect(controllers('status.changed').map((c) => [c.contextUsed, c.busy])).toEqual([
      [TITLED, undefined],
      [firstTry.measured, undefined],
      [firstTry.measured, true],
      [0, true],
      [0, true],
      [0, undefined],
      [secondTry.measured, undefined],
    ]);
    expect((await snapshot(sessionId)).contextUsed).toBe(secondTry.measured);
  });

  it('/rewind cuts the count to nothing when it trims the conversation', async () => {
    host = hostWith(WINDOWS, { checkpoints: true });
    const cwd = codeProject();
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    fake.script = [{ content: 'It says v1.' }];
    await submit(sessionId, 'What does a.txt say?');
    await turnsEnded(1);
    const [step] = steps();
    expect((await snapshot(sessionId)).contextUsed).toBe(step.measured);

    const rewind = request('command.invoke', { sessionId, line: '/rewind' });
    const done = host.handle(rewind);
    const asked = await waitFor(() => controllers('prompt.requested')[0], 'the list of checkpoints');
    await host.handle(request('prompt.answer', { sessionId, promptId: asked.promptId, value: asked.items[0].value }));
    await done;
    expect(replyFor(rewind.requestId)).toMatchObject({ ok: true });
    // The third frame says /rewind is holding the conversation while the files go back, the fourth that it still is once
    // the transcript is drawn again, and the last that it is done.
    const statuses = controllers('status.changed');
    expect(statuses.map((c) => c.contextUsed)).toEqual([TITLED, step.measured, step.measured, 0, 0]);
    expect(statuses.slice(-3).map((c) => c.busy)).toEqual([true, true, false]);
    expect((await snapshot(sessionId)).contextUsed).toBe(0);
  });

  it('a resumed conversation says how full it was when it was saved, as the terminal does', async () => {
    host = hostWith(WINDOWS);
    const cwd = projectDir();
    const { sessionId } = await openSession(cwd, { mode: 'chat' });
    fake.script = [{ content: 'A covey is a small flock. '.repeat(40) }, { content: 'About a dozen.' }];
    await submit(sessionId, 'What is a covey?');
    await turnsEnded(1);
    const [before] = steps();
    await host.handle(request('session.close', { sessionId }));

    frames = [];
    host = hostWith(WINDOWS);
    // The last measurement is saved with the conversation, so one that was nearly full is compacted before it is sent.
    expect(await openSession(cwd, { resume: sessionId })).toMatchObject({
      contextUsed: before.measured,
      contextLimit: WINDOWS.default,
      contextCompactAt: COMPACT_AT.default,
    });
    await submit(sessionId, 'How many birds?');
    // The replayed conversation carries the first turn's end; this is the second.
    await turnsEnded(2);
    const [after] = steps();
    // The first reply's count holds the whole saved conversation, not only the new turn.
    expect(after.told).toBe(after.measured);
    expect(after.measured).toBeGreaterThan(before.measured);
  });

  it('every frame it sends about the context decodes', async () => {
    host = hostWith(WINDOWS);
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    await invoke(sessionId, '/model big');
    for (const f of frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);
  });
});

describe('session host: MCP prompts', () => {
  beforeAll(async () => {
    const fakeMcp = { command: process.execPath, args: [join(__dirname, 'fixtures', 'fake-mcp.mjs')] };
    await startMcp({ ...testConfig(), mcp: { servers: { fake: fakeMcp } } }, 5000);
  });
  afterAll(() => stopMcp());

  it('runs /<server>:<prompt> from command.invoke as a turn with the fetched prompt', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'Hello, bob.' }];
    const inv = request('command.invoke', { sessionId, line: '/fake:greet bob' });
    await host.handle(inv);
    expect(replyFor(inv.requestId)).toMatchObject({ ok: true, result: { ran: true, turn: true } });
    const started = (await waitForController('turn.started')) as { input: string };
    expect(started.input).toBe('/fake:greet bob');
    await waitForController('turn.ended');
    expect(fake.requests[0].messages.at(-1)?.content).toContain('Say hello to bob.');
  });

  it('starts no turn in a conversation that was closed while the prompt was fetched', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    const inv = request('command.invoke', { sessionId, line: '/fake:greet bob' });
    const typed = host.handle(inv);
    await host.handle(request('session.close', { sessionId }));
    await typed;
    // It waits there as it was typed, and its page is told that the conversation has it.
    expect(replyFor(inv.requestId)).toMatchObject({ ok: true, result: { ran: true, turn: true } });
    expect(controllers('turn.started')).toEqual([]);
  });

  it('answers a missing argument with the usage line and starts no turn', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    const inv = request('command.invoke', { sessionId, line: '/fake:greet' });
    await host.handle(inv);
    const reply = replyFor(inv.requestId);
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid' } });
    if (!reply.ok) expect(reply.error.message).toContain('Usage: /fake:greet <name> [style]');
    expect(controllers('turn.started')).toEqual([]);
  });

  it("lists the servers' prompts in command.list's own list", async () => {
    const list = request('command.list', {});
    await host.handle(list);
    const reply = replyFor(list.requestId);
    if (!reply.ok) throw new Error(reply.error.message);
    expect(reply.result.own).toContainEqual(expect.objectContaining({ name: '/fake:greet', source: 'mcp' }));
  });
});

describe("session host: the owner's skills and commands (protocol 1.16)", () => {
  /** Writes `<dir>/<name>/SKILL.md` with that name and description. */
  function writeSkill(dir: string, name: string, description: string): void {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nDo it.\n`);
  }

  let project: string;
  beforeEach(() => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-desktop-own-')));
    writeSkill(skillsDir(), 'demo', 'A user skill.');
    project = projectDir();
    writeSkill(join(project, '.quail', 'skills'), 'proj', 'A project skill.');
  });
  afterEach(() => vi.unstubAllEnvs());

  async function commandList(params: { sessionId?: string }) {
    const list = request('command.list', params);
    await host.handle(list);
    return replyFor(list.requestId);
  }

  const ownNames = (reply: ReplyFrame) => (reply.ok ? (reply.result.own as { name: string }[]).map((c) => c.name) : []);

  it("keeps the built-ins as they were and adds the user's skills, without a conversation", async () => {
    const reply = await commandList({});
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    expect((reply.result.commands as { name: string }[]).map((c) => c.name)).toEqual(
      COMMAND_DESCRIPTORS.map((d) => d.name),
    );
    expect(reply.result.own).toEqual([{ name: '/demo', help: 'A user skill.', source: 'skill', needsWords: false }]);
  });

  it("adds a trusted project's skills for the conversation's id, and refuses another id", async () => {
    trustProject(project);
    const { sessionId } = await openSession(project, { mode: 'chat' });
    expect(ownNames(await commandList({ sessionId }))).toEqual(['/demo', '/proj']);
    expect(ownNames(await commandList({}))).toEqual(['/demo']);
    const other = await commandList({ sessionId: 'no-such-session' });
    expect(other).toMatchObject({ ok: false, error: { code: 'notFound' } });
  });

  it('leaves out an untrusted project skill, and says it waits for /trust when typed', async () => {
    const { sessionId } = await openSession(project, { mode: 'chat' });
    expect(ownNames(await commandList({ sessionId }))).toEqual(['/demo']);
    const inv = request('command.invoke', { sessionId, line: '/proj' });
    await host.handle(inv);
    const reply = replyFor(inv.requestId);
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid' } });
    if (!reply.ok) {
      expect(reply.error.message).toContain("isn't trusted as it is now");
      expect(reply.error.message).not.toContain('Unknown command');
    }
  });

  it('/help lists the skills the way the terminal does', async () => {
    const { sessionId } = await openSession(project, { mode: 'chat' });
    const inv = request('command.invoke', { sessionId, line: '/help' });
    await host.handle(inv);
    expect(replyFor(inv.requestId)).toMatchObject({ ok: true });
    const output = controllers('command.output').map((c) => String(c.markdown));
    expect(output.join('\n')).toContain('`/demo` — A user skill. (skill)');
  });

  it("/help marks a project's command (project), as the terminal does, even before the project is trusted", async () => {
    mkdirSync(join(project, '.quail', 'commands'), { recursive: true });
    writeFileSync(join(project, '.quail', 'commands', 'ship.md'), '---\ndescription: Ship it.\n---\nShip it now.\n');
    const { sessionId } = await openSession(project, { mode: 'chat' });
    const inv = request('command.invoke', { sessionId, line: '/help' });
    await host.handle(inv);
    const output = controllers('command.output').map((c) => String(c.markdown));
    expect(output.join('\n')).toContain('`/ship` — Ship it. (project)');
  });
});

describe('which queued message queue.recall takes', () => {
  it('is the newest when none is named', () => {
    expect(queuedAt(['a', 'b'])).toBe(1);
    expect(queuedAt([])).toBeUndefined();
  });

  it('is the one named, where it went: at its place, or before it once messages ahead of it have gone to quail', () => {
    expect(queuedAt(['a', 'b', 'c'], { index: 1, text: 'b' })).toBe(1);
    expect(queuedAt(['b', 'c'], { index: 1, text: 'b' })).toBe(0);
    expect(queuedAt(['c'], { index: 2, text: 'c' })).toBe(0);
    // The same words twice: the nearest at or before the place, never a later one.
    expect(queuedAt(['x', 'y', 'x'], { index: 1, text: 'x' })).toBe(0);
  });

  it('is none once the message named is no longer queued, never another in its place', () => {
    expect(queuedAt(['c'], { index: 0, text: 'b' })).toBeUndefined();
    expect(queuedAt(['a', 'c'], { index: 1, text: 'b' })).toBeUndefined();
    expect(queuedAt([], { index: 0, text: 'b' })).toBeUndefined();
    expect(queuedAt(['a'], { index: 3, text: 'b' })).toBeUndefined();
  });
});

describe('session.diff', () => {
  const withCheckpoints = () =>
    new SessionHost({
      config: { ...testConfig(), checkpoints: true },
      send: (f) => frames.push(f),
      offeredModels: async () => ({ ids: OFFERED }),
    });

  async function diff(sessionId: string, scope: 'session' | 'turn') {
    const req = request('session.diff', { sessionId, scope });
    await host.handle(req);
    return replyFor(req.requestId);
  }

  it('shows what a code session changed, this session and in the last turn', async () => {
    host = withCheckpoints();
    const { sessionId } = await openSession(codeProject(), { mode: 'code' });
    editScript();
    await submit(sessionId, 'change it');
    const [approval] = await waitForApprovals(1);
    // Mid-turn it answers rather than waiting: nothing has changed yet.
    expect(await diff(sessionId, 'session')).toEqual(
      expect.objectContaining({ ok: true, result: { heading: 'No changes this session', patch: '' } }),
    );
    await answer(sessionId, approval.decisionId, 'yes');
    await waitForController('turn.ended');

    const session = await diff(sessionId, 'session');
    expect(session.ok).toBe(true);
    if (!session.ok) return;
    const result = session.result as { heading: string; patch: string; truncated?: true };
    expect(result.heading).toBe('Changes this session');
    expect(result.patch).toContain('-v1');
    expect(result.patch).toContain('+v2');
    expect(result.truncated).toBeUndefined();
    const turn = await diff(sessionId, 'turn');
    expect(turn.ok && (turn.result as { heading: string }).heading).toBe('Changes since the start of “change it”');
  });

  it('says there is nothing to compare against before the first turn outside a git repository', async () => {
    host = withCheckpoints();
    const { sessionId } = await openSession(codeProject(), { mode: 'code' });
    expect(await diff(sessionId, 'session')).toMatchObject({
      ok: true,
      result: { heading: 'Nothing to compare against: no checkpoints yet and this is not a git repository', patch: '' },
    });
  });

  it('answers notFound for a conversation that is not open', async () => {
    expect(await diff('nope', 'session')).toMatchObject({ ok: false, error: { code: 'notFound' } });
  });

  it('cuts a patch too big for one frame after the last whole file that fits, and says so', () => {
    const file = (i: number) =>
      [`diff --git a/f${i}.txt b/f${i}.txt`, '@@ -1 +1 @@', `+${'say "hi"\t'.repeat(400)}`, ''].join('\n');
    const patch = Array.from({ length: 400 }, (_, i) => file(i)).join('');
    const reply = diffReply({ heading: 'Changes this session', patch });
    expect(reply.truncated).toBe(true);
    expect(patch.startsWith(reply.patch)).toBe(true);
    expect(reply.patch.endsWith('\n')).toBe(true);
    expect(patch.slice(reply.patch.length).startsWith('diff --git ')).toBe(true);
    const frame = { kind: 'reply', requestId: 'r'.repeat(64), ok: true, result: reply };
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    // Most of the frame is used: the cut is not far short of the limit.
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeGreaterThan(MAX_FRAME_BYTES * 0.9);
  });

  it('leaves a patch that fits as it is', () => {
    expect(diffReply({ heading: 'Changes this session', patch: 'diff --git a/a b/a\n' })).toEqual({
      heading: 'Changes this session',
      patch: 'diff --git a/a b/a\n',
    });
  });
});

describe('session.context', () => {
  async function context(sessionId: string) {
    const req = request('session.context', { sessionId });
    await host.handle(req);
    return replyFor(req.requestId);
  }

  it('says where the context goes, by name and count, adding up to what the server measured', async () => {
    const { sessionId } = await openSession(mkdtempSync(join(tmpdir(), 'quail-context-')));
    fake.script = [{ content: 'A secret-sounding answer.' }];
    await submit(sessionId, 'my own words');
    await waitForController('turn.ended');
    const reply = await context(sessionId);
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    const b = reply.result as ContextBreakdown;
    expect(b.measured).toBe(true);
    expect(b.used).toBeGreaterThan(0);
    expect(b.categories.reduce((a, c) => a + c.tokens, 0)).toBe(b.used);
    // What was said stays out of it.
    expect(JSON.stringify(b)).not.toMatch(/my own words|secret-sounding/);
  });

  it('answers notFound for a conversation that is not open', async () => {
    expect(await context('nope')).toMatchObject({ ok: false, error: { code: 'notFound' } });
  });

  it('refuses when the context setting gives no budget to share out', async () => {
    const { sessionId } = await openSession(mkdtempSync(join(tmpdir(), 'quail-context-')));
    const budget = vi.spyOn(Session.prototype, 'contextBudget', 'get').mockReturnValue(Number.NaN);
    const reply = await context(sessionId);
    budget.mockRestore();
    expect(reply).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(JSON.stringify(reply)).toContain('[context]');
  });

  it('/context through the stdio helper, whose app has no popover, still prints the report', async () => {
    const { sessionId } = await openSession(mkdtempSync(join(tmpdir(), 'quail-context-')));
    await host.handle(request('command.invoke', { sessionId, line: '/context' }));
    const out = frames.find((f) => f.kind === 'event' && f.controller?.kind === 'command.output');
    expect(JSON.stringify(out)).toContain('usable tokens');
  });
});

describe('session host: /clear in a client keeps the conversation open (#213, #215)', () => {
  async function invoke(sessionId: string, line: string) {
    const inv = request('command.invoke', { sessionId, line });
    await host.handle(inv);
    return replyFor(inv.requestId);
  }

  const turnsEnded = (count: number) =>
    waitFor(() => (controllers('turn.ended').length >= count ? true : undefined), `turn ${count} to end`);

  /** What the model was sent on its `n`th request, as the user's messages (the <context> block stripped). */
  const userTexts = (n: number) =>
    (fake.requests[n] as { messages: { role: string; content: string }[] }).messages
      .filter((m) => m.role === 'user')
      .map((m) => stripContext(m.content));

  it('runs the next message on the same session id, with only the new message in the request', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'A covey is a small flock.' }, { content: 'Hello.' }];
    await submit(sessionId, 'What is a covey?');
    await turnsEnded(1);

    expect(await invoke(sessionId, '/clear')).toMatchObject({ ok: true, result: { ran: true } });
    expect(controllers('transcript.reset')).toHaveLength(1);
    const again = await submit(sessionId, 'Say hello.');
    expect(again).toMatchObject({ ok: true });
    await turnsEnded(2);

    expect(userTexts(1)).toEqual(['Say hello.']);
    expect(fake.requests[1].messages.map((m: { content: string }) => m.content).join('\n')).not.toContain('covey');
  });

  it('keeps the cleared conversation in the sessions list under another id, and the live id holds only the new turn', async () => {
    const cwd = projectDir();
    const { sessionId } = await openSession(cwd, { mode: 'chat' });
    fake.script = [{ content: 'A covey is a small flock.' }, { content: 'Hello.' }];
    await submit(sessionId, 'What is a covey?');
    await turnsEnded(1);
    const before = store.loadSessionById(sessionId);
    expect(before?.messages.length).toBeGreaterThan(0);

    await invoke(sessionId, '/clear');
    // Nothing has been said since, so the live conversation has no row yet.
    expect(store.hasSession(sessionId)).toBe(false);
    const archived = store.listSessions('chat', 100).find((s) => s.cwd === cwd);
    expect(archived).toBeDefined();
    expect(archived?.id).not.toBe(sessionId);
    expect(store.loadSessionById(archived?.id ?? '')?.messages).toEqual(before?.messages);
    expect(archived?.title).toBe(before?.title);

    await submit(sessionId, 'Say hello.');
    await turnsEnded(2);
    const live = store.loadSessionById(sessionId);
    expect(live?.messages.filter((m) => m.role === 'user')).toHaveLength(1);
    expect(JSON.stringify(live?.messages)).not.toContain('covey');
    // The old conversation is untouched by the new one's saves.
    expect(store.loadSessionById(archived?.id ?? '')?.messages).toEqual(before?.messages);

    // Closed and opened again by its id, the live conversation holds only what was said after /clear.
    await host.closeAll();
    host = newHost();
    await openSession(cwd, { resume: sessionId });
    const snap = request('session.snapshot', { sessionId });
    await host.handle(snap);
    expect(replyFor(snap.requestId)).toMatchObject({ ok: true });
    const resumed = store.loadSessionById(sessionId);
    expect(resumed?.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('sends every client a blank status: no title, and an empty context', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'A covey is a small flock.' }];
    await submit(sessionId, 'What is a covey?');
    await turnsEnded(1);
    expect(controllers('status.changed').at(-1)?.title).toBe('What is a covey?');
    await invoke(sessionId, '/clear');
    // An empty title says the conversation has none yet; leaving it out would keep the cleared one on a page.
    expect(controllers('status.changed').at(-1)).toMatchObject({ title: '', contextUsed: 0 });
    const snap = request('session.snapshot', { sessionId });
    await host.handle(snap);
    const reply = replyFor(snap.requestId);
    expect(reply.ok && reply.result).toMatchObject({ title: null, contextUsed: 0 });
  });

  it('/undo after /clear does not revert an edit of the cleared conversation', async () => {
    const cwd = codeProject();
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    await setAuto(sessionId, true);
    editScript();
    await submit(sessionId, 'change it');
    await turnsEnded(1);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v2\n');

    await invoke(sessionId, '/clear');
    expect(await invoke(sessionId, '/undo')).toMatchObject({ ok: true });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v2\n');
    expect(
      frames.some((f) => f.kind === 'event' && f.event?.type === 'notice' && f.event.text === 'Nothing to undo'),
    ).toBe(true);

    // An edit made after /clear is still undone.
    fake.script = [call('edit_file', { path: 'a.txt', old_string: 'v2', new_string: 'v3' }), { content: 'done' }];
    await submit(sessionId, 'change it again');
    await turnsEnded(2);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v3\n');
    await invoke(sessionId, '/undo');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v2\n');
  });

  it('/undo in a conversation reopened after /clear reverts its newest edit, not one from before the clear', async () => {
    const cwd = codeProject();
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    await setAuto(sessionId, true);
    editScript();
    await submit(sessionId, 'change it');
    await turnsEnded(1);
    await invoke(sessionId, '/clear');
    fake.script = [call('edit_file', { path: 'a.txt', old_string: 'v2', new_string: 'v3' }), { content: 'done' }];
    await submit(sessionId, 'change it again');
    await turnsEnded(2);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v3\n');

    // The same process opens the saved conversation again, as the hub does after an idle close.
    await host.closeAll();
    host = newHost();
    await openSession(cwd, { resume: sessionId });
    await invoke(sessionId, '/undo');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v2\n');
  });

  it('/rewind after /clear lists only the new conversation, and the saved row holds only its checkpoints', async () => {
    host = new SessionHost({
      config: { ...testConfig(), checkpoints: true },
      send: (f) => frames.push(f),
      offeredModels: async () => ({ ids: OFFERED }),
    });
    const cwd = codeProject();
    const { sessionId } = await openSession(cwd, { mode: 'code' });
    fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
    await submit(sessionId, 'first');
    await turnsEnded(1);
    await submit(sessionId, 'second');
    await turnsEnded(2);
    const cleared = store.loadCheckpoints(sessionId);
    expect(cleared).toHaveLength(2);

    await invoke(sessionId, '/clear');
    await submit(sessionId, 'third');
    await turnsEnded(3);
    expect(store.loadCheckpoints(sessionId).map((c) => c.label)).toEqual(['third']);

    const rewind = request('command.invoke', { sessionId, line: '/rewind' });
    const done = host.handle(rewind);
    const asked = await waitFor(() => controllers('prompt.requested')[0], 'the list of checkpoints');
    expect(asked.items.map((i) => i.label).join('\n')).toContain('third');
    expect(asked.items.map((i) => i.label).join('\n')).not.toContain('first');
    expect(asked.items.map((i) => i.label).join('\n')).not.toContain('second');
    await host.handle(request('prompt.answer', { sessionId, promptId: asked.promptId, value: null }));
    await done;

    // The cleared conversation kept its own checkpoints under its new id.
    const archived = store.listSessions('code', 100).find((s) => s.cwd === cwd && s.id !== sessionId);
    expect(store.loadCheckpoints(archived?.id ?? '')).toEqual(cleared);
  });

  it('runs a message after /clear on a conversation nobody had spoken in', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    expect(await invoke(sessionId, '/clear')).toMatchObject({ ok: true, result: { ran: true } });
    fake.script = [{ content: 'Hello.' }];
    expect(await submit(sessionId, 'hi')).toMatchObject({ ok: true });
    await turnsEnded(1);
    expect(store.hasSession(sessionId)).toBe(true);
  });
});
