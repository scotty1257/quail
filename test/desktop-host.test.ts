import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentEvent, type ApprovalRequest, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { projectEvent, SessionHost } from '../src/desktop/host';
import { decodeFrame, type Frame } from '../src/desktop/protocol/frames';
import type { Frame as ReplayFrame } from '../src/interaction/blocks';
import { COMMAND_DESCRIPTORS } from '../src/interaction/commands';
import { offeredModels } from '../src/interaction/modellist';
import { replay } from '../src/interaction/reduce';
import { startMcp, stopMcp } from '../src/mcp';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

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
    expect(ended).toEqual({ kind: 'turn.ended', turnId: 't1', outcome: 'done' });
    for (const f of frames) expect(decodeFrame(JSON.stringify(f)).ok).toBe(true);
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

  it('queues a message sent with queue while a turn runs, runs it next, and recall takes the newest back', async () => {
    const cwd = projectDir();
    const { sessionId } = await openSession(cwd, { mode: 'chat' });
    fake.script = [{ content: 'one two three four five', delayMs: 20 }, { content: 'second' }];
    await submit(sessionId, 'first');
    for (const text of ['next', 'later']) {
      const q = request('turn.submit', { sessionId, text, queue: true });
      await host.handle(q);
      expect(replyFor(q.requestId)).toMatchObject({ ok: true, result: { queued: true } });
    }
    const recall = request('queue.recall', { sessionId });
    await host.handle(recall);
    expect(replyFor(recall.requestId)).toMatchObject({ ok: true, result: { text: 'later' } });
    await waitFor(() => (controllers('turn.ended').length >= 2 ? true : undefined), 'the queued turn to end');
    expect(controllers('turn.started').map((c) => (c as { input: string }).input)).toEqual(['first', 'next']);
    expect(controllers('queue.updated').at(-1)).toEqual({ kind: 'queue.updated', items: [] });
  });

  describe('reading answers aloud (/say)', () => {
    /** A host that has voice.speak set as given and a speak that records instead of speaking. */
    function speakingHost(on: boolean, spoken: string[] | undefined): void {
      const config = testConfig();
      config.voice.speak = on;
      host = new SessionHost({
        config,
        send: (f) => frames.push(f),
        ...(spoken ? { speak: (markdown: string) => spoken.push(markdown) } : {}),
      });
    }

    it("speaks the turn's last answer when voice.speak is on", async () => {
      const spoken: string[] = [];
      speakingHost(true, spoken);
      fake.script = [{ content: 'Done.' }];
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      await submit(sessionId, 'hi');
      await waitForController('turn.ended');
      expect(spoken).toEqual(['Done.']);
    });

    it('speaks the last non-empty answer of a turn that used tools, not a later empty one', async () => {
      const spoken: string[] = [];
      speakingHost(true, spoken);
      const cwd = codeProject();
      editScript();
      const { sessionId } = await openSession(cwd, { mode: 'code' });
      await setAuto(sessionId, true);
      await submit(sessionId, 'change it');
      await waitForController('turn.ended');
      expect(spoken).toEqual(['done']);
    });

    it('does not speak when voice.speak is off', async () => {
      const spoken: string[] = [];
      speakingHost(false, spoken);
      fake.script = [{ content: 'Done.' }];
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      await submit(sessionId, 'hi');
      await waitForController('turn.ended');
      expect(spoken).toEqual([]);
    });

    it('does not speak when the turn is interrupted', async () => {
      const spoken: string[] = [];
      speakingHost(true, spoken);
      const cwd = codeProject();
      const { sessionId } = await openSession(cwd, { mode: 'code' });
      editScript();
      await submit(sessionId, 'change it');
      await waitForApprovals(1);
      await host.handle(request('turn.interrupt', { sessionId }));
      expect(await waitForController('turn.ended')).toMatchObject({ outcome: 'interrupted' });
      expect(spoken).toEqual([]);
    });

    it('does not speak when the turn fails', async () => {
      const spoken: string[] = [];
      speakingHost(true, spoken);
      fake.script = [{ error: { status: 500, message: 'the model gave up' } }];
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      await submit(sessionId, 'hi');
      expect(await waitForController('turn.ended')).toMatchObject({ outcome: 'error' });
      expect(spoken).toEqual([]);
    });

    it('runs the queued message next when speak throws, as a missing speaker would', async () => {
      const config = testConfig();
      config.voice.speak = true;
      host = new SessionHost({
        config,
        send: (f) => frames.push(f),
        speak: () => {
          throw new Error('say: command not found');
        },
      });
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      fake.script = [{ content: 'one two three four five', delayMs: 20 }, { content: 'second' }];
      await submit(sessionId, 'first');
      await host.handle(request('turn.submit', { sessionId, text: 'next', queue: true }));
      await waitFor(() => (controllers('turn.ended').length >= 2 ? true : undefined), 'the queued turn to end');
      expect(controllers('turn.ended').map((c) => c.outcome)).toEqual(['done', 'done']);
    });

    it('does not speak without a speak option (the cloud hub passes none)', async () => {
      speakingHost(true, undefined);
      fake.script = [{ content: 'Done.' }];
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      await submit(sessionId, 'hi');
      expect(await waitForController('turn.ended')).toMatchObject({ outcome: 'done' });
    });
  });

  it('passes images from turn.submit to the model with the message', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'A cat.' }];
    const sub = request('turn.submit', { sessionId, text: 'what is this?', images: ['aGVsbG8='] });
    await host.handle(sub);
    await waitForController('turn.ended');
    const sent = fake.requests[0] as { messages: { role: string; images?: string[] }[] };
    expect(sent.messages.filter((m) => m.role === 'user').at(-1)?.images).toEqual(['aGVsbG8=']);
  });

  it('tells the client the status changed when command.invoke runs /model <id>, so its model button follows', async () => {
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    const before = controllers('status.changed').length;
    const inv = request('command.invoke', { sessionId, line: '/model some-other-model' });
    await host.handle(inv);
    expect(replyFor(inv.requestId)).toMatchObject({ ok: true, result: { ran: true } });
    const changes = controllers('status.changed');
    expect(changes).toHaveLength(before + 1);
    expect(changes.at(-1)).toMatchObject({ mode: 'chat', model: 'some-other-model' });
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
    const started = (await waitForController('turn.started')) as { input: string };
    expect(started.input).toContain('BRIEFING DATA');
    await waitForController('turn.ended');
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
      message: store.damagedSessionText('host-cut-0000'),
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

describe('how full the context is', () => {
  /** A host whose `big` model has a quarter of the default window. */
  const hostWith = (context: Config['context']): SessionHost =>
    new SessionHost({
      config: { ...testConfig(), context },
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

  it('a snapshot says what the conversation holds after a turn, as the engine counts it', async () => {
    host = hostWith(WINDOWS);
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'A covey is a small flock.' }];
    await submit(sessionId, 'What is a covey?');
    await waitForController('turn.ended');
    const snap = await snapshot(sessionId);
    expect(snap).toMatchObject({ contextLimit: WINDOWS.default, contextCompactAt: COMPACT_AT.default });
    expect(snap.contextUsed).toBeGreaterThan(0);
    expect(Number.isInteger(snap.contextUsed)).toBe(true);
    // The turn itself adds no status frame: its requests carry the count as it grows.
    expect(controllers('status.changed')).toEqual([]);
  });

  it('tells the client the smaller count after /compact, and nothing after a command that leaves it alone', async () => {
    host = hostWith(WINDOWS);
    const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
    fake.script = [{ content: 'A covey is a small flock.' }];
    await submit(sessionId, 'What is a covey?');
    await waitForController('turn.ended');
    const before = (await snapshot(sessionId)).contextUsed as number;

    await invoke(sessionId, '/help');
    expect(controllers('status.changed')).toEqual([]);

    vi.spyOn(Session.prototype, 'compact').mockImplementation(async function (this: Session) {
      this.lastPromptTokens = 7;
      return 'compacted';
    });
    try {
      expect(await invoke(sessionId, '/compact')).toMatchObject({ ok: true });
    } finally {
      vi.restoreAllMocks();
    }
    const changes = controllers('status.changed');
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ model: 'small', contextUsed: 7, contextLimit: WINDOWS.default });
    expect(before).toBeGreaterThan(7);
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
    host = hostWith(WINDOWS);
    vi.spyOn(Session.prototype, 'run').mockImplementation(async function* (this: Session) {
      const from = this.model;
      this.model = 'big';
      yield { type: 'escalated', from, to: 'big', reason: 'two failed edits' } as AgentEvent;
      yield { type: 'request', promptTokens: 900, newTokens: 100 } as AgentEvent;
      this.model = from;
    });
    try {
      const { sessionId } = await openSession(projectDir(), { mode: 'chat' });
      await submit(sessionId, 'fix it');
      await waitForController('turn.ended');
    } finally {
      vi.restoreAllMocks();
    }
    const kinds = frames.flatMap((f) => (f.kind === 'event' ? [f.event?.type ?? f.controller?.kind] : []));
    // The heavy model's window arrives before the request that goes to it; the first model's after the turn's end.
    expect(kinds).toEqual(['turn.started', 'escalated', 'status.changed', 'request', 'turn.ended', 'status.changed']);
    const changes = controllers('status.changed');
    expect(changes[0]).toMatchObject({ model: 'big', contextLimit: WINDOWS.big, contextCompactAt: COMPACT_AT.big });
    expect(changes[1]).toMatchObject({ model: 'small', contextLimit: WINDOWS.default });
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
    expect(started.input).toBe('Say hello to bob.');
    await waitForController('turn.ended');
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
});
