import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Session as SessionStub } from '../src/agent/session';
import { SPOKEN_CONTEXT } from '../src/agent/spoken';
import { type Config, DEFAULTS } from '../src/config';
import { type FramePort, serveChannel } from '../src/engine/channel';
import { type ObservedEvent, SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import { DELETED_KEPT_MS, MAX_FRAME_BYTES, PROTOCOL } from '../src/engine/protocol/version';
import type { Frame as ReplayFrame } from '../src/interaction/blocks';
import { replay } from '../src/interaction/reduce';
import { createMcpHost, type McpHost } from '../src/mcp/host';
import { decodePart } from '../src/model3d/wire';
import { canSandbox } from '../src/sandbox';
import { trustProject } from '../src/settings';
import * as store from '../src/store/db';
import { activeRecords, addRecord } from '../src/store/memory';
import { FakeOllama, held } from './fake-ollama';
import { FakeViewer } from './fake-viewer';
import { noStandIns, standIn } from './fakes/performers';
import { NO_LOCAL_SERVER } from './helpers';
import { isRunInSandbox } from './own-sandbox';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;

const fake = new FakeOllama();
const TIMEOUT_MS = 15_000;
let root = '';
let hub: SessionHub;
let nextRequest = 0;

beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-hub-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
});
afterAll(() => fake.close());

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    local: NO_LOCAL_SERVER,
    models,
    memory: { capture: 'off', remote: '' },
  };
}

beforeEach(() => {
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-hub-root-')));
  hub = new SessionHub({ config: testConfig(), roots: [root] });
});
afterEach(async () => {
  await hub.closeAll();
});

/** A client of the hub: the frames it received, and its connection. */
function client(signIn?: string) {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) }, { signIn });
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  async function call(method: string, params: Record<string, unknown>): Promise<ReplyFrame> {
    nextRequest += 1;
    const frame = { kind: 'request', requestId: `r${nextRequest}`, method, params } as RequestFrame;
    await conn.handle(frame);
    const reply = frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === frame.requestId);
    if (!reply) throw new Error(`no reply for ${method}`);
    return reply;
  }
  async function result(method: string, params: Record<string, unknown>) {
    const reply = await call(method, params);
    if (!reply.ok) throw new Error(`${method}: ${reply.error.code} ${reply.error.message}`);
    return reply.result as Record<string, unknown>;
  }
  return { frames, conn, events, call, result };
}

async function waitFor<T>(pick: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const found = pick();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const controllerOf = (events: EventFrame[], kind: string) =>
  events.find((f) => f.controller?.kind === kind)?.controller as Record<string, unknown> | undefined;

/** The transcript blocks a client draws from the event frames it holds. */
const blocksOf = (events: EventFrame[]) =>
  replay(
    events.map(
      (f) => ({ seq: f.seq, ...(f.event ? { event: f.event } : { controller: f.controller }) }) as ReplayFrame,
    ),
  ).blocks.map((b) => ({ ...b, id: undefined }));

const slowReply = () => ({ content: 'one two three four five six seven eight', delayMs: 15 });

function projectDir() {
  const dir = join(root, `p${++nextRequest}`);
  mkdirSync(dir);
  return dir;
}

/** Scripts a code-mode turn whose edit of a.txt in `cwd` waits for the owner's approval, then replies "done". */
function scriptApprovalTurn(cwd: string): void {
  writeFileSync(join(cwd, 'a.txt'), 'v1\n');
  fake.script = [
    {
      tool_calls: [
        { function: { name: 'edit_file', arguments: { path: 'a.txt', old_string: 'v1', new_string: 'v2' } } },
      ],
    },
    { content: 'done' },
  ];
}

describe('the session hub', () => {
  it('refuses the voice methods when this machine has no whisper model or Qwen3-TTS voice (protocol 1.5)', async () => {
    const r = await client().call('voice.transcribe.start', {});
    expect(r.ok === false && r.error.code).toBe('unavailable');
  });

  it('ends a search its client typed over, and no other client’s', async () => {
    for (let i = 0; i < 40; i++)
      store.saveSession({ id: `trip-${i}`, mode: 'chat', model: 'small', title: 'Trip', cwd: root }, [
        { role: 'user', content: 'two nights in Lisbon' },
      ]);
    // The test's clock: every query takes a second, so each search makes way after each.
    let clock = 0;
    const timed = vi.spyOn(performance, 'now').mockImplementation(() => {
      clock += 1000;
      return clock;
    });
    const [a, b] = [client(), client()];
    const search = (c: typeof a, query: string) => c.call('sessions.list', { query });
    const [typedOver, others, listed, last] = await Promise.all([
      search(a, 'nights in'),
      search(b, 'nights in'),
      a.call('sessions.list', { limit: 5 }),
      search(a, 'nights in lisbon'),
    ]);
    timed.mockRestore();
    expect(typedOver).toMatchObject({ ok: false, error: { code: 'stale' } });
    for (const [reply, rows] of [
      [others, 40],
      [listed, 5],
      [last, 40],
    ] as const)
      expect(reply.ok && (reply.result as { sessions: unknown[] }).sessions).toHaveLength(rows);
  });

  it('a turn survives its client leaving', async () => {
    // An uninterrupted run, for comparison.
    fake.script = [slowReply()];
    const whole = client();
    const one = (await whole.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await whole.result('turn.submit', { sessionId: one, text: 'count' });
    await waitFor(() => controllerOf(whole.events(), 'turn.ended'), 'the first run to end');

    const { until, release } = held();
    fake.script = [{ first: 'one ', content: 'two three four five six seven eight', delayMs: 15, until }];
    const a = client();
    const opened = await a.result('session.open', { cwd: projectDir(), mode: 'chat' });
    const { sessionId, generation } = opened as { sessionId: string; generation: string };
    await a.result('turn.submit', { sessionId, text: 'count' });
    await waitFor(() => a.events().find((f) => f.event?.type === 'text'), 'the first streamed text');
    a.conn.detach();
    release();
    const seen = a.events();
    const lastSeen = seen.at(-1)?.seq ?? 0;

    const b = client();
    await new Promise((r) => setTimeout(r, 40));
    const attached = await b.result('session.attach', { sessionId, afterSeq: lastSeen, generation });
    expect(attached.reset).toBeUndefined();
    await waitFor(() => controllerOf(b.events(), 'turn.ended'), 'the turn to end for the new client');
    expect(b.events()[0].seq).toBe(lastSeen + 1);
    expect(blocksOf([...seen, ...b.events()])).toEqual(blocksOf(whole.events()));
    for (const f of b.frames) expect(decodeFrame(JSON.stringify(f)).ok).toBe(true);
  });

  it('a waiting approval is still waiting after reconnect', async () => {
    const cwd = projectDir();
    scriptApprovalTurn(cwd);
    const a = client();
    const opened = await a.result('session.open', { cwd, mode: 'code' });
    const { sessionId, generation } = opened as { sessionId: string; generation: string };
    await a.result('turn.submit', { sessionId, text: 'edit it' });
    const asked = await waitFor(() => controllerOf(a.events(), 'approval.requested'), 'the approval');
    a.conn.detach();

    const b = client();
    const snap = await b.result('session.attach', { sessionId, afterSeq: a.events().at(-1)?.seq ?? 0, generation });
    expect(snap.pendingDecisions).toEqual([asked.decisionId]);
    expect((await b.call('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'yes' })).ok).toBe(true);
    await waitFor(() => controllerOf(b.events(), 'turn.ended'), 'the turn to end');
    expect(fake.requests.length).toBe(2);
  });

  /** In auto mode `ordinary`, which writes `one` to b.txt, runs unasked, and `line` asks for `reason`. */
  const autoModeAsks = async (ordinary: string, line: string, reason: unknown, config: Partial<Config> = {}) => {
    await hub.closeAll();
    hub = new SessionHub({ config: { ...testConfig(), autoApprove: true, ...config }, roots: [root] });
    const cwd = projectDir();
    writeFileSync(join(cwd, 'a.txt'), 'v1\n');
    writeFileSync(join(cwd, '.env'), 'WORD=one\n');
    const command = (text: string) => ({
      tool_calls: [{ function: { name: 'run_command', arguments: { command: text } } }],
    });
    fake.script = [command(ordinary), command(line), { content: 'done' }];
    const a = client();
    const opened = await a.result('session.open', { cwd, mode: 'code' });
    expect(opened.auto).toBe(true);
    const sessionId = opened.sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'tidy up' });
    const asked = await waitFor(() => controllerOf(a.events(), 'approval.requested'), 'the approval');
    expect(asked).toMatchObject({ command: line, reason });
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('one\n');
    await a.result('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'no' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v1\n');
  };

  // quail web and the desktop app hold their conversations here, so this covers both: the hub's run_command is judged
  // by the terminal's own classifier (src/tools/classify.ts), whichever shell $SHELL is.
  it.skipIf(isRunInSandbox).each([
    ['hidden behind zsh syntax', 'true &!find a.txt -delete', 'recursive/forced delete'],
    ["under Homebrew's name for it", 'gfind a.txt -delete', 'recursive/forced delete'],
    // In the test's own home: a line that doesn't ask is run here.
    [
      'whose target isn’t its last word',
      'cp a.txt ~/bin/cat -S bak',
      expect.stringContaining('programs are installed'),
    ],
    ['in a git option', "git -c core.pager='find a.txt -delete' log", 'recursive/forced delete'],
    ['whose name runs another program', 'hash -p /bin/rm cat; cat a.txt', expect.stringContaining('uses hash')],
    [
      'that loads a file it may have written',
      'echo WORD=two > .env; . ./.env',
      expect.stringContaining('loads a file into the shell'),
    ],
    ['that names its output after -o', 'zig cc a.c -o ~/bin/cat', expect.stringContaining('programs are installed')],
    ['that replaces your jobs', 'crontab no-such-file.txt', expect.stringContaining('scheduled jobs')],
  ])('auto mode through the hub asks before a command %s, and not before an ordinary one', async (_, line, reason) => {
    // Without a sandbox to cut the network off, reading .env is a reason to ask by itself.
    await autoModeAsks(canSandbox ? '. ./.env; echo $WORD > b.txt' : 'echo one > b.txt', line, reason);
  });

  it('auto mode through the hub asks before an install for the whole machine when no sandbox stops it', async () => {
    // There is no Makefile in the project, so nothing would be installed.
    const reason = expect.stringContaining('whole machine');
    await autoModeAsks('OUT=$PWD/b.txt; echo one > b.txt', 'make install', reason, { sandbox: false });
  });

  it("passes a spoken message on to its conversation, which asks for a spoken answer in the message's <context>", async () => {
    fake.script = [{ content: 'Done.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi', spoken: true });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    const sent = fake.requests[0] as { messages: { role: string; content: string }[] };
    const user = sent.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
    expect(user).toContain(SPOKEN_CONTEXT);
    expect(sent.messages[0].content).not.toContain(SPOKEN_CONTEXT);
  });

  it('attach after the buffer rolled over resets and replays', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], eventBuffer: 3 });
    fake.script = [slowReply()];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'count' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    a.conn.detach();

    const b = client();
    const reply = await b.result('session.attach', { sessionId, afterSeq: 1 });
    expect(reply.reset).toBe(true);
    const blocks = blocksOf(b.events()).map((x) => [x.kind, 'text' in x ? x.text : '']);
    expect(blocks).toContainEqual(['user', 'count']);
    expect(blocks).toContainEqual(['assistant', 'one two three four five six seven eight']);
  });

  it('a page that starts over in the middle of a step gets one row for each call, and the running one as running', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], eventBuffer: 3 });
    const cwd = projectDir();
    writeFileSync(join(cwd, 'a.txt'), 'v1\n');
    const call = (name: string, args: Record<string, unknown>) => ({ function: { name, arguments: args } });
    const calls = [
      call('read_file', { path: 'a.txt' }),
      call('task', { agent: 'explore', task: 'Look around.' }),
      call('read_file', { offset: 3 }),
      call('list_dir', {}),
    ];
    const { until, release } = held();
    fake.script = [{ tool_calls: calls }, { content: 'Nothing here.', until }, { content: 'done' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'go' });
    const running = (f: EventFrame) => f.event?.type === 'tool_start' && f.event.name === 'task';
    await waitFor(() => a.events().find(running), 'the subagent to start');

    const b = client();
    expect((await b.result('session.attach', { sessionId, afterSeq: 1 })).reset).toBe(true);
    const rows = () =>
      blocksOf(b.events()).flatMap((x) => (x.kind === 'tool' ? [[x.name, x.state, x.summary ?? '']] : []));
    expect(rows()).toEqual([
      ['read_file', 'done', 'earlier'],
      ['task', 'running', ''],
    ]);
    release();
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(rows().map(([name, state]) => [name, state])).toEqual([
      ['read_file', 'done'],
      ['task', 'done'],
      ['read_file', 'error'],
      ['list_dir', 'done'],
    ]);
  });

  it('two clients see the same frames, and an approval is answered once', async () => {
    const cwd = projectDir();
    scriptApprovalTurn(cwd);
    const a = client();
    const b = client();
    const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    await a.result('turn.submit', { sessionId, text: 'edit it' });
    const asked = await waitFor(() => controllerOf(b.events(), 'approval.requested'), 'b to see the approval');
    const first = await a.call('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'yes' });
    const second = await b.call('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'no' });
    expect(first.ok).toBe(true);
    expect(second.ok === false && second.error.code).toBe('stale');
    await waitFor(() => controllerOf(b.events(), 'turn.ended'), 'the turn to end');
    expect(controllerOf(a.events(), 'approval.answered')).toMatchObject({ answer: 'yes' });
    expect(controllerOf(b.events(), 'approval.answered')).toMatchObject({ answer: 'yes' });
    expect(a.events().map((f) => f.seq)).toEqual(b.events().map((f) => f.seq));
  });

  it('/clear keeps the conversation open for every client: each hears the reset, and any of them can go on (#213)', async () => {
    fake.script = [{ content: 'A covey is a small flock.' }, { content: 'Hello.' }, { content: 'Hi again.' }];
    const a = client();
    const b = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    await a.result('turn.submit', { sessionId, text: 'What is a covey?' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the first turn to end');

    expect((await a.result('command.invoke', { sessionId, line: '/clear' })).ran).toBe(true);
    await waitFor(() => controllerOf(b.events(), 'transcript.reset'), 'b to hear the reset');
    // The other client is told the conversation is untitled and empty, not left with the cleared one's title.
    const status = b
      .events()
      .filter((f) => f.controller?.kind === 'status.changed')
      .at(-1)?.controller as Record<string, unknown>;
    expect(status).toMatchObject({ title: '', contextUsed: 0 });

    // Either client's next message runs on the same id.
    expect((await b.call('turn.submit', { sessionId, text: 'Say hello.' })).ok).toBe(true);
    await waitFor(
      () => (b.events().filter((f) => f.controller?.kind === 'turn.ended').length >= 2 ? true : undefined),
      'the second turn',
    );
    expect((await a.call('turn.submit', { sessionId, text: 'Say hi again.' })).ok).toBe(true);
    await waitFor(
      () => (a.events().filter((f) => f.controller?.kind === 'turn.ended').length >= 3 ? true : undefined),
      'the third turn',
    );
    const sent = JSON.stringify((fake.requests[1] as { messages: unknown }).messages);
    expect(sent).toContain('Say hello.');
    expect(sent).not.toContain('covey');

    // A third client attaches to the same id, and the saved conversation under it is the new one.
    const c = client();
    expect((await c.result('session.attach', { sessionId, afterSeq: 0 })).sessionId).toBe(sessionId);
    const saved = store.loadSessionById(sessionId);
    expect(saved?.messages.filter((m) => m.role === 'user')).toHaveLength(2);
    expect(JSON.stringify(saved?.messages)).not.toContain('covey');
    // The cleared conversation is still in the list, under another id.
    const others = store.listSessions('chat', 100).filter((r) => r.id !== sessionId);
    expect(others.some((r) => JSON.stringify(store.loadSessionById(r.id)?.messages).includes('covey'))).toBe(true);
  });

  it('saves and closes a conversation nobody has watched for a while, and a link to it still opens it', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], idleCloseMs: 30 });
    fake.script = [{ content: 'Hello.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    a.conn.detach();
    await waitFor(() => (hub.live().length === 0 ? true : undefined), 'the idle conversation to close');
    const b = client();
    expect((await b.result('session.attach', { sessionId, afterSeq: 0 })).sessionId).toBe(sessionId);
  });

  it('session.open with the start of a running id joins that conversation, and starts no second engine', async () => {
    fake.script = [{ content: 'Hello.' }];
    const a = client();
    const cwd = projectDir();
    const sessionId = (await a.result('session.open', { cwd, mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');

    const b = client();
    const joined = await b.result('session.open', { cwd, resume: sessionId.slice(0, 8) });
    expect(joined.sessionId).toBe(sessionId);
    expect(hub.live()).toEqual([expect.objectContaining({ sessionId, clients: 2 })]);
    // The first client still follows it: a turn the second one runs reaches both.
    const seen = a.events().length;
    fake.script = [{ content: 'Second answer.' }];
    await b.result('turn.submit', { sessionId, text: 'again' });
    await waitFor(
      () =>
        a
          .events()
          .slice(seen)
          .find((f) => f.controller?.kind === 'turn.ended'),
      'the first client to see the second turn end',
    );
    expect(blocksOf(a.events()).map((x) => ('text' in x ? x.text : ''))).toContain('Second answer.');
  });

  it('session.open with the start of a saved id opens that conversation under its whole id', async () => {
    fake.script = [{ content: 'Hello.' }];
    const a = client();
    const cwd = projectDir();
    const sessionId = (await a.result('session.open', { cwd, mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    await a.result('session.close', { sessionId });
    expect(hub.live()).toEqual([]);

    const b = client();
    expect((await b.result('session.open', { cwd, resume: sessionId.slice(0, 8) })).sessionId).toBe(sessionId);
    // A second open by another start of the id joins it, as one by the whole id does.
    const c = client();
    expect((await c.result('session.open', { cwd, resume: sessionId.slice(0, 13) })).sessionId).toBe(sessionId);
    expect(hub.live()).toEqual([expect.objectContaining({ sessionId, clients: 2 })]);
  });

  it('lists the conversations running in it', async () => {
    const a = client();
    const cwd = projectDir();
    const sessionId = (await a.result('session.open', { cwd, mode: 'chat' })).sessionId as string;
    const reply = await client().result('session.live', {});
    expect(reply.roots).toEqual([root]);
    const live = reply.sessions as Record<string, unknown>[];
    expect(live).toEqual([expect.objectContaining({ sessionId, mode: 'chat', cwd, busy: false, clients: 1 })]);
  });

  it("gives the owner's name with session.live, and leaves it out when none is set", async () => {
    expect(await client().result('session.live', {})).not.toHaveProperty('userName');
    hub = new SessionHub({ config: { ...testConfig(), userName: ' Scotty ' }, roots: [root] });
    expect((await client().result('session.live', {})).userName).toBe('Scotty');
  });

  it('says with session.live whether and when to notify (protocol 1.25)', async () => {
    expect((await client().result('session.live', {})).notify).toEqual({ on: true, afterSeconds: 20 });
    const config = testConfig();
    hub = new SessionHub({
      config: { ...config, ui: { ...config.ui, notify: false, notifyAfter: 90 } },
      roots: [root],
    });
    expect((await client().result('session.live', {})).notify).toEqual({ on: false, afterSeconds: 90 });
  });

  describe('says which conversations run or wait, to every client (protocol 1.19)', () => {
    type LiveFrame = Extract<Frame, { kind: 'live' }>;
    const marks = (frames: Frame[]) =>
      frames.filter((f): f is LiveFrame => f.kind === 'live').map(({ running, waiting }) => ({ running, waiting }));

    it('tells a client that follows nothing when a turn starts, waits, goes on and ends, with no words', async () => {
      const a = client();
      const elsewhere = client();
      const cwd = projectDir();
      const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
      expect(marks(elsewhere.frames)).toEqual([]);
      scriptApprovalTurn(cwd);
      await a.result('turn.submit', { sessionId, text: 'make it' });
      const asked = await waitFor(() => controllerOf(a.events(), 'approval.requested'), 'an approval');
      expect(marks(elsewhere.frames)).toEqual([
        { running: true, waiting: false },
        { running: true, waiting: true },
      ]);
      expect((await elsewhere.result('session.live', {})).sessions).toEqual([
        expect.objectContaining({ sessionId, busy: true, waiting: true }),
      ]);
      await a.result('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'no' });
      await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
      expect(marks(elsewhere.frames).slice(2)).toEqual([
        { running: true, waiting: false },
        { running: false, waiting: false },
      ]);
      const told = elsewhere.frames.filter((f) => f.kind === 'live');
      expect(told.every((f) => decodeFrame(JSON.stringify(f)).ok)).toBe(true);
      expect(new Set(told.map((f) => (f as LiveFrame).sessionId))).toEqual(new Set([sessionId]));
      expect(elsewhere.events()).toEqual([]);
    });

    it('rests a conversation that is closed while it waits, and tells a client that left nothing', async () => {
      const a = client();
      const gone = client();
      const elsewhere = client();
      const cwd = projectDir();
      const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
      gone.conn.detach();
      scriptApprovalTurn(cwd);
      await a.result('turn.submit', { sessionId, text: 'make it' });
      await waitFor(() => controllerOf(a.events(), 'approval.requested'), 'an approval');
      await a.result('session.close', { sessionId });
      expect(marks(elsewhere.frames).at(-1)).toEqual({ running: false, waiting: false });
      expect(gone.frames).toEqual([]);
    });
  });

  describe('keeps which replies their owner has not seen (protocol 1.30)', () => {
    type LiveFrame = Extract<Frame, { kind: 'live' }>;
    /** Whether each `live` frame of a conversation at rest says its reply was not seen. */
    const dots = (frames: Frame[], sessionId: string) =>
      frames
        .filter((f): f is LiveFrame => f.kind === 'live' && f.sessionId === sessionId && !f.running)
        .map((f) => f.unseen ?? false);
    const unseenNow = async (c: ReturnType<typeof client>) =>
      ((await c.result('session.live', {})).unseen as string[] | undefined) ?? [];
    const updated = (id: string) => store.loadSessionById(id)?.updated;
    const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

    /** A new hub that waits `seenWaitMs` for a page that follows a conversation to say it shows the reply. */
    const waits = async (seenWaitMs: number, marksEveryMs?: number) => {
      await hub.closeAll();
      hub = new SessionHub({ config: testConfig(), roots: [root], seenWaitMs, marksEveryMs });
    };
    /** A saved conversation no engine has open, and its uid. */
    const savedChat = () => {
      const sessionId = `sched-${++nextRequest}`;
      store.saveSession({ id: sessionId, mode: 'chat', model: 'm', title: 'Today', cwd: root }, [
        { role: 'user', content: 'hi' },
      ]);
      const { uid } = store.getDb().prepare('SELECT uid FROM sessions WHERE id = ?').get(sessionId) as { uid: string };
      return { sessionId, uid };
    };
    const open = async (a: ReturnType<typeof client>) =>
      (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    const ends = async (a: ReturnType<typeof client>, sessionId: string, text = 'hi') => {
      const before = a.events().length;
      await a.result('turn.submit', { sessionId, text });
      return waitFor(() => controllerOf(a.events().slice(before), 'turn.ended'), 'the turn to end');
    };

    it('marks a reply no page said it showed, tells every client, and clears it when one shows it', async () => {
      await waits(20);
      const a = client();
      const elsewhere = client();
      const sessionId = await open(a);
      fake.script = [{ content: 'Hello.' }];
      await ends(a, sessionId);
      const saved = updated(sessionId);
      await waitFor(() => dots(elsewhere.frames, sessionId).at(-1) || undefined, 'the mark');
      // At rest first, then marked: nothing in between says it is still running.
      expect(dots(elsewhere.frames, sessionId)).toEqual([false, true]);
      expect(await unseenNow(elsewhere)).toContain(sessionId);
      // Any signed-in page may say so: one that shows it in another window need not have opened it here.
      expect(await elsewhere.result('sessions.seen', { sessionId })).toEqual({ seen: true });
      expect(dots(a.frames, sessionId)).toEqual([false, true, false]);
      expect(await unseenNow(a)).not.toContain(sessionId);
      expect(updated(sessionId)).toBe(saved);
      const told = elsewhere.frames.filter((f) => f.kind === 'live');
      expect(told.every((f) => decodeFrame(JSON.stringify(f)).ok)).toBe(true);
    });

    it('never tells anyone of a reply the page on screen shows at once', async () => {
      await waits(150);
      const a = client();
      const elsewhere = client();
      const sessionId = await open(a);
      fake.script = [{ content: 'Hello.' }];
      await ends(a, sessionId);
      await a.result('sessions.seen', { sessionId });
      await settle(250);
      expect(dots(elsewhere.frames, sessionId)).toEqual([false]);
      expect(await unseenNow(elsewhere)).not.toContain(sessionId);
    });

    it('marks at once a reply in a conversation no window has open', async () => {
      await waits(60_000);
      const a = client();
      const elsewhere = client();
      const sessionId = await open(a);
      const { until, release } = held();
      fake.script = [{ first: 'one ', content: 'two', until }];
      await a.result('turn.submit', { sessionId, text: 'hi' });
      a.conn.detach();
      release();
      await waitFor(() => dots(elsewhere.frames, sessionId).at(-1) || undefined, 'the mark');
    });

    it('marks a turn that failed, and not one the owner stopped', async () => {
      await waits(1);
      const a = client();
      const failed = await open(a);
      fake.script = [{ error: { status: 400, message: 'the model fell over' } }];
      expect(await ends(a, failed)).toMatchObject({ outcome: 'error' });
      const stopped = await open(a);
      fake.script = [slowReply()];
      const { turnId } = await a.result('turn.submit', { sessionId: stopped, text: 'hi' });
      await waitFor(() => a.events().find((f) => f.sessionId === stopped && f.event?.type === 'text'), 'some text');
      await a.result('turn.interrupt', { sessionId: stopped, turnId });
      await waitFor(
        () =>
          controllerOf(
            a.events().filter((f) => f.sessionId === stopped),
            'turn.ended',
          ),
        'the stop',
      );
      await waitFor(() => dots(a.frames, failed).at(-1) || undefined, 'the mark of the failure');
      await settle(50);
      expect(await unseenNow(a)).toContain(failed);
      expect(await unseenNow(a)).not.toContain(stopped);
    });

    it('marks nothing for a command, which answers on the page that ran it', async () => {
      await waits(1);
      const a = client();
      const sessionId = await open(a);
      fake.script = [{ content: 'Hello.' }];
      await ends(a, sessionId);
      await waitFor(() => dots(a.frames, sessionId).at(-1) || undefined, 'the mark');
      await a.result('sessions.seen', { sessionId });
      await a.result('command.invoke', { sessionId, line: '/context' });
      await settle(50);
      expect(await unseenNow(a)).not.toContain(sessionId);
    });

    it('keeps the mark through a restart, and one still waiting to be told when the engine stops', async () => {
      await waits(60_000);
      const a = client();
      const sessionId = await open(a);
      fake.script = [{ content: 'Hello.' }];
      await ends(a, sessionId);
      await waits(60_000);
      const later = client();
      expect(await unseenNow(later)).toContain(sessionId);
      // It is known from the start, so nothing is news of it.
      expect(dots(later.frames, sessionId)).toEqual([]);
      await later.result('sessions.seen', { sessionId });
      expect(await unseenNow(later)).not.toContain(sessionId);
    });

    it('drops the mark of a conversation that is deleted, and takes a word about one that is not there', async () => {
      await waits(1);
      const a = client();
      const elsewhere = client();
      const sessionId = await open(a);
      fake.script = [{ content: 'Hello.' }];
      await ends(a, sessionId);
      await waitFor(() => dots(elsewhere.frames, sessionId).at(-1) || undefined, 'the mark');
      await a.result('sessions.delete', { sessionIds: [sessionId] });
      expect(dots(elsewhere.frames, sessionId).at(-1)).toBe(false);
      expect(await unseenNow(elsewhere)).not.toContain(sessionId);
      expect(await a.result('sessions.seen', { sessionId })).toEqual({ seen: true });
    });

    it('hears of a mark another process made, as a schedule does, when a list is read', async () => {
      await waits(1);
      const a = client();
      await a.result('session.live', {});
      const { sessionId, uid } = savedChat();
      store.markUnseen(uid);
      await a.result('sessions.list', {});
      expect(dots(a.frames, sessionId)).toEqual([true]);
      // The project cards list conversations too.
      const onCard = savedChat();
      store.markUnseen(onCard.uid);
      await a.result('projects.glance', { paths: [root] });
      expect(dots(a.frames, onCard.sessionId)).toEqual([true]);
    });

    it('hears of one that comes or goes while nobody asks for anything, and says it once', async () => {
      await waits(1, 20);
      const a = client();
      await a.result('session.live', {});
      const { sessionId, uid } = savedChat();
      store.markUnseen(uid);
      await waitFor(() => dots(a.frames, sessionId).at(-1), 'the mark');
      await settle(100);
      expect(dots(a.frames, sessionId)).toEqual([true]);
      // As the terminal does when it opens the conversation.
      store.markSeen(sessionId);
      await waitFor(() => dots(a.frames, sessionId).at(-1) === false || undefined, 'it to go');
    });

    it('reads the marks again by itself on a Mac alone, where a schedule or a terminal can write them', () => {
      const intervals = vi.spyOn(globalThis, 'setInterval');
      const platform = vi.spyOn(process, 'platform', 'get');
      try {
        for (const [on, times] of [
          ['darwin', 1],
          ['linux', 0],
        ] as const) {
          platform.mockReturnValue(on);
          intervals.mockClear();
          void new SessionHub({ config: testConfig(), roots: [root] }).closeAll();
          expect(intervals, on).toHaveBeenCalledTimes(times);
        }
      } finally {
        platform.mockRestore();
        intervals.mockRestore();
      }
    });

    it('marks a turn that the engine cut off by stopping, with a window on it or none', async () => {
      await waits(60_000);
      const a = client();
      const cutOff = async (text: string) => {
        const sessionId = await open(a);
        fake.script = [slowReply()];
        await a.result('turn.submit', { sessionId, text });
        await waitFor(() => a.events().find((f) => f.sessionId === sessionId && f.event?.type === 'text'), 'some text');
        return sessionId;
      };
      const watched = await cutOff('one');
      const left = await cutOff('two');
      const b = client();
      await b.result('session.attach', { sessionId: watched, afterSeq: 0 });
      a.conn.detach();
      await waits(60_000);
      expect(await unseenNow(client())).toEqual(expect.arrayContaining([watched, left]));
    });

    it('keeps the mark of a reply when a word about the one before it comes late', async () => {
      await waits(1);
      const a = client();
      const sessionId = await open(a);
      fake.script = [{ content: 'One.' }, { content: 'Two.' }];
      const first = (await ends(a, sessionId, 'first')).turnId;
      const second = (await ends(a, sessionId, 'second')).turnId;
      await waitFor(() => dots(a.frames, sessionId).at(-1) || undefined, 'the mark');
      await a.result('sessions.seen', { sessionId, turnId: first });
      expect(await unseenNow(a)).toContain(sessionId);
      await a.result('sessions.seen', { sessionId, turnId: second });
      expect(await unseenNow(a)).not.toContain(sessionId);
    });

    it('takes a late word for no answer to the reply that still waits for one', async () => {
      await waits(100);
      const a = client();
      const sessionId = await open(a);
      fake.script = [{ content: 'One.' }, { content: 'Two.' }];
      const first = (await ends(a, sessionId, 'first')).turnId;
      await a.result('sessions.seen', { sessionId, turnId: first });
      await ends(a, sessionId, 'second');
      await a.result('sessions.seen', { sessionId, turnId: first });
      await waitFor(() => dots(a.frames, sessionId).at(-1) || undefined, 'the mark');
    });

    it('says nothing between a turn that ended for a message and the turn of that message', async () => {
      await waits(1);
      const a = client();
      const elsewhere = client();
      const cwd = projectDir();
      const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
      writeFileSync(join(cwd, 'a.txt'), 'v1\n');
      const { until, release } = held();
      fake.script = [
        { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }], until },
        { content: 'Both done.' },
      ];
      await a.result('turn.submit', { sessionId, text: 'first' });
      await a.result('turn.submit', { sessionId, text: 'second', queue: true });
      await a.result('queue.send', { sessionId, index: 0, text: 'second' });
      release();
      await waitFor(() => a.events().filter((f) => f.controller?.kind === 'turn.ended')[1], 'the second turn to end');
      expect(a.events().find((f) => f.controller?.kind === 'turn.ended')?.controller).toMatchObject({ goesOn: true });
      await waitFor(() => dots(elsewhere.frames, sessionId).at(-1) || undefined, 'the mark');
      const told = elsewhere.frames.filter((f): f is LiveFrame => f.kind === 'live' && f.sessionId === sessionId);
      expect(told.filter((f) => f.unseen && f.running)).toEqual([]);
    });
  });

  describe('says when the saved conversations change, to every client (protocol 1.25)', () => {
    const told = (frames: Frame[]) => frames.flatMap((f) => (f.kind === 'saved' ? [f.deleted] : []));

    /** A conversation with one answer in it, saved and still open in `a`. */
    async function answered(a: ReturnType<typeof client>): Promise<string> {
      const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
      fake.script = [{ content: 'Hello.' }];
      await a.result('turn.submit', { sessionId, text: 'hi' });
      await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
      await waitFor(() => store.hasSession(sessionId) || undefined, 'the save');
      return sessionId;
    }

    it('tells a client that follows nothing of a pin, a rename and a delete, and names what was deleted', async () => {
      const a = client();
      const elsewhere = client();
      const sessionId = await answered(a);
      expect(told(elsewhere.frames)).toEqual([]);
      await a.result('sessions.pin', { sessionId, pinned: true });
      await a.result('sessions.rename', { sessionId, title: 'Greeting' });
      expect(told(elsewhere.frames)).toEqual([[], []]);
      await a.result('sessions.delete', { sessionIds: [sessionId] });
      expect(told(elsewhere.frames)).toEqual([[], [], [sessionId]]);
      expect(told(a.frames)).toEqual(told(elsewhere.frames));
      const frames = elsewhere.frames.filter((f) => f.kind === 'saved');
      expect(frames.every((f) => decodeFrame(JSON.stringify(f)).ok)).toBe(true);
    });

    it('says nothing after a refusal, and that a conversation with nothing said is gone', async () => {
      const a = client();
      const elsewhere = client();
      expect((await a.call('sessions.pin', { sessionId: 'nobody', pinned: true })).ok).toBe(false);
      expect((await a.call('sessions.delete', { sessionIds: ['nobody'] })).ok).toBe(false);
      expect(told(elsewhere.frames)).toEqual([]);
      // It has no saved row to delete, but it was open and is closed for this: not one that was already gone.
      const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
      expect(await a.result('sessions.delete', { sessionIds: [sessionId] })).toEqual({ deleted: 0 });
      expect(told(elsewhere.frames)).toEqual([[sessionId]]);
    });
  });

  it('titles a new conversation from its first message as the turn starts, as its save will', async () => {
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    fake.script = [{ content: 'Hello.' }];
    const text = `why   does\nthis fail ${'x'.repeat(80)}`;
    await a.result('turn.submit', { sessionId, text });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    const kinds = a.events().map((f) => f.controller?.kind ?? f.event?.type);
    const at = kinds.indexOf('status.changed');
    expect(at).toBe(kinds.indexOf('turn.started') + 1);
    const title = (a.events()[at].controller as { title?: string }).title;
    expect(title).toBe(store.loadSessionById(sessionId)?.title);
    expect(title).toMatch(/^why does this fail x+$/);
    // A second message leaves the title alone.
    fake.script = [{ content: 'Again.' }];
    const seen = a.events().length;
    await a.result('turn.submit', { sessionId, text: 'and now?' });
    await waitFor(() => controllerOf(a.events().slice(seen), 'turn.ended'), 'the second turn to end');
    const later = a
      .events()
      .slice(seen)
      .filter((f) => f.controller?.kind === 'status.changed');
    for (const f of later) expect((f.controller as { title?: string }).title).toBe(title);
  });

  it('takes the title back when the first message is refused, since nothing is saved under it', async () => {
    const a = client();
    const cwd = projectDir();
    const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    vi.spyOn(SessionStub.prototype, 'run').mockImplementationOnce(async function* () {});
    await a.result('turn.submit', { sessionId, text: 'never stored' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    const titles = a
      .events()
      .filter((f) => f.controller?.kind === 'status.changed')
      .map((f) => (f.controller as { title?: string }).title);
    expect(titles).toEqual(['never stored', '']);
  });

  it('/diff opens the Changes pane in a project, and prints the patch in a chat, which has no pane', async () => {
    const a = client();
    const code = (await a.result('session.open', { cwd: projectDir(), mode: 'code' })).sessionId as string;
    await a.result('command.invoke', { sessionId: code, line: '/diff' });
    expect(controllerOf(a.events(), 'client.effect')).toMatchObject({ effect: 'open', surface: 'changes' });
    const b = client();
    const chat = (await b.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await b.result('command.invoke', { sessionId: chat, line: '/diff' });
    expect(controllerOf(b.events(), 'client.effect')).toBeUndefined();
    expect(b.events().some((f) => f.event?.type === 'notice')).toBe(true);
  });

  it('/jobs kill says so when no such job is running', async () => {
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'code' })).sessionId as string;
    await a.result('command.invoke', { sessionId, line: '/jobs kill 900' });
    const notice = a.events().find((f) => f.event?.type === 'notice')?.event;
    expect(notice).toMatchObject({ text: 'No job #900 is running. /jobs lists them.' });
  });

  it('command.invoke runs /perf and emits command.output', async () => {
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    expect(await a.result('command.invoke', { sessionId, line: '/perf' })).toEqual({ ran: true });
    const out = controllerOf(a.events(), 'command.output');
    expect(String(out?.markdown)).toMatch(/requests/i);
  });

  describe("command.list's own list (protocol 1.16)", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("lists a followed conversation's trusted project skills, and refuses a conversation the client does not follow", async () => {
      vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-hub-own-')));
      const cwd = projectDir();
      mkdirSync(join(cwd, '.quail', 'skills', 'proj'), { recursive: true });
      writeFileSync(
        join(cwd, '.quail', 'skills', 'proj', 'SKILL.md'),
        '---\nname: proj\ndescription: A project skill.\n---\nDo it.\n',
      );
      trustProject(cwd);
      const a = client();
      const b = client();
      const sessionId = (await a.result('session.open', { cwd, mode: 'chat' })).sessionId as string;
      const listed = await a.result('command.list', { sessionId });
      expect(listed.own).toEqual([{ name: '/proj', help: 'A project skill.', source: 'skill', needsWords: false }]);
      expect((await a.result('command.list', {})).own).toEqual([]);
      const refused = await b.call('command.list', { sessionId });
      expect(refused.ok === false && refused.error.code).toBe('notFound');
      const unknown = await a.call('command.list', { sessionId: 'no-such-session' });
      expect(unknown.ok === false && unknown.error.code).toBe('notFound');
    });
  });

  it('/context opens the page’s own view, which reads session.context; only a client that follows it may', async () => {
    const a = client();
    const b = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    expect(await a.result('command.invoke', { sessionId, line: '/context' })).toEqual({ ran: true });
    expect(controllerOf(a.events(), 'client.effect')).toMatchObject({ effect: 'open', surface: 'context' });
    expect(controllerOf(a.events(), 'command.output')).toBeUndefined();
    const context = await a.result('session.context', { sessionId });
    expect(context).toMatchObject({ measured: false, categories: expect.any(Array) });
    await expect(b.result('session.context', { sessionId })).rejects.toThrow();
  });

  it('/assistant opens the page, and gives no yes from a line of text', async () => {
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    for (const line of ['/assistant', '/assistant yes 1', '/assistant may']) {
      const before = a.events().length;
      expect(await a.result('command.invoke', { sessionId, line }), line).toEqual({ ran: true });
      const told = a.events().slice(before);
      expect(controllerOf(told, 'client.effect'), line).toMatchObject({ effect: 'open', surface: 'assistant' });
      for (const kind of ['prompt.requested', 'command.output'] as const)
        expect(controllerOf(told, kind), line).toBeUndefined();
    }
  });

  it('/export html asks the client to save a page, with the name and type to save it as', async () => {
    fake.script = [slowReply()];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'count' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(await a.result('command.invoke', { sessionId, line: '/export html' })).toEqual({ ran: true });
    const effect = controllerOf(a.events(), 'client.effect');
    expect(effect).toMatchObject({ effect: 'save', mime: 'text/html' });
    expect(String(effect?.name)).toMatch(/^quail-[\d-]+\.html$/);
    expect(String(effect?.text)).toMatch(/^<!doctype html>/);
  });

  describe('session.share', () => {
    async function answered(text = 'count') {
      fake.script = [{ content: 'It is **4**.' }];
      const a = client();
      const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
      await a.result('turn.submit', { sessionId, text });
      await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
      return { a, sessionId };
    }

    it('replies with the page /export html saves, and sends no event', async () => {
      const { a, sessionId } = await answered();
      const before = a.events().length;
      const file = await a.result('session.share', { sessionId, format: 'html' });
      expect(a.events()).toHaveLength(before);
      expect(file.mime).toBe('text/html');
      expect(String(file.name)).toMatch(/^quail-[\d-]+\.html$/);
      expect(String(file.text)).toMatch(/^<!doctype html>/);
      expect(String(file.text)).toContain('<p>It is <strong>4</strong>.</p>');
      await a.result('command.invoke', { sessionId, line: '/export html' });
      expect(file.text).toBe(controllerOf(a.events(), 'client.effect')?.text);
    });

    it('replies with the Markdown /export saves', async () => {
      const { a, sessionId } = await answered();
      const file = await a.result('session.share', { sessionId, format: 'markdown' });
      expect(file.mime).toBe('text/markdown');
      expect(String(file.name)).toMatch(/\.md$/);
      expect(String(file.text)).toContain('## quail\n\nIt is **4**.');
    });

    it('names the tool that ran, whatever name the model called it by, and /export too (#480)', async () => {
      const calls: [string, Record<string, unknown>][] = [
        ['Read', { file_path: 'a.txt' }],
        ['call_tool', { name: 'calculate', arguments: { expression: '6*7' } }],
      ];
      fake.script = [
        { tool_calls: calls.map(([name, args]) => ({ function: { name, arguments: args } })) },
        { content: 'It is 42.' },
      ];
      const a = client();
      const cwd = projectDir();
      const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
      await a.result('turn.submit', { sessionId, text: 'count' });
      await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
      const markdown = String((await a.result('session.share', { sessionId, format: 'markdown' })).text);
      expect(markdown).toContain('> 🔧 `read_file` `{"file_path":"a.txt"}`');
      expect(markdown).toContain('> 🔧 `calculate` `{"expression":"6*7"}`');
      expect(markdown).not.toMatch(/`Read`|>Read<|call_tool/);
      await a.result('command.invoke', { sessionId, line: '/export html' });
      const page = String(controllerOf(a.events(), 'client.effect')?.text);
      expect(page).toContain('<code>read_file</code>');
      expect(page).not.toMatch(/`Read`|>Read<|call_tool/);
    });

    it('refuses a conversation the client does not follow', async () => {
      const { sessionId } = await answered();
      const r = await client().call('session.share', { sessionId, format: 'html' });
      expect(r.ok === false && r.error.code).toBe('notFound');
      expect(JSON.stringify(r)).not.toContain('It is');
    });

    it('says there is nothing to share before the first message', async () => {
      const a = client();
      const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
      const r = await a.call('session.share', { sessionId, format: 'html' });
      expect(r.ok === false && r.error).toEqual({
        code: 'unavailable',
        message: 'Nothing to share yet. Send a message first.',
      });
    });

    it('answers busy while a turn runs, as /export waits: the document would stop before the answer', async () => {
      const { until, release } = held();
      fake.script = [{ content: 'one two three', until }];
      const a = client();
      const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
      await a.result('turn.submit', { sessionId, text: 'count' });
      const during = await a.call('session.share', { sessionId, format: 'html' });
      expect(during.ok === false && during.error).toEqual({
        code: 'busy',
        message: 'Wait for the answer to finish, then share.',
      });
      release();
      await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
      expect((await a.call('session.share', { sessionId, format: 'html' })).ok).toBe(true);
    });

    // A quote is one byte in a message and six in a page (&quot;), so these sizes are the page's, not the message's.
    it('refuses a page that would not fit in one frame, and says what to do instead', async () => {
      const { a, sessionId } = await answered('"'.repeat(200_000));
      const r = await a.call('session.share', { sessionId, format: 'html' });
      expect(r.ok === false && r.error.code).toBe('tooLarge');
      expect(r.ok === false && r.error.message).toMatch(
        /^This conversation is too large to send to the page whole \(1\.\d MB; the limit is 1 MB\)\. Share one answer/,
      );
      expect(r.ok === false && r.error.message).not.toMatch(/terminal/);
      // The same conversation as Markdown is a fifth of the size, and goes.
      expect((await a.call('session.share', { sessionId, format: 'markdown' })).ok).toBe(true);
    });

    it('sends a page just under the limit whole, in a reply that fits the frame', async () => {
      const { a, sessionId } = await answered('"'.repeat(173_500));
      const r = await a.call('session.share', { sessionId, format: 'html' });
      expect(r.ok).toBe(true);
      const bytes = Buffer.byteLength(JSON.stringify(r), 'utf8');
      expect(bytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
      // Close enough to the edge that a looser check would let the next few kilobytes through.
      expect(bytes).toBeGreaterThan(MAX_FRAME_BYTES - 8192);
      expect(r.ok && String(r.result.text)).toMatch(/<\/html>\n$/);
    });

    it('/export refuses the same way instead of sending a frame the transport would drop', async () => {
      const { a, sessionId } = await answered('"'.repeat(200_000));
      expect(await a.result('command.invoke', { sessionId, line: '/export html' })).toEqual({ ran: true });
      expect(controllerOf(a.events(), 'client.effect')).toBeUndefined();
      const notices = a.events().flatMap((f) => (f.event?.type === 'notice' ? [f.event.text] : []));
      expect(notices.at(-1)).toMatch(/^This conversation is too large to send to the page whole .* Share one answer/);
      for (const f of a.frames)
        expect(Buffer.byteLength(JSON.stringify(f), 'utf8')).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    });
  });

  it("says each conversation's context window, to every client and to one that attaches later, and follows /model", async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: { ...testConfig(), context: { default: 131_072, big: 32_768 } }, roots: [root] });
    const a = client();
    const opened = await a.result('session.open', { cwd: projectDir(), mode: 'chat' });
    const sessionId = opened.sessionId as string;
    expect(opened).toMatchObject({ contextUsed: 0, contextLimit: 131_072, contextCompactAt: 95_846 });

    const b = client();
    expect(await b.result('session.attach', { sessionId, afterSeq: 0 })).toMatchObject({ contextLimit: 131_072 });

    await a.result('command.invoke', { sessionId, line: '/model big' });
    for (const watcher of [a, b]) {
      expect(controllerOf(watcher.events(), 'status.changed')).toMatchObject({
        model: 'big',
        contextUsed: 0,
        contextLimit: 32_768,
        contextCompactAt: 19_169,
      });
    }
    // A tab that opens the conversation after the change reads the new window from its snapshot.
    expect(await client().result('session.attach', { sessionId, afterSeq: 0 })).toMatchObject({
      model: 'big',
      contextLimit: 32_768,
    });
  });

  it('/model with no argument emits prompt.requested, and prompt.answer applies it', async () => {
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    const invoked = a.result('command.invoke', { sessionId, line: '/model' });
    const asked = await waitFor(() => controllerOf(a.events(), 'prompt.requested'), 'the model list');
    expect(asked.kind).toBe('prompt.requested');
    expect(asked).toMatchObject({ type: 'pick', title: 'Model' });
    const items = asked.items as { value: string }[];
    const chosen = items.find((i) => !i.value.startsWith('__connect:'))?.value ?? '';
    await a.result('prompt.answer', { sessionId, promptId: asked.promptId, value: chosen });
    await invoked;
    expect(controllerOf(a.events(), 'prompt.closed')).toMatchObject({ promptId: asked.promptId });
    const snap = await a.result('session.snapshot', { sessionId });
    expect(chosen).not.toBe('');
    expect(snap.model).toBe(chosen);
  });

  it('a cwd outside the roots is refused, including through a symlink', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'quail-hub-outside-'));
    const a = client();
    const direct = await a.call('session.open', { cwd: outside, mode: 'chat' });
    expect(direct.ok === false && direct.error.code).toBe('untrusted');
    const link = join(root, 'escape');
    symlinkSync(outside, link);
    const viaLink = await a.call('session.open', { cwd: link, mode: 'chat' });
    expect(viaLink.ok === false && viaLink.error.code).toBe('untrusted');
  });

  it('asks git about a folder inside the roots alone, whoever asks and by whatever link', async () => {
    const repository = (path: string) => {
      mkdirSync(path);
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: path });
      return path;
    };
    const inside = repository(join(root, 'inside'));
    const outside = repository(join(mkdtempSync(join(tmpdir(), 'quail-hub-outside-')), 'outside'));
    const wayOut = join(root, 'escape');
    symlinkSync(outside, wayOut);
    const paths = [outside, wayOut, join(root, 'gone'), join(inside, '..', '..'), inside];
    const nothing = { total: 0, conversations: [] };
    const glances = [
      ...paths.slice(0, -1).map((path) => ({ path, ...nothing })),
      { path: inside, git: { branch: 'main', changed: 0 }, ...nothing },
    ];
    const operator = hub.attach({ send: (f) => frames.push(f) }, { operator: true });
    const frames: Frame[] = [];
    await operator.handle({ kind: 'request', requestId: 'g1', method: 'projects.glance', params: { paths } });
    expect(frames).toContainEqual({ kind: 'reply', requestId: 'g1', ok: true, result: { projects: glances } });
    expect(await client().result('projects.glance', { paths })).toEqual({ projects: glances });
  });

  it('refuses requests for a session the client has not attached to', async () => {
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    const b = client();
    const r = await b.call('turn.submit', { sessionId, text: 'hi' });
    expect(r.ok === false && r.error.code).toBe('notFound');
  });

  it('a second tab that followed the conversation before a restart gets a reset, not silence', async () => {
    fake.script = [{ content: 'Hello.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root] });

    await client().result('session.attach', { sessionId, afterSeq: 9 });
    // This tab had seen far more frames than the reopened host has sent.
    const b = client();
    const reply = await b.result('session.attach', { sessionId, afterSeq: 3000 });
    expect(reply.reset).toBe(true);
    expect(blocksOf(b.events()).map((x) => ('text' in x ? x.text : ''))).toContain('Hello.');
  });

  it('two tabs reattaching at once after a restart share one conversation', async () => {
    fake.script = [{ content: 'Hello.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root] });

    const b = client();
    const c = client();
    await Promise.all([
      b.result('session.attach', { sessionId, afterSeq: 0 }),
      c.result('session.attach', { sessionId, afterSeq: 0 }),
    ]);
    expect(hub.live().filter((x) => x.sessionId === sessionId)).toEqual([expect.objectContaining({ clients: 2 })]);
  });

  it('opening a running conversation by resume attaches to it instead of starting a second engine', async () => {
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    const b = client();
    const reply = await b.result('session.open', { cwd: projectDir(), mode: 'chat', resume: sessionId });
    expect(reply.sessionId).toBe(sessionId);
    expect(hub.live().filter((x) => x.sessionId === sessionId)).toEqual([expect.objectContaining({ clients: 2 })]);
  });

  it('two opens resuming one saved conversation at once share one engine', async () => {
    const cwd = projectDir();
    store.saveSession({ id: 'saved-one', mode: 'chat', model: 'small', title: 'Saved', cwd }, [
      { role: 'user', content: 'hi' },
    ]);
    await hub.closeAll();
    // The check of the model each open names takes a while: both opens are past the hub's guard before either ends.
    hub = new SessionHub({
      config: testConfig(),
      roots: [root],
      offeredModels: async () => {
        await new Promise((r) => setTimeout(r, 50));
        return { ids: ['big'] };
      },
    });
    const a = client();
    const b = client();
    const open = { cwd, mode: 'chat', resume: 'saved-one', model: 'big' };
    const [first, second] = await Promise.all([a.result('session.open', open), b.result('session.open', open)]);
    expect(first.sessionId).toBe('saved-one');
    expect(second.sessionId).toBe('saved-one');
    expect(hub.live().filter((x) => x.sessionId === 'saved-one')).toEqual([expect.objectContaining({ clients: 2 })]);
  });

  it('a page that drops while its conversation is opening does not keep it open for ever', async () => {
    await hub.closeAll();
    hub = new SessionHub({
      config: testConfig(),
      roots: [root],
      idleCloseMs: 20,
      offeredModels: async () => {
        await new Promise((r) => setTimeout(r, 50));
        return { ids: ['big'] };
      },
    });
    const a = client();
    const opening = a.call('session.open', { cwd: projectDir(), mode: 'chat', model: 'big' });
    a.conn.detach();
    await opening.catch(() => {});
    await waitFor(() => (hub.live().length === 0 ? true : undefined), 'the conversation to idle-close');
  });

  it('a page that drops while it reopens a saved conversation does not keep it open, and one another page follows stays', async () => {
    const cwd = projectDir();
    store.saveSession({ id: 'saved-two', mode: 'chat', model: 'small', title: 'Saved', cwd }, [
      { role: 'user', content: 'hi' },
    ]);
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], idleCloseMs: 20 });
    const gone = client();
    const staying = client();
    const attaching = gone.call('session.attach', { sessionId: 'saved-two', afterSeq: 0 });
    const joined = staying.call('session.attach', { sessionId: 'saved-two', afterSeq: 0 });
    gone.conn.detach();
    await Promise.all([attaching.catch(() => {}), joined]);
    await new Promise((r) => setTimeout(r, 120));
    expect(hub.live()).toEqual([expect.objectContaining({ sessionId: 'saved-two', clients: 1 })]);
    staying.conn.detach();
    await waitFor(() => (hub.live().length === 0 ? true : undefined), 'the conversation to idle-close');
  });

  it("continue joins the folder's running conversation instead of opening a second engine", async () => {
    fake.script = [{ content: 'Hello.' }, { content: 'Again.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: root, mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');

    const b = client();
    const reply = await b.result('session.open', { cwd: root, continue: true });
    expect(reply.sessionId).toBe(sessionId);
    expect(hub.live()).toHaveLength(1);
    expect(hub.live()[0]).toMatchObject({ sessionId, clients: 2 });

    const joinedAt = a.events().at(-1)?.seq ?? 0;
    await a.result('turn.submit', { sessionId, text: 'again' });
    const next = await waitFor(() => a.events().find((f) => f.seq > joinedAt), 'the next frame');
    await waitFor(() => b.events().find((f) => f.seq === next.seq), 'b to receive the next frame');
    const ended = (events: EventFrame[]) => events.filter((f) => f.controller?.kind === 'turn.ended').length;
    await waitFor(() => (ended(b.events()) === 2 ? true : undefined), 'b to see the second turn end');
  });

  it('a folder outside the roots is refused with the roots named', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'quail-hub-outside-'));
    const r = await client().call('session.open', { cwd: outside, mode: 'chat' });
    expect(r.ok === false && r.error.code).toBe('untrusted');
    const message = r.ok === false ? r.error.message : '';
    expect(message).toContain(root);
    expect(message).not.toContain('web.roots');
  });

  it('reopens a saved conversation that is no longer running, with a notice', async () => {
    fake.script = [{ content: 'Hello.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    await hub.closeAll(); // as a restart does
    hub = new SessionHub({ config: testConfig(), roots: [root] });

    const b = client();
    const reply = await b.result('session.attach', { sessionId, afterSeq: 9 });
    expect(reply.reset).toBe(true);
    const blocks = blocksOf(b.events()).map((x) => [x.kind, 'text' in x ? x.text : '']);
    expect(blocks).toContainEqual(['assistant', 'Hello.']);
    const notice = b.events().find((f) => f.event?.type === 'notice' && /last save/.test(f.event.text));
    // Reopening is news, not a problem: the accent tone, not a warning's ▲.
    expect(notice?.event).toMatchObject({ tone: 'accent' });
  });
});

describe('what became of a request whose reply was lost (request.outcome, protocol 1.25)', () => {
  /** A client on a new chat, and a way for any client to ask about a request by its id. */
  async function chat() {
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    const send = (requestId: string, method: string, params: Record<string, unknown>) =>
      a.conn.handle({ kind: 'request', requestId, method, params: { sessionId, ...params } } as RequestFrame);
    return { a, sessionId, send };
  }

  it('repeats the reply to a client that attached since, and runs nothing', async () => {
    fake.script = [{ content: 'Hello.' }];
    const { a, sessionId, send } = await chat();
    await send('page-1', 'turn.submit', { text: 'hi' });
    a.conn.detach();
    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    const said = { reply: { ok: true, result: { turnId: 't1' } } };
    expect(await b.result('request.outcome', { sessionId, asked: 'page-1' })).toEqual(said);
    expect(await b.result('request.outcome', { sessionId, asked: 'page-1' })).toEqual(said);
    await waitFor(() => controllerOf(b.events(), 'turn.ended'), 'the turn to end');
    expect(fake.requests.filter((r) => r.messages.at(-1)?.content.includes('hi'))).toHaveLength(1);
  });

  it('repeats a refusal as the refusal it was', async () => {
    const { a, sessionId, send } = await chat();
    await send('page-1', 'command.invoke', { line: '/no-such-command' });
    const { reply } = await a.result('request.outcome', { sessionId, asked: 'page-1' });
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid' } });
  });

  it('waits for a command that is still asking its question', async () => {
    const { a, sessionId, send } = await chat();
    void send('page-1', 'command.invoke', { line: '/model' });
    const asked = await waitFor(() => controllerOf(a.events(), 'prompt.requested'), 'the question');
    let told: unknown;
    const telling = a.result('request.outcome', { sessionId, asked: 'page-1' }).then((r) => {
      told = r;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(told).toBeUndefined();
    await a.result('prompt.answer', { sessionId, promptId: asked.promptId, value: null });
    await telling;
    expect(told).toEqual({ reply: { ok: true, result: { ran: true } } });
  });

  it('knows nothing of a request it never had, a read, or one about another conversation', async () => {
    const { a, sessionId, send } = await chat();
    const other = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await send('page-1', 'queue.recall', {});
    await send('page-2', 'session.snapshot', {});
    expect(await a.result('request.outcome', { sessionId, asked: 'page-9' })).toEqual({ reply: null });
    expect(await a.result('request.outcome', { sessionId, asked: 'page-2' })).toEqual({ reply: null });
    expect(await a.result('request.outcome', { sessionId: other, asked: 'page-1' })).toEqual({ reply: null });
    expect(await a.result('request.outcome', { sessionId, asked: 'page-1' })).toEqual({
      reply: { ok: true, result: { text: null } },
    });
  });

  it('refuses a client that does not follow the conversation', async () => {
    const { sessionId, send } = await chat();
    await send('page-1', 'queue.recall', {});
    const r = await client().call('request.outcome', { sessionId, asked: 'page-1' });
    expect(r.ok === false && r.error.code).toBe('notFound');
  });

  describe('about a delete, which no client can follow', () => {
    const waited = (sessionId: string) => ({ deleted: 1, waited: [{ sessionId, items: ['two'] }] });
    /** A saved conversation nobody has open, in which "two" waits, and a delete of it under a request id. */
    function saved(sessionId: string, signIn?: string) {
      const save = () => store.saveSession({ id: sessionId, mode: 'chat', model: 'm', title: null, cwd: '/tmp/x' }, []);
      save();
      const queued = JSON.stringify([{ text: 'two' }]);
      store.changeQueue(store.loadSessionById(sessionId)?.uid ?? '', () => queued);
      const a = client(signIn);
      const remove = (requestId: string) =>
        a.conn.handle({ kind: 'request', requestId, method: 'sessions.delete', params: { sessionIds: [sessionId] } });
      return { a, save, remove };
    }

    it('repeats its reply, with the messages that waited, and leaves one saved again since alone', async () => {
      const { a, save, remove } = saved('s-again');
      await remove('page-1');
      save();
      a.conn.detach();
      expect(await client().result('request.outcome', { asked: 'page-1' })).toEqual({
        reply: { ok: true, result: waited('s-again') },
      });
      expect(store.hasSession('s-again')).toBe(true);
    });

    it('gives the messages to nobody else who deletes the conversation', async () => {
      const { remove } = saved('s-both');
      await remove('page-1');
      const other = await client().call('sessions.delete', { sessionIds: ['s-both'] });
      expect(other.ok === false && other.error.code).toBe('notFound');
    });

    it('lets the messages go after a minute, however often it is asked, and still says it was deleted', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { remove } = saved('s-minute');
        await remove('page-1');
        const b = client();
        vi.advanceTimersByTime(DELETED_KEPT_MS - 1);
        const early = await b.result('request.outcome', { asked: 'page-1' });
        expect(early).toEqual({ reply: { ok: true, result: waited('s-minute') } });
        vi.advanceTimersByTime(1);
        const late = await b.result('request.outcome', { asked: 'page-1' });
        expect(late).toEqual({ reply: { ok: true, result: { deleted: 1, waitedGone: true } } });
      } finally {
        vi.useRealTimers();
      }
    });

    it('is told to the browser that asked for it and to no other, which cannot stop it either', async () => {
      const { remove } = saved('s-mine', 'laptop');
      expect(await client('phone').result('request.outcome', { asked: 'page-1' })).toEqual({ reply: null });
      await remove('page-1');
      expect(await client('phone').result('request.outcome', { asked: 'page-1' })).toEqual({ reply: null });
      expect(await client('laptop').result('request.outcome', { asked: 'page-1' })).toEqual({
        reply: { ok: true, result: waited('s-mine') },
      });
    });

    it('refuses one that arrives after its page was told it never came', async () => {
      const { a, remove } = saved('s-late');
      expect(await a.result('request.outcome', { asked: 'page-1' })).toEqual({ reply: null });
      await remove('page-1');
      expect(store.hasSession('s-late')).toBe(true);
    });
  });

  it('repeats what an undo in the memories did to the browser that pressed it, and does not undo again', async () => {
    const facts = () => activeRecords().map((r) => r.text);
    for (const text of ['Likes tea.', 'Has a dog.']) addRecord({ text, source: 'user' });
    const a = client('laptop');
    const undo = { kind: 'request', requestId: 'page-1', method: 'memory.undo', params: {} } as const;
    await a.conn.handle(undo);
    expect(facts()).toEqual(['Likes tea.']);
    a.conn.detach();
    expect(await client('phone').result('request.outcome', { asked: 'page-1' })).toEqual({ reply: null });
    expect(await client('laptop').result('request.outcome', { asked: 'page-1' })).toEqual({
      reply: { ok: true, result: { notice: expect.stringContaining('Has a dog.') } },
    });
    expect(facts()).toEqual(['Likes tea.']);
  });

  it('undoes once for one id, however often that comes', async () => {
    for (const text of ['Rows on Sundays.', 'Has a boat.']) addRecord({ text, source: 'user' });
    const a = client('laptop');
    const undo = { kind: 'request', requestId: 'page-1', method: 'memory.undo', params: {} } as const;
    await a.conn.handle(undo);
    await a.conn.handle(undo);
    const facts = activeRecords().map((r) => r.text);
    expect([facts.includes('Rows on Sundays.'), facts.includes('Has a boat.')]).toEqual([true, false]);
    const replies = a.frames.filter((f) => f.kind === 'reply');
    expect(replies).toHaveLength(2);
    expect(replies[1]).toEqual(replies[0]);
  });

  it('refuses an undo that arrives after its page was told it never came', async () => {
    addRecord({ text: 'Plays the cello.', source: 'user' });
    const a = client();
    expect(await a.result('request.outcome', { asked: 'page-1' })).toEqual({ reply: null });
    await a.conn.handle({ kind: 'request', requestId: 'page-1', method: 'memory.undo', params: {} });
    expect(activeRecords().map((r) => r.text)).toContain('Plays the cello.');
  });

  it('still knows the first of a long day of requests', async () => {
    const { a, sessionId, send } = await chat();
    for (let i = 0; i < 200; i++) await send(`page-${i}`, 'queue.recall', {});
    expect(await a.result('request.outcome', { sessionId, asked: 'page-0' })).not.toEqual({ reply: null });
  });
});

describe('a saved conversation whose messages are damaged', () => {
  /** Stored messages that do not parse, ones that are not a list, and a list with an entry that is not a message. */
  const DAMAGED: [why: string, messages: string][] = [
    ['cut in the middle of a string', '[{"role":"user","content":"cut of'],
    ['an object, not a list', '{"role":"user"}'],
    ['a list with a message that has no text', '[{"role":"user","content":"hi"},{"role":"assistant","content":null}]'],
    ['a list with a tool call that names no tool', '[{"role":"assistant","content":"","tool_calls":[{}]}]'],
    ['a list with tool calls that are not a list', '[{"role":"assistant","content":"","tool_calls":"x"}]'],
  ];
  let saved = 0;
  /** Saves a conversation in `cwd`, newer than every one saved before it, then overwrites its stored messages. */
  function save(cwd: string, messages?: string): string {
    saved += 1;
    const id = `${String(saved).padStart(4, '0')}-saved-in-the-hub-test`;
    store.saveSession({ id, mode: 'chat', model: 'small', title: `Saved ${saved}`, cwd }, [
      { role: 'user', content: 'hi' },
    ]);
    const db = store.getDb();
    db.prepare('UPDATE sessions SET updated = ? WHERE id = ?').run(Date.now() + saved * 1000, id);
    if (messages !== undefined) db.prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(messages, id);
    return id;
  }
  const storedMessages = (id: string) =>
    (store.getDb().prepare('SELECT messages FROM sessions WHERE id = ?').get(id) as { messages: string }).messages;
  const refusal = (id: string) => ({
    kind: 'reply',
    ok: false,
    error: { code: 'unavailable', message: store.damagedSessionText(id) },
  });

  it.each(DAMAGED)('Continue conversation (session.attach) says so when they are %s', async (_why, messages) => {
    const id = save(projectDir(), messages);
    const a = client();
    expect(await a.call('session.attach', { sessionId: id, afterSeq: 0 })).toMatchObject(refusal(id));
    // Nothing was opened or repaired, and the next try is told the same.
    expect(hub.live()).toEqual([]);
    expect(storedMessages(id)).toBe(messages);
    expect(await client().call('session.attach', { sessionId: id, afterSeq: 0 })).toMatchObject(refusal(id));
  });

  it.each(DAMAGED)('session.open with resume says so when they are %s', async (_why, messages) => {
    const cwd = projectDir();
    const id = save(cwd, messages);
    const a = client();
    expect(await a.call('session.open', { cwd, resume: id })).toMatchObject(refusal(id));
    expect(hub.live()).toEqual([]);
    // The refusal left nothing half open: a new conversation starts in the same folder.
    expect((await a.result('session.open', { cwd, mode: 'chat' })).sessionId).not.toBe(id);
  });

  it('session.open with continue names the damaged newest conversation, and opens no older one', async () => {
    const cwd = projectDir();
    const older = save(cwd);
    const newest = save(cwd, DAMAGED[0][1]);
    const a = client();
    // Projects ▸ Continue shows this message and no ids, so it has to say which conversation it found.
    const title = store.listSessions(undefined, 50).find((r) => r.id === newest)?.title;
    for (const [params, which] of [
      [{ cwd, continue: true }, 'The newest conversation in this folder is'],
      [{ cwd, continue: true, mode: 'chat' }, 'The newest chat conversation in this folder is'],
    ] as const) {
      const reply = await a.call('session.open', params);
      expect(reply.ok === false && reply.error).toEqual({
        code: 'unavailable',
        message: `${which} “${title}” (${newest.slice(0, 8)}). ${store.damagedSessionText(newest)}`,
      });
    }
    expect(hub.live()).toEqual([]);
    expect(newest).not.toBe(older);
  });

  it('Continue conversation passes on why the engine could not open a saved conversation', async () => {
    // The conversation's folder is now a file: it is inside the roots, so only the engine that opens it finds out.
    const folder = join(projectDir(), 'was-a-folder');
    writeFileSync(folder, 'not a folder any more');
    const id = save(folder);
    const reply = await client().call('session.attach', { sessionId: id, afterSeq: 0 });
    // Not the engine's own `notFound`: the conversation is saved, and that would tell a page it was deleted.
    expect(reply.ok === false && reply.error).toEqual({
      code: 'unavailable',
      message: `The folder ${folder} does not exist. Choose an existing folder.`,
    });
    expect(hub.live()).toEqual([]);
    // Two tabs asking at once share the one attempt, and are both told why.
    const replies = await Promise.all(
      [1, 2].map(() => client().call('session.attach', { sessionId: id, afterSeq: 0 })),
    );
    for (const r of replies) expect(r.ok === false && r.error.message).toContain('does not exist');
    // A conversation that was never saved is still "no such conversation".
    const unknown = await client().call('session.attach', { sessionId: 'never-saved-0000', afterSeq: 0 });
    expect(unknown.ok === false && unknown.error).toEqual({
      code: 'notFound',
      message: 'No conversation has that session id. Check the link.',
    });
  });

  it('names the folder of a conversation whose project was removed, and opens it once the folder is back', async () => {
    const folder = join(projectDir(), 'app');
    mkdirSync(folder);
    const id = save(folder);
    rmSync(folder, { recursive: true });
    const a = client();
    const reply = await a.call('session.attach', { sessionId: id, afterSeq: 0 });
    // Not `notFound`: that would tell a page the conversation itself is gone.
    expect(reply.ok === false && reply.error).toEqual({
      code: 'unavailable',
      message: `This conversation works in ${folder}, which is no longer there. Put the folder back, or add the project again under the same name, then try again.`,
    });
    expect((await a.call('turn.submit', { sessionId: id, text: 'hi' })).ok).toBe(false);
    expect(hub.live()).toEqual([]);
    mkdirSync(folder);
    expect((await a.call('session.attach', { sessionId: id, afterSeq: 0 })).ok).toBe(true);
  });

  it('names both steps for a folder that is gone and was outside the ones quail may use', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'quail-gone-')));
    const id = save(outside);
    rmSync(outside, { recursive: true });
    const reply = await client().call('session.attach', { sessionId: id, afterSeq: 0 });
    expect(reply.ok === false && reply.error).toEqual({
      code: 'untrusted',
      message: `This conversation works in ${outside}, which is no longer there, and is outside the folders quail may use here (${root}). To go on with it, put the folder back, then run this in a terminal: cd '${outside}' && quail --resume ${id.slice(0, 8)}`,
    });
  });

  it('names the folder of a conversation quail may not use here, and never runs a turn in it', async () => {
    const outside = mkdtempSync(join(tmpdir(), "quail-the owl's-"));
    const id = save(outside);
    const a = client();
    const reply = await a.call('session.attach', { sessionId: id, afterSeq: 0 });
    expect(reply.ok === false && reply.error.code).toBe('untrusted');
    const message = reply.ok === false ? reply.error.message : '';
    expect(message).toContain(`This conversation works in ${outside}, which is outside the folders quail may use here`);
    // quail works in the folder it is started in, so the step goes there first, and pastes as it is.
    const step = `cd '${outside.replace("'", "'\\''")}' && quail --resume ${id.slice(0, 8)}`;
    expect(message.endsWith(`run this in a terminal: ${step}`)).toBe(true);
    const there = execFileSync('/bin/sh', ['-c', step.replace(/quail --resume .*/, 'pwd -P')], { encoding: 'utf8' });
    expect(there.trim()).toBe(realpathSync(outside));
    expect((await a.call('turn.submit', { sessionId: id, text: 'hi' })).ok).toBe(false);
    expect(hub.live()).toEqual([]);
  });

  it('a prefix of a saved id names no conversation, and starts none', async () => {
    const id = save(projectDir());
    const damaged = save(projectDir(), DAMAGED[0][1]);
    const a = client();
    for (const prefix of [id.slice(0, -2), damaged.slice(0, -2)]) {
      const reply = await a.call('session.attach', { sessionId: prefix, afterSeq: 0 });
      expect(reply.ok === false && reply.error).toEqual({
        code: 'notFound',
        message: 'No conversation has that session id. Check the link.',
      });
    }
    expect(hub.live()).toEqual([]);
  });
});

describe('an observer of the session hub', () => {
  const kindOf = (e: ObservedEvent) => e.frame.controller?.kind;
  const ended = (events: EventFrame[]) => events.filter((f) => f.controller?.kind === 'turn.ended').length;

  it('an observer sees an approval in a conversation no client follows', async () => {
    const cwd = projectDir();
    scriptApprovalTurn(cwd);
    const seen: ObservedEvent[] = [];
    const clientsWhenAsked: number[] = [];
    hub.observe((e) => {
      seen.push(e);
      if (kindOf(e) === 'approval.requested') clientsWhenAsked.push(hub.live()[0]?.clients ?? -1);
    });
    const a = client();
    const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'edit it' });
    a.conn.detach();

    const asked = await waitFor(() => seen.find((e) => kindOf(e) === 'approval.requested'), 'the observed approval');
    expect(asked).toMatchObject({ sessionId, cwd, frame: { kind: 'event', sessionId } });
    expect(clientsWhenAsked).toEqual([0]);
  });

  it('an observer sees each frame once however many clients follow', async () => {
    const cwd = projectDir();
    scriptApprovalTurn(cwd);
    const seen: ObservedEvent[] = [];
    hub.observe((e) => seen.push(e));
    const a = client();
    const b = client();
    const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    await a.result('turn.submit', { sessionId, text: 'edit it' });
    const asked = await waitFor(() => controllerOf(b.events(), 'approval.requested'), 'b to see the approval');
    await a.result('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'yes' });
    await waitFor(() => (ended(b.events()) === 1 ? true : undefined), 'the turn to end');

    expect(seen.map((e) => e.frame.seq)).toEqual(a.events().map((f) => f.seq));
    expect(seen.map((e) => e.frame.seq)).toEqual(b.events().map((f) => f.seq));
    expect(seen.filter((e) => kindOf(e) === 'approval.requested')).toHaveLength(1);
    expect(seen.filter((e) => kindOf(e) === 'approval.answered')).toHaveLength(1);
  });

  it("a reopened conversation's history is not told to an observer, and what happens next is", async () => {
    const cwd = projectDir();
    fake.script = [{ content: 'Hello.' }, { content: 'Again.' }];
    const first = client();
    const sessionId = (await first.result('session.open', { cwd, mode: 'chat' })).sessionId as string;
    await first.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => controllerOf(first.events(), 'turn.ended'), 'the turn to end');
    await hub.closeAll();

    hub = new SessionHub({ config: testConfig(), roots: [root] });
    const seen: (string | undefined)[] = [];
    hub.observe((e) => seen.push(kindOf(e)));
    const a = client();
    await a.result('session.open', { cwd, mode: 'chat', resume: sessionId });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the history to arrive');
    expect(seen.filter((kind) => kind?.startsWith('turn.'))).toEqual([]);

    await a.result('turn.submit', { sessionId, text: 'again' });
    await waitFor(() => (ended(a.events()) === 2 ? true : undefined), 'the new turn to end');
    expect(seen.filter((kind) => kind === 'turn.started' || kind === 'turn.ended')).toEqual([
      'turn.started',
      'turn.ended',
    ]);
  });

  it('an observer does not keep a conversation open', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], idleCloseMs: 50 });
    const seen: ObservedEvent[] = [];
    hub.observe((e) => seen.push(e));
    fake.script = [{ content: 'Hello.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    a.conn.detach();

    await waitFor(() => (hub.live().length === 0 ? true : undefined), 'the idle conversation to close');
    expect(seen.some((e) => e.sessionId === sessionId && kindOf(e) === 'turn.ended')).toBe(true);
  });

  it('unsubscribing stops delivery', async () => {
    const seqs: number[] = [];
    const stop = hub.observe((e) => seqs.push(e.frame.seq));
    fake.script = [{ content: 'Hello.' }, { content: 'Again.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => (ended(a.events()) === 1 ? true : undefined), 'the first turn to end');
    const before = [...seqs];
    expect(before.length).toBeGreaterThan(0);

    stop();
    await a.result('turn.submit', { sessionId, text: 'again' });
    await waitFor(() => (ended(a.events()) === 2 ? true : undefined), 'the second turn to end');
    expect(seqs).toEqual(before);
  });

  it('an observer that throws misses nothing for clients or other observers', async () => {
    hub.observe(() => {
      throw new Error('a broken observer');
    });
    const seqs: number[] = [];
    hub.observe((e) => seqs.push(e.frame.seq));
    fake.script = [{ content: 'Hello.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(seqs).toEqual(a.events().map((f) => f.seq));
  });

  it("an observer gets its own copy of each frame, so it can't change what clients are sent", async () => {
    const kinds: (string | undefined)[] = [];
    hub.observe((e) => {
      kinds.push(kindOf(e));
      e.frame.seq = 0;
      delete e.frame.controller;
      delete e.frame.event;
    });
    fake.script = [{ content: 'Hello.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => (kinds.includes('turn.ended') ? true : undefined), 'the observer to see the turn end');

    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    expect(a.events().length).toBeGreaterThan(0);
    expect(b.events().map((f) => f.seq)).toEqual(a.events().map((f) => f.seq));
    for (const f of [...a.frames, ...b.frames]) expect(decodeFrame(JSON.stringify(f)).ok).toBe(true);
  });
});

describe('the 3D viewer through the hub', () => {
  const cube = join(__dirname, 'fixtures', 'model3d', 'cube.stl');

  /** A conversation with cube.stl open (by /view3d), and a viewer following it that can take binary. */
  async function withPart(dir = projectDir(), file = 'cube.stl') {
    copyFileSync(cube, join(dir, file));
    const owner = client();
    const sessionId = (await owner.result('session.open', { cwd: dir, mode: 'chat' })).sessionId as string;
    await owner.result('command.invoke', { sessionId, line: `/view3d ${file}` });
    const viewer = new FakeViewer(hub, { maxBinaryBytes: 64 << 20 });
    await viewer.attach(sessionId);
    return { owner, viewer, sessionId };
  }

  it('viewer.mesh sends the reply then one binary message to the asking client only', async () => {
    const { owner, viewer, sessionId } = await withPart();
    const other = new FakeViewer(hub, { maxBinaryBytes: 64 << 20 });
    await other.attach(sessionId);
    const reply = await viewer.call('viewer.mesh', { sessionId });
    if (!reply.ok) throw new Error(reply.error.message);
    const at = viewer.log.indexOf(reply);
    const next = viewer.log[at + 1];
    expect(next && 'binary' in next).toBe(true);
    expect(viewer.binaries).toHaveLength(1);
    const part = decodePart(viewer.binaries[0]);
    expect(part.faces).toHaveLength(6);
    expect(reply.result).toEqual({ meshId: part.meshId, bytes: viewer.binaries[0].byteLength });
    expect(other.binaries).toHaveLength(0);
    expect(owner.frames.some((f) => !('kind' in f))).toBe(false);
  });

  it('viewer.mesh is refused for a session the client does not follow', async () => {
    const { sessionId } = await withPart();
    const stranger = new FakeViewer(hub, { maxBinaryBytes: 64 << 20 });
    const reply = await stranger.call('viewer.mesh', { sessionId });
    expect(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.error.code).toBe('notFound');
    expect(stranger.binaries).toHaveLength(0);
    for (const method of ['viewer.select', 'viewer.camera', 'viewer.clip', 'viewer.flag', 'viewer.snapshot']) {
      const refused = await stranger.call(method, { sessionId, selection: ['f1'] });
      expect(refused.ok, method).toBe(false);
    }
  });

  it('a client attaching late gets viewer.scene in its snapshot', async () => {
    const { owner, sessionId } = await withPart();
    expect(controllerOf(owner.events(), 'viewer.scene')).toBeDefined();
    const late = new FakeViewer(hub);
    const attached = (await late.attach(sessionId)) as {
      viewer?: { scene: { file: { path: string } }; meshId: string };
    };
    expect(attached.viewer?.scene.file.path).toMatch(/cube\.stl$/);
    expect(attached.viewer?.meshId).toMatch(/^[0-9a-f]{32}$/);
    // The scene is state, not history: the attach snapshot carries it, so no viewer.scene frame is replayed.
    expect(late.scenes()).toHaveLength(0);
  });

  it('viewer.camera, viewer.select and viewer.flag change the scene and announce it to every follower', async () => {
    const { owner, viewer, sessionId } = await withPart();
    const camera = { azimuth: 10, elevation: 20, distance: 5, target: [0.5, 0.5, 0.5], projection: 'orthographic' };
    expect((await viewer.call('viewer.camera', { sessionId, camera })).ok).toBe(true);
    expect((await viewer.call('viewer.select', { sessionId, selection: ['f2', 'e1'] })).ok).toBe(true);
    const added = await viewer.call('viewer.flag', { sessionId, target: 'f2', text: 'Look here' });
    expect(added.ok && added.result).toEqual({ id: 1 });
    expect((await viewer.call('viewer.flag', { sessionId, id: 1, text: 'Look there' })).ok).toBe(true);
    const latest = (c: { scenes(): { scene: unknown }[] }) => c.scenes().at(-1)?.scene as Record<string, unknown>;
    for (const follower of [
      viewer,
      { scenes: () => owner.events().flatMap((f) => (f.controller?.kind === 'viewer.scene' ? [f.controller] : [])) },
    ]) {
      const scene = latest(follower);
      expect(scene.camera).toEqual(camera);
      expect(scene.selection).toEqual(['f2', 'e1']);
      expect(scene.flags).toEqual([{ id: 1, target: 'f2', text: 'Look there' }]);
    }
    expect((await viewer.call('viewer.flag', { sessionId, id: 1, remove: true })).ok).toBe(true);
    expect(latest(viewer).flags).toEqual([]);
  });

  it('viewer.clip sets and clears the scene clip and announces it to every follower', async () => {
    const { owner, viewer, sessionId } = await withPart();
    const clip = { axis: 'y', position: 0.25, flip: true };
    expect((await viewer.call('viewer.clip', { sessionId, clip })).ok).toBe(true);
    const ownerScenes = () =>
      owner.events().flatMap((f) => (f.controller?.kind === 'viewer.scene' ? [f.controller] : []));
    expect(viewer.scenes().at(-1)?.scene).toHaveProperty('clip', clip);
    expect(ownerScenes().at(-1)?.scene).toHaveProperty('clip', clip);
    expect((await viewer.call('viewer.clip', { sessionId, clip: null })).ok).toBe(true);
    expect(viewer.scenes().at(-1)?.scene).not.toHaveProperty('clip');
  });

  it('viewer.clip is refused for a session the client does not follow, and out of range is invalid', async () => {
    const { viewer, sessionId } = await withPart();
    const stranger = new FakeViewer(hub);
    const refused = await stranger.call('viewer.clip', { sessionId, clip: null });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('notFound');
    const before = viewer.scenes().length;
    const reply = await viewer.call('viewer.clip', { sessionId, clip: { axis: 'z', position: 1.5, flip: false } });
    expect(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.error.code).toBe('invalid');
    expect(viewer.scenes()).toHaveLength(before);
  });

  it('viewer.select with an unknown piece is an invalid reply and changes nothing', async () => {
    const { viewer, sessionId } = await withPart();
    const before = viewer.scenes().length;
    const reply = await viewer.call('viewer.select', { sessionId, selection: ['f2', 'f9999'] });
    expect(reply.ok).toBe(false);
    if (!reply.ok) {
      expect(reply.error.code).toBe('invalid');
      expect(reply.error.message).toMatch(/f9999/);
      expect(reply.error.message).toMatch(/f1 to f6/);
    }
    expect(viewer.scenes()).toHaveLength(before);
    const flag = await viewer.call('viewer.flag', { sessionId, target: 'e999', text: 'no' });
    expect(flag.ok).toBe(false);
    expect(viewer.scenes()).toHaveLength(before);
  });

  it('a scene announced before any turn does not make an attach from 0 reset and lose the frames after it', async () => {
    const dir = projectDir();
    copyFileSync(cube, join(dir, 'cube.stl'));
    const owner = client();
    const sessionId = (await owner.result('session.open', { cwd: dir, mode: 'chat' })).sessionId as string;
    // viewer.scene (not kept for replay) takes the first seq; the command's output (kept) comes after it.
    await owner.result('command.invoke', { sessionId, line: '/view3d cube.stl' });
    const seqs = owner.events().map((f) => f.controller?.kind);
    expect(seqs).toEqual(['viewer.scene', 'command.output']);
    const late = client();
    const attached = await late.result('session.attach', { sessionId, afterSeq: 0 });
    expect(attached.reset).toBeUndefined();
    expect(late.events().map((f) => f.controller?.kind)).toEqual(['command.output']);
  });

  it('viewer.flag takes target and text, id and text, or id and remove, and nothing else', async () => {
    const { viewer, sessionId } = await withPart();
    for (const params of [{}, { target: 'f1' }, { id: 1 }, { target: 'f1', id: 1, text: 'x' }, { remove: true }]) {
      const reply = await viewer.call('viewer.flag', { sessionId, ...params });
      expect(reply.ok, JSON.stringify(params)).toBe(false);
      if (!reply.ok) expect(reply.error.code).toBe('invalid');
    }
    const unknown = await viewer.call('viewer.flag', { sessionId, id: 7, remove: true });
    expect(!unknown.ok && unknown.error.message).toMatch(/no flag 7/);
  });

  it('a part a deny rule covers is never sent to a client: no scene, and viewer.mesh refused in words', async () => {
    await hub.closeAll();
    hub = new SessionHub({
      config: { ...testConfig(), permissions: { ...DEFAULTS.permissions, deny: ['read_file(secret/**)'] } },
      roots: [root],
    });
    const dir = projectDir();
    mkdirSync(join(dir, 'secret'));
    const { owner, viewer, sessionId } = await withPart(dir, 'secret/cube.stl');
    // Clients start with no scene and are never sent one for this part.
    expect(owner.events().filter((f) => f.controller?.kind === 'viewer.scene')).toEqual([]);
    expect(viewer.scenes()).toEqual([]);
    const attached = (await new FakeViewer(hub).attach(sessionId)) as { viewer?: unknown };
    expect(attached.viewer).toEqual({ scene: null, meshId: null });
    const reply = await viewer.call('viewer.mesh', { sessionId });
    expect(reply.ok).toBe(false);
    if (!reply.ok) {
      expect(reply.error.code).toBe('untrusted');
      expect(reply.error.message).toMatch(/deny rule/);
    }
    expect(viewer.binaries).toHaveLength(0);
    const select = await viewer.call('viewer.select', { sessionId, selection: ['f1'] });
    expect(!select.ok && select.error.code).toBe('untrusted');
  });
});

describe('MCP servers', () => {
  it('opens no session until the MCP servers have started, since their tools are part of its prefix', async () => {
    let up: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      up = resolve;
    });
    const mcp: McpHost = {
      ready,
      status: () => [],
      reload: async () => [],
      applySwitches: async () => {},
      stopUnused: () => {},
      stop: () => {},
    };
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], mcp });
    const a = client();
    const opening = a.call('session.open', { cwd: projectDir(), mode: 'chat' });
    await new Promise((r) => setTimeout(r, 50));
    expect(a.frames.filter((f) => f.kind === 'reply')).toEqual([]);
    // Data methods don't wait: the Extensions page can show the servers starting.
    expect((await a.call('extensions.list', {})).ok).toBe(true);
    up();
    expect((await opening).ok).toBe(true);
  });

  it('opens a session once the cap has passed when a server never finishes starting', async () => {
    const config = testConfig();
    const script = join(__dirname, 'fixtures', 'fake-mcp.mjs');
    config.mcp.servers.stuck = {
      command: process.execPath,
      args: [script],
      env: { FAKE_MCP_TOOLS: 'hang' },
      startup_timeout: 600,
    };
    const mcp = createMcpHost(config, 200);
    try {
      await hub.closeAll();
      hub = new SessionHub({ config, roots: [root], mcp });
      const begun = Date.now();
      expect((await client().call('session.open', { cwd: projectDir(), mode: 'chat' })).ok).toBe(true);
      expect(Date.now() - begun).toBeLessThan(5000);
      expect(mcp.status()).toMatchObject([{ name: 'stuck', state: 'starting' }]);
    } finally {
      mcp.stop();
    }
  });
});

describe('todos.set (protocol 1.24)', () => {
  /** A client on a real channel, so its frames are decoded and checked as a page's are. */
  function channel(o: { signedIn?: () => boolean } = {}) {
    const replies: ReplyFrame[] = [];
    const state = { closed: false };
    let receive: (text: string) => void = () => {};
    const port: FramePort = {
      post: (text) => {
        const frame = JSON.parse(text) as Frame;
        if (frame.kind === 'reply') replies.push(frame);
      },
      onMessage: (fn) => {
        receive = fn;
      },
      onClose: () => {},
      close: () => {
        state.closed = true;
      },
    };
    serveChannel(port, hub, { operator: false, ...o });
    const hello = () =>
      receive(
        JSON.stringify({
          kind: 'hello',
          protocol: PROTOCOL,
          client: { name: 't', version: '0' },
          requires: [],
        }),
      );
    const set = (params: string) =>
      receive(`{"kind":"request","requestId":"t${++nextRequest}","method":"todos.set","params":${params}}`);
    return { replies, state, hello, set };
  }
  const doneOf = (id: number) => store.listTodos(true).find((t) => t.id === id)?.done;

  it('ticks and unticks a todo for any client, and answers with the todo as it is now', async () => {
    const id = store.addTodo('Order seed', '2026-12-26');
    const plain = store.addTodo('Clean the gutters');
    const [a, b] = [client(), client()];
    const before = Date.now();
    const answer = await a.result('todos.set', { id, done: true });
    expect(answer).toEqual({
      todo: { id, text: 'Order seed', due: '2026-12-26', done: true },
      at: expect.any(Number),
    });
    // The engine's own time of the change, for a page to set beside the times of the frames.
    expect(answer.at).toBeGreaterThanOrEqual(before);
    expect(answer.at).toBeLessThanOrEqual(Date.now());
    // A second window whose card still shows it open.
    expect(await b.result('todos.set', { id, done: true })).toMatchObject({ todo: { done: true } });
    expect(doneOf(id)).toBe(1);
    expect(await b.result('todos.set', { id, done: false })).toMatchObject({ todo: { done: false } });
    expect(doneOf(id)).toBe(0);
    expect(await a.result('todos.set', { id: plain, done: false })).toEqual({
      todo: { id: plain, text: 'Clean the gutters', done: false },
      at: expect.any(Number),
    });
    // Nothing is said in any conversation: the model sees the change the next time it lists.
    expect([...a.events(), ...b.events()]).toEqual([]);
  });

  it('answers notFound for a todo deleted since, without its words, and changes no other', async () => {
    const [id, other] = [store.addTodo('Secret errand'), store.addTodo('Clean')];
    store.deleteTodo(id);
    const reply = await client().call('todos.set', { id, done: true });
    expect(reply).toMatchObject({
      ok: false,
      error: { code: 'notFound', message: 'This todo is no longer on your list.' },
    });
    expect(doneOf(other)).toBe(0);
  });

  it('refuses anything but a whole positive id and a yes or no before the store is touched', () => {
    const id = store.addTodo('Feed');
    const wrong = [
      `{"id":"${id}","done":true}`,
      `{"id":-${id},"done":true}`,
      '{"id":0,"done":true}',
      `{"id":${id}.5,"done":true}`,
      '{"id":9007199254740992,"done":true}',
      '{"id":1e999,"done":true}',
      '{"id":null,"done":true}',
      `{"id":[${id}],"done":true}`,
      '{"done":true}',
      `{"id":${id}}`,
      `{"id":${id},"done":1}`,
      `{"id":${id},"done":"true"}`,
      `{"id":${id},"done":true,"text":"x"}`,
      '[]',
    ];
    const write = vi.spyOn(store.getDb(), 'prepare');
    for (const params of wrong) {
      const c = channel();
      c.hello();
      c.set(params);
      expect(c.replies, params).toMatchObject([{ ok: false, error: { code: 'invalid' } }]);
    }
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
    expect(doneOf(id)).toBe(0);
  });

  it('is refused to a client that may not change data: one signed out, and one that has not said hello', async () => {
    const id = store.addTodo('Feed');
    let signedIn = true;
    const out = channel({ signedIn: () => signedIn });
    out.hello();
    signedIn = false;
    out.set(`{"id":${id},"done":true}`);
    expect(out.state.closed).toBe(true);
    const early = channel();
    early.set(`{"id":${id},"done":true}`);
    await vi.waitFor(() => expect(early.replies).toMatchObject([{ ok: false, error: { code: 'invalid' } }]));
    expect(doneOf(id)).toBe(0);
  });
});

describe('an act for the owner in a chat, through the hub', () => {
  /** The assistant's reminders tool is the Mac's alone, and CI runs on Linux. */
  const realPlatform = process.platform;
  const pretendPlatform = (platform: NodeJS.Platform) =>
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  afterEach(() => {
    pretendPlatform(realPlatform);
    noStandIns();
  });

  it('asks with the card of what it would do, and the row after it names that act, until the id is another one’s', async () => {
    pretendPlatform('darwin');
    const act = standIn('event.add');
    const config = testConfig();
    const freshHub = async () => {
      await hub.closeAll();
      hub = new SessionHub({ config: { ...config, assistant: { ...config.assistant, on: true } }, roots: [root] });
    };
    await freshHub();
    const when = `${new Date().getFullYear() + 1}-06-01 10:00`;
    fake.script = [
      { tool_calls: [{ function: { name: 'reminders', arguments: { action: 'add_event', title: 'Dentist', when } } }] },
      { content: 'Added.' },
    ];
    const a = client();
    const cwd = projectDir();
    const { sessionId } = (await a.result('session.open', { cwd, mode: 'chat' })) as { sessionId: string };
    await a.result('turn.submit', { sessionId, text: 'put the dentist in for June' });
    const asked = await waitFor(() => controllerOf(a.events(), 'approval.requested'), 'the approval');
    expect(asked.shown).toMatchObject({ title: 'Add an event: Dentist' });
    // The card takes the place of the tool's own preview and of the call's arguments.
    expect(asked).not.toHaveProperty('preview');
    expect(asked).not.toHaveProperty('args');
    await a.result('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'yes' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(act.did).toHaveLength(1);
    const ended = a.events().find((f) => f.event?.type === 'tool_end')?.event as { result: Record<string, unknown> };
    expect(ended.result.effect).toBe(act.did[0].id);
    expect(ended.result).not.toHaveProperty('effectKey');
    for (const f of a.frames) expect(decodeFrame(JSON.stringify(f)).ok).toBe(true);
    const { receipts } = (await a.result('assistant.receipts', { ids: [act.did[0].id] })) as {
      receipts: Array<{ id: number; state: string; can: string[] }>;
    };
    expect(receipts).toMatchObject([{ id: act.did[0].id, state: 'done' }]);

    // Opened again it names the same row; once the database holds another row by that id, it names none.
    const effectOf = async (c: ReturnType<typeof client>) => {
      await c.result('session.open', { cwd, mode: 'chat', resume: sessionId });
      const replayed = await waitFor(() => c.events().find((f) => f.event?.type === 'tool_end'), 'the replayed row');
      return (replayed.event as { result: Record<string, unknown> }).result.effect;
    };
    await freshHub();
    expect(await effectOf(client())).toBe(act.did[0].id);
    await freshHub();
    // The rows are frozen once written, so the conversation's key is the one changed: the two no longer agree, as after
    // a put-back copy that gave the id to another act.
    const saved = store.loadSessionById(sessionId);
    if (!saved) throw new Error('the conversation was not saved');
    const elsewhere = saved.messages.map((m) =>
      'effectKey' in m ? { ...m, effectKey: 'an act of the older copy' } : m,
    );
    expect(elsewhere).not.toEqual(saved.messages);
    store.saveSession({ id: sessionId, mode: 'chat', model: saved.model, title: saved.title, cwd }, elsewhere);
    expect(await effectOf(client())).toBeUndefined();
  });
});
