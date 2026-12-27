import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { type HostOptions, SessionHost } from '../src/engine/host';
import { savedQueue } from '../src/engine/input';
import type { Frame } from '../src/engine/protocol/frames';
import { stripContext } from '../src/interaction/strip';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { agentsDir, commandsDir, skillsDir } from '../src/paths';
import { trustProject } from '../src/settings';
import { autoModeWarning, CONTAINER_AUTO_WARNING } from '../src/startup';
import { loadSessionById } from '../src/store/db';
import { FakeOllama } from './fake-ollama';

/**
 * Slash commands typed on a page (command.invoke), where the terminal's guarantees have to be made again: a question
 * stays open while messages go on being sent, several devices share a conversation, and Stop keeps the queue.
 */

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
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-commands-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
});
afterAll(() => fake.close());

beforeEach(() => {
  fake.reset();
  frames = [];
  host = newHost();
});
afterEach(async () => {
  await host.closeAll();
});

function newHost(over: Partial<HostOptions> = {}): SessionHost {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: true,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models,
    // /model lists what the owner's llama-server offers: a port nothing answers on, never the real one.
    local: { ...DEFAULTS.local, start: false, port: 9 },
    memory: { capture: 'off', remote: '' },
  };
  return new SessionHost({
    config,
    send: (f) => frames.push(f),
    offeredModels: async () => ({ ids: ['small', 'big'] }),
    ...over,
  });
}

/** Sends a request and resolves with its reply, once the host has answered it. */
async function call(method: RequestFrame['method'], params: Record<string, unknown>): Promise<ReplyFrame> {
  nextRequest += 1;
  const requestId = `r${nextRequest}`;
  await host.handle({ kind: 'request', requestId, method, params } as RequestFrame);
  return frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === requestId)!;
}

function controllers<K extends Controller['kind']>(kind: K): Extract<Controller, { kind: K }>[] {
  return frames.flatMap((f) =>
    f.kind === 'event' && f.controller?.kind === kind ? [f.controller as Extract<Controller, { kind: K }>] : [],
  );
}

const noticeEvents = () => frames.flatMap((f) => (f.kind === 'event' && f.event?.type === 'notice' ? [f.event] : []));
/** What was said, without what every auto conversation starts with where there is no macOS sandbox. */
const notices = () =>
  noticeEvents()
    .map((e) => e.text)
    .filter((text) => text !== CONTAINER_AUTO_WARNING);

async function waitFor<T>(pick: () => T | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const found = pick();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const turnsEnded = (count: number) => waitFor(() => controllers('turn.ended').length >= count, `turn ${count} to end`);

/** Opens a code conversation in `cwd` and resolves with its id. */
async function open(cwd: string, mode: 'chat' | 'code' = 'code'): Promise<string> {
  const opened = await call('session.open', { cwd, mode });
  if (!opened.ok) throw new Error(opened.error.message);
  return (opened.result as { sessionId: string }).sessionId;
}

/** A code conversation in a project where a.txt says v1 and b.txt says bee, with auto mode on. */
async function openProject() {
  const cwd = mkdtempSync(join(tmpdir(), 'quail-commands-proj-'));
  writeFileSync(join(cwd, 'a.txt'), 'v1\n');
  writeFileSync(join(cwd, 'b.txt'), 'bee\n');
  const sessionId = await open(cwd);
  await call('session.setAuto', { sessionId, auto: true });
  const read = (file: string) => readFileSync(join(cwd, file), 'utf8').trim();
  return { cwd, sessionId, read };
}

const toolCall = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

/** The replies of a turn that changes `file` from `from` to `to`. */
const editing = (file: string, from: string, to: string) => [
  toolCall('read_file', { path: file }),
  toolCall('edit_file', { path: file, old_string: from, new_string: to }),
  { content: `Edited ${file}.` },
];

/** Types a command that asks something, and resolves with its question and its reply to come. */
async function ask(sessionId: string, line: string) {
  const before = controllers('prompt.requested').length;
  const done = call('command.invoke', { sessionId, line });
  const asked = await waitFor(() => controllers('prompt.requested')[before], `${line} to ask`);
  const answer = (value: string | null) => call('prompt.answer', { sessionId, promptId: asked.promptId, value });
  return { asked, answer, done };
}

/** A message sent while a question is open: its turn stays at its first request until `finish`. */
async function turnUnderWay(sessionId: string, text: string) {
  const sent = fake.requests.length;
  fake.responder = () => ({ content: 'Working on it. '.repeat(20), delayMs: 20 });
  await call('turn.submit', { sessionId, text });
  await waitFor(() => fake.requests.length > sent, 'the turn to ask the model');
}

/** What the owner's messages were in the newest request. */
const userTexts = () =>
  fake.requests
    .at(-1)!
    .messages.filter((m) => m.role === 'user')
    .map((m) => stripContext(m.content));

describe('a choice made while a turn runs (#409)', { timeout: TIMEOUT_MS }, () => {
  it('/rewind leaves the files and the conversation alone, and says so', async () => {
    const { sessionId, read } = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);

    const rewind = await ask(sessionId, '/rewind');
    await turnUnderWay(sessionId, 'second change');
    await rewind.answer(rewind.asked.items[0].value);
    await rewind.done;
    expect(read('a.txt')).toBe('v2');
    expect(controllers('transcript.reset')).toEqual([]);
    expect(notices().at(-1)).toBe(
      'quail started working before /rewind could finish, so nothing was changed. Run /rewind again when quail is done.',
    );

    await turnsEnded(2);
    fake.responder = undefined;
    fake.script = [{ content: 'yes' }];
    await call('turn.submit', { sessionId, text: 'and now?' });
    await turnsEnded(3);
    expect(userTexts()).toEqual(['first change', 'second change', 'and now?']);
  });

  it('/rewind asks again after a whole turn ran while its list was open', async () => {
    const { sessionId, read } = await openProject();
    fake.script = [...editing('a.txt', 'v1', 'v2'), { content: 'Fine.' }];
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);
    const rewind = await ask(sessionId, '/rewind');
    await call('turn.submit', { sessionId, text: 'is that right?' });
    await turnsEnded(2);
    await rewind.answer(rewind.asked.items[0].value);
    await rewind.done;
    expect(read('a.txt')).toBe('v2');
    expect(notices().at(-1)).toMatch(/^The conversation changed while quail was waiting, so nothing was changed\./);
  });

  it('/rewind leaves everything alone when the turn started while it asked about files changed outside quail', async () => {
    const { cwd, sessionId, read } = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);
    writeFileSync(join(cwd, 'a.txt'), 'mine\n');

    const rewind = await ask(sessionId, '/rewind');
    await rewind.answer(rewind.asked.items[0].value);
    const conflict = await waitFor(() => controllers('prompt.requested')[1], 'the question about a.txt');
    await turnUnderWay(sessionId, 'second change');
    await call('prompt.answer', { sessionId, promptId: conflict.promptId, value: 'overwrite' });
    await rewind.done;
    expect(read('a.txt')).toBe('mine');
    expect(controllers('transcript.reset')).toEqual([]);
    expect(notices().at(-1)).toMatch(/^quail started working before \/rewind could finish/);
  });

  it('a message sent while /rewind puts the files back waits for it, and then runs on the shorter conversation', async () => {
    const { sessionId, read } = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);

    const rewind = await ask(sessionId, '/rewind');
    await rewind.answer(rewind.asked.items[0].value);
    await waitFor(() => controllers('status.changed').at(-1)?.busy, '/rewind to hold the conversation');
    fake.script = [{ content: 'Hello.' }];
    const refused = await call('turn.submit', { sessionId, text: 'too soon' });
    expect(refused).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(await call('turn.submit', { sessionId, text: 'next', queue: true })).toMatchObject({
      ok: true,
      result: { queued: true },
    });
    await rewind.done;
    await turnsEnded(2);
    expect(read('a.txt')).toBe('v1');
    expect(userTexts()).toEqual(['next']);
  });

  it('/delete says the same, and deletes nothing', async () => {
    const { sessionId } = await openProject();
    fake.script = [{ content: 'one' }];
    await call('turn.submit', { sessionId, text: 'first' });
    await turnsEnded(1);
    const del = await ask(sessionId, '/delete');
    await turnUnderWay(sessionId, 'second');
    await del.answer('yes');
    await del.done;
    expect(controllers('transcript.reset')).toEqual([]);
    expect(notices().at(-1)).toMatch(/^quail started working before \/delete could finish/);
  });

  it('/undo leaves the file alone, and asks about the same change the next time', async () => {
    const { cwd, sessionId, read } = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);
    writeFileSync(join(cwd, 'a.txt'), 'mine\n');

    const undo = await ask(sessionId, '/undo');
    await turnUnderWay(sessionId, 'second');
    await undo.answer('overwrite');
    await undo.done;
    expect(read('a.txt')).toBe('mine');
    expect(notices().at(-1)).toMatch(/^quail started working before \/undo could finish/);

    await turnsEnded(2);
    const again = await ask(sessionId, '/undo');
    expect(again.asked.title).toContain("a.txt changed after quail's edit");
    await again.answer('overwrite');
    await again.done;
    expect(read('a.txt')).toBe('v1');
  });

  it('/undo asks about the same change again after the conversation was cut, never about the one before it', async () => {
    const { cwd, sessionId, read } = await openProject();
    fake.script = [...editing('b.txt', 'bee', 'wasp'), ...editing('a.txt', 'v1', 'v2'), { content: 'Fine.' }];
    for (const [i, text] of ['change b', 'change a', 'thanks'].entries()) {
      await call('turn.submit', { sessionId, text });
      await turnsEnded(i + 1);
    }
    writeFileSync(join(cwd, 'a.txt'), 'mine\n');
    const undo = await ask(sessionId, '/undo');
    await call('session.revise', { sessionId, action: 'delete', turn: 3 });
    await undo.answer('overwrite');
    await undo.done;
    expect(notices().at(-1)).toMatch(/so nothing was changed\. Run \/undo again\.$/);

    const again = await ask(sessionId, '/undo');
    expect(again.asked.title).toContain("a.txt changed after quail's edit");
    await again.answer('cancel');
    await again.done;
    expect([read('a.txt'), read('b.txt')]).toEqual(['mine', 'wasp']);
  });

  it('/undo puts a change it could not undo back under the ones made since', async () => {
    const { cwd, sessionId, read } = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);
    writeFileSync(join(cwd, 'a.txt'), 'mine\n');
    const undo = await ask(sessionId, '/undo');
    fake.script = editing('a.txt', 'mine', 'v3');
    await call('turn.submit', { sessionId, text: 'second change' });
    await turnsEnded(2);
    await undo.answer('overwrite');
    await undo.done;
    expect(read('a.txt')).toBe('v3');

    await call('command.invoke', { sessionId, line: '/undo' });
    expect(read('a.txt')).toBe('mine');
    const again = await ask(sessionId, '/undo');
    expect(again.asked.title).toContain("a.txt changed after quail's edit");
    await again.answer('overwrite');
    await again.done;
    expect(read('a.txt')).toBe('v1');
  });

  it.each(['/rewind', '/compact'])('%s does not send a message that Stop left waiting', async (line) => {
    const { sessionId, read } = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);
    await turnUnderWay(sessionId, 'second');
    await call('turn.submit', { sessionId, text: 'left waiting', queue: true });
    await call('turn.interrupt', { sessionId });
    await turnsEnded(2);
    fake.responder = undefined;
    fake.script = [
      { content: '{"task":"t","constraints":[],"decisions":[],"files":[],"progress":"p"}' },
      { content: 'Should not be asked.' },
    ];

    if (line === '/rewind') {
      const rewind = await ask(sessionId, line);
      await rewind.answer(rewind.asked.items.at(-1)!.value);
      await rewind.done;
      expect(read('a.txt')).toBe('v1');
    } else await call('command.invoke', { sessionId, line });
    await new Promise((r) => setTimeout(r, 50));
    expect(controllers('turn.started').map((t) => t.input)).toEqual(['first change', 'second']);
    expect(controllers('queue.updated').at(-1)?.items).toEqual(['left waiting']);
  });

  it.each(['/rewind', '/compact'])('%s sends the one written meanwhile, past one that Stop left', async (line) => {
    const { sessionId } = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);
    await turnUnderWay(sessionId, 'second');
    await call('turn.submit', { sessionId, text: 'left waiting', queue: true });
    await call('turn.interrupt', { sessionId });
    await turnsEnded(2);
    fake.responder = undefined;
    fake.script = [{ content: 'Fine.' }, { content: 'Should not be asked.' }];
    if (line === '/compact')
      fake.script.unshift({
        content: '{"task":"t","constraints":[],"decisions":[],"files":[],"progress":"p"}',
        delayMs: 40,
      });

    const rewind = line === '/rewind' ? await ask(sessionId, line) : undefined;
    const done = rewind?.done ?? call('command.invoke', { sessionId, line });
    await rewind?.answer(rewind.asked.items.at(-1)!.value);
    await waitFor(() => controllers('status.changed').at(-1)?.busy, `${line} to hold the conversation`);
    expect(await call('turn.submit', { sessionId, text: 'written meanwhile', queue: true })).toMatchObject({
      result: { queued: true },
    });
    await done;
    await turnsEnded(3);
    await new Promise((r) => setTimeout(r, 50));
    expect(controllers('turn.started').map((t) => t.input)).toEqual(['first change', 'second', 'written meanwhile']);
    expect(controllers('queue.updated').at(-1)).toMatchObject({ items: ['left waiting'], forOwner: [0] });
  });

  it('says to wait while the files go back, since Stop does not stop that', async () => {
    const { sessionId } = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);
    const rewind = await ask(sessionId, '/rewind');
    await rewind.answer(rewind.asked.items[0].value);
    await waitFor(() => controllers('status.changed').at(-1)?.busy, '/rewind to hold the conversation');
    const refusals = await Promise.all([
      call('command.invoke', { sessionId, line: '/clear' }),
      call('command.invoke', { sessionId, line: '/rewind' }),
      call('session.revise', { sessionId, action: 'retry' }),
    ]);
    await rewind.done;
    expect(refusals.map((r) => (r.ok ? '' : r.error.message))).toEqual([
      '/clear has to wait until quail has put the files back. Wait for it to finish.',
      'quail is already putting the files back. Wait for it to finish.',
      'quail is putting the files back. Wait for it to finish, then try again.',
    ]);
  });

  it('/model keeps the model the running turn is on, picked from the list or typed', async () => {
    let listed = () => {};
    const list = new Promise<void>((r) => {
      listed = r;
    });
    host = newHost({
      offeredModels: async () => {
        await list;
        return { ids: ['small', 'big'] };
      },
    });
    const { sessionId } = await openProject();
    const snapshot = () => call('session.snapshot', { sessionId });

    const picked = await ask(sessionId, '/model');
    const typed = call('command.invoke', { sessionId, line: '/model big' });
    await turnUnderWay(sessionId, 'hello');
    await picked.answer(picked.asked.items.find((i) => i.value === 'big')!.value);
    await picked.done;
    expect(await snapshot()).toMatchObject({ result: { model: 'small' } });
    expect(notices().at(-1)).toMatch(/^quail started working before \/model could finish/);
    listed();
    await typed;
    expect(await snapshot()).toMatchObject({ result: { model: 'small' } });
  });
});

describe('files that go back while something else happens (#456)', { timeout: TIMEOUT_MS }, () => {
  type History = Session['history'];

  /** Makes one step of the file history wait, as a big project does; `reached` resolves when it is asked for. */
  function hold(step: 'planRestore' | 'restore') {
    const { history } = (host as unknown as { live: { session: Session } }).live.session;
    let go = () => {};
    const released = new Promise<void>((r) => {
      go = r;
    });
    const reached = new Promise<void>((arrived) => {
      const real = history[step].bind(history) as (...args: unknown[]) => Promise<unknown>;
      history[step] = (async (...args: unknown[]) => {
        arrived();
        await released;
        return real(...args);
      }) as unknown as History['planRestore'] & History['restore'];
    });
    return { reached, go };
  }

  /** A turn that changed a.txt from v1 to v2. */
  async function changedOnce() {
    const project = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId: project.sessionId, text: 'first change' });
    await turnsEnded(1);
    return project;
  }

  it.each([
    ['the button', 'session.revise', { action: 'retry' }],
    ['/retry', 'command.invoke', { line: '/retry' }],
  ] as const)('a message sent while %s restores files waits, and goes once, after the retried one', async (...row) => {
    const [, method, params] = row;
    const { sessionId, read } = await changedOnce();
    const files = hold('restore');
    fake.script = [{ content: 'Again.' }, { content: 'Next.' }, { content: 'Should not be asked.' }];
    const retry = call(method, { sessionId, ...params });
    await files.reached;
    expect(await call('turn.submit', { sessionId, text: 'too soon' })).toMatchObject({
      ok: false,
      error: { code: 'busy' },
    });
    expect(await call('turn.submit', { sessionId, text: 'next', queue: true })).toMatchObject({
      result: { queued: true },
    });
    files.go();
    expect((await retry).ok).toBe(true);
    await turnsEnded(3);
    await new Promise((r) => setTimeout(r, 50));
    expect(controllers('turn.started').map((t) => t.input)).toEqual(['first change', 'first change', 'next']);
    expect(userTexts()).toEqual(['first change', 'next']);
    expect(read('a.txt')).toBe('v1');
  });

  it('Stop during a retry, before a file goes back, keeps the message and its answer, and sends nothing', async () => {
    const { sessionId, read } = await changedOnce();
    const files = hold('planRestore');
    const retry = call('session.revise', { sessionId, action: 'retry' });
    await files.reached;
    await call('turn.interrupt', { sessionId });
    files.go();
    const message = 'Stopped before it was sent, so the conversation is as it was.';
    expect(await retry).toMatchObject({ ok: false, error: { message } });
    expect(read('a.txt')).toBe('v2');
    expect(controllers('transcript.reset')).toEqual([]);
    expect(controllers('turn.started')).toHaveLength(1);
  });

  it('a conversation closed while /rewind compares the files changes none of them', async () => {
    const { sessionId, read } = await changedOnce();
    const rewind = await ask(sessionId, '/rewind');
    const files = hold('planRestore');
    await rewind.answer(rewind.asked.items[0].value);
    await files.reached;
    expect(await call('session.close', { sessionId })).toMatchObject({ ok: true, result: { closed: true } });
    files.go();
    await rewind.done;
    expect(read('a.txt')).toBe('v2');
  });

  describe('a command of the owner’s whose conversation is closed before it is ready', () => {
    beforeEach(() => {
      vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-commands-closing-')));
      mkdirSync(commandsDir(), { recursive: true });
      const shell = 'touch started; for i in $(seq 1 200); do [ -f go ] && break; sleep 0.02; done; echo ready';
      writeFileSync(join(commandsDir(), 'fix.md'), `Edit a.txt. !\`${shell}\`\n`);
    });
    afterEach(() => vi.unstubAllEnvs());

    /** Types /fix after a message and closes the conversation while its shell part runs, which `finish` lets end. */
    async function closedMeanwhile() {
      const opened = await openProject();
      fake.script = [{ content: 'Hi.' }];
      await call('turn.submit', { sessionId: opened.sessionId, text: 'hello' });
      await turnsEnded(1);
      fake.reset();
      frames = [];
      const typed = call('command.invoke', { sessionId: opened.sessionId, line: '/fix' });
      await waitFor(() => existsSync(join(opened.cwd, 'started')), 'the shell part');
      expect(await call('session.close', { sessionId: opened.sessionId })).toMatchObject({ ok: true });
      const finish = async () => {
        writeFileSync(join(opened.cwd, 'go'), '');
        const reply = await typed;
        await new Promise((r) => setTimeout(r, 100));
        return reply;
      };
      return { ...opened, finish };
    }
    /** It waits in the saved conversation as it was typed, and its page is told that it has it. */
    const kept = { ok: true, result: { ran: true, turn: true } };
    const waits = (id: string) => savedQueue(loadSessionById(id)?.queued ?? null).map(({ line, text }) => [line, text]);

    it('starts no turn, and waits there as it was typed', async () => {
      const { read, sessionId, finish } = await closedMeanwhile();
      fake.script = editing('a.txt', 'v1', 'v2');
      expect(await finish()).toMatchObject(kept);
      expect(waits(sessionId)).toEqual([['/fix', '']]);
      expect(controllers('turn.started')).toEqual([]);
      expect(fake.requests).toEqual([]);
      expect(read('a.txt')).toBe('v1');
    });

    it('leaves alone what was said since the conversation was opened again', async () => {
      const { cwd, sessionId, finish } = await closedMeanwhile();
      const again = await call('session.open', { cwd, mode: 'code', resume: sessionId });
      expect(again).toMatchObject({ ok: true, result: { sessionId } });
      fake.script = [{ content: 'Noted.' }, { content: 'Fixing.' }];
      await call('turn.submit', { sessionId, text: 'said since' });
      await turnsEnded(2); // the first is the one read back
      const reply = await finish();
      const saved = loadSessionById(sessionId)?.messages.map((m) => stripContext(m.content));
      expect(saved?.slice(-4)).toEqual(['hello', 'Hi.', 'said since', 'Noted.']);
      expect(fake.requests).toHaveLength(1);
      expect(reply).toMatchObject(kept);
      expect(waits(sessionId)).toEqual([['/fix', '']]);
    });
  });

  it.each(['planRestore', 'restore'] as const)(
    'a conversation closed during a retry (%s) waits for the files, and keeps its message',
    async (step) => {
      const { sessionId, read, cwd } = await changedOnce();
      const before = fake.requests.length;
      const files = hold(step);
      const retry = call('session.revise', { sessionId, action: 'retry' });
      await files.reached;
      const closing = call('session.close', { sessionId });
      expect(await Promise.race([closing, new Promise((r) => setTimeout(r, 50, 'still closing'))])).toBe(
        'still closing',
      );
      files.go();
      expect(await closing).toMatchObject({ ok: true });
      const at = read('a.txt');
      await retry;
      await new Promise((r) => setTimeout(r, 50));
      expect(read('a.txt')).toBe(at);
      // With the files back the message goes in as a stopped one, so that it still fits them.
      expect(controllers('turn.started')).toHaveLength(step === 'restore' ? 2 : 1);
      expect(fake.requests).toHaveLength(before);

      fake.script = [{ content: 'yes' }];
      const asked = fake.requests.length;
      await call('session.open', { cwd, mode: 'code', resume: sessionId });
      await call('turn.submit', { sessionId, text: 'still there?' });
      await waitFor(() => fake.requests.length > asked, 'the reopened conversation to ask');
      expect(userTexts()).toEqual(['first change', 'still there?']);
    },
  );
});

describe('/undo, /rewind and /retry while something else happens to the files (#492)', { timeout: TIMEOUT_MS }, () => {
  type History = Session['history'];
  const history = () => (host as unknown as { live: { session: Session } }).live.session.history;

  /** A turn that changed a.txt and then b.txt, which the owner has saved since. */
  async function changedTwice() {
    const project = await openProject();
    fake.script = [...editing('a.txt', 'v1', 'v2').slice(0, 2), ...editing('b.txt', 'bee', 'cee')];
    await call('turn.submit', { sessionId: project.sessionId, text: 'change both' });
    await turnsEnded(1);
    writeFileSync(join(project.cwd, 'b.txt'), 'mine\n');
    return project;
  }

  it('a second /undo is refused while the first one asks, and works once that is answered', async () => {
    const { sessionId, read } = await changedTwice();
    const first = await ask(sessionId, '/undo');
    await call('command.invoke', { sessionId, line: '/undo' });
    expect([read('a.txt'), read('b.txt')]).toEqual(['v2', 'mine']);
    expect(controllers('prompt.requested')).toHaveLength(1);
    expect(notices().at(-1)).toMatch(/^\/undo is still asking about .*b\.txt\. Answer that first\.$/);

    await first.answer('cancel');
    await first.done;
    await call('command.invoke', { sessionId, line: '/undo' });
    expect([read('a.txt'), read('b.txt')]).toEqual(['v1', 'mine']);
  });

  it('two typed at once, before the first one asks, change nothing without a question either', async () => {
    const { sessionId, read } = await changedTwice();
    const first = ask(sessionId, '/undo');
    await call('command.invoke', { sessionId, line: '/undo' });
    await (await first).answer('cancel');
    await (await first).done;
    expect([read('a.txt'), read('b.txt')]).toEqual(['v2', 'mine']);
  });

  it('/undo in a conversation /clear has started is not held up by a question from before it', async () => {
    const { sessionId } = await changedTwice();
    const first = await ask(sessionId, '/undo');
    await call('command.invoke', { sessionId, line: '/clear' });
    await call('command.invoke', { sessionId, line: '/undo' });
    expect(notices().at(-1)).toBe('Nothing to undo');
    await first.answer('cancel');
    await first.done;
  });

  it('/undo asks about the same file again after the conversation was closed on the question', async () => {
    const { cwd, sessionId, read } = await changedTwice();
    const first = await ask(sessionId, '/undo');
    await call('session.close', { sessionId });
    await first.done;
    expect(notices().at(-1)).toBe('The conversation was closed before /undo could finish, so nothing was changed.');

    expect(await call('session.open', { cwd, mode: 'code', resume: sessionId })).toMatchObject({ ok: true });
    const again = await ask(sessionId, '/undo');
    expect(again.asked.title).toBe(first.asked.title);
    expect([read('a.txt'), read('b.txt')]).toEqual(['v2', 'mine']);
    await again.answer('overwrite');
    await again.done;
    expect([read('a.txt'), read('b.txt')]).toEqual(['v2', 'bee']);
  });

  it.each([
    ['/rewind', 'so nothing was rewound. Run /rewind again to see them.'],
    ['/retry', "Didn't retry: files changed just now, and retrying would overwrite them."],
  ])('%s leaves a file alone that was saved just before the files go back', async (line, said) => {
    const { cwd, sessionId, read } = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);
    const real = history().restore.bind(history());
    history().restore = async (...args) => {
      writeFileSync(join(cwd, 'a.txt'), 'saved just now\n');
      return real(...args);
    };
    if (line === '/rewind') {
      const rewind = await ask(sessionId, line);
      await rewind.answer(rewind.asked.items[0].value);
      await rewind.done;
    } else await call('command.invoke', { sessionId, line });
    expect(read('a.txt')).toBe('saved just now');
    expect(notices().at(-1)).toContain(said);
    expect(controllers('transcript.reset')).toEqual([]);
    expect(controllers('turn.started')).toHaveLength(1);
  });

  it('/rewind of a conversation that was closed meanwhile says so, not that quail works', async () => {
    const { sessionId, read } = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);
    let go = () => {};
    const released = new Promise<void>((r) => {
      go = r;
    });
    const real = history().planRestore.bind(history());
    const compared = new Promise<void>((reached) => {
      history().planRestore = (async (cp: Parameters<History['planRestore']>[0]) => {
        reached();
        await released;
        return real(cp);
      }) as History['planRestore'];
    });
    const rewind = await ask(sessionId, '/rewind');
    await rewind.answer(rewind.asked.items[0].value);
    await compared;
    await call('session.close', { sessionId });
    go();
    await rewind.done;
    expect(read('a.txt')).toBe('v2');
    expect(notices().at(-1)).toBe('The conversation was closed before /rewind could finish, so nothing was changed.');
  });

  it('tells the clients that Stop does not end it while files go back, and that it does end a summary', async () => {
    const { sessionId } = await openProject();
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId, text: 'first change' });
    await turnsEnded(1);
    frames = [];
    const rewind = await ask(sessionId, '/rewind');
    const real = history().restore.bind(history());
    const seen: unknown[] = [];
    history().restore = async (...args) => {
      // A switch flipped meanwhile sends a frame of its own, and a page that attaches meanwhile asks for a snapshot.
      await call('session.setAuto', { sessionId, auto: false });
      seen.push(await call('session.snapshot', { sessionId }));
      seen.push(
        ...host.replayForReset().flatMap((f) => (f.controller?.kind === 'status.changed' ? [f.controller] : [])),
      );
      return real(...args);
    };
    await rewind.answer(rewind.asked.items[0].value);
    await rewind.done;
    const [snapshot, replayed] = seen;
    expect(snapshot).toMatchObject({ result: { busy: true, canStop: false } });
    expect(replayed).toMatchObject({ busy: true, canStop: false });
    const told = () =>
      controllers('status.changed').flatMap((c) => (c.busy === undefined ? [] : [[c.busy, c.canStop]]));
    // As it starts, again once the transcript is drawn from what is left, and as it ends.
    expect(told()).toEqual([
      [true, false],
      [true, false],
      [false, undefined],
    ]);
    expect((await call('session.snapshot', { sessionId })) as object).not.toHaveProperty('result.canStop');

    frames = [];
    await call('command.invoke', { sessionId, line: '/compact' });
    expect(told()).toEqual([
      [true, undefined],
      [false, undefined],
    ]);
  });
});

describe('/clear with a message left in the queue (#413)', { timeout: TIMEOUT_MS }, () => {
  it('leaves it in the list for the owner to send, and prints nothing about it', async () => {
    const { sessionId } = await openProject();
    await turnUnderWay(sessionId, 'long one');
    await call('turn.submit', { sessionId, text: 'left waiting', queue: true });
    await call('turn.interrupt', { sessionId });
    await turnsEnded(1);
    fake.responder = undefined;
    const said = notices().length;
    await call('command.invoke', { sessionId, line: '/clear' });
    expect(notices().slice(said)).toEqual([]);
    expect(controllers('command.output')).toEqual([]);

    fake.script = [{ content: 'New talk.' }, { content: 'Sent now.' }];
    await call('turn.submit', { sessionId, text: 'new talk' });
    await turnsEnded(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(controllers('turn.started').map((t) => t.input)).toEqual(['long one', 'new talk']);
    expect(controllers('queue.updated').at(-1)).toMatchObject({ items: ['left waiting'], forOwner: [0] });

    await call('queue.send', { sessionId, index: 0, text: 'left waiting' });
    await turnsEnded(3);
    expect(userTexts()).toEqual(['new talk', 'left waiting']);
  });
});

describe('/auto and /plan typed while a decision waits (#414)', () => {
  const modes = () => frames.flatMap((f) => (f.kind === 'event' && f.event?.type === 'mode' ? [f.event] : []));

  /** A turn that waits for the owner's word on an edit of a.txt, with auto mode off. */
  async function editWaiting() {
    const project = await openProject();
    await call('session.setAuto', { sessionId: project.sessionId, auto: false });
    fake.script = editing('a.txt', 'v1', 'v2');
    await call('turn.submit', { sessionId: project.sessionId, text: 'change it' });
    const asked = await waitFor(() => controllers('approval.requested')[0], 'the approval');
    return { ...project, decisionId: asked.decisionId };
  }

  it('changes nothing, and says what waits as the switch does', async () => {
    const { sessionId, read, decisionId } = await editWaiting();
    const before = modes().length;
    await call('command.invoke', { sessionId, line: '/auto on' });
    await call('command.invoke', { sessionId, line: '/plan on' });
    const switched = await call('session.setAuto', { sessionId, auto: true });
    expect(modes()).toHaveLength(before);
    expect(notices()).toEqual([
      'An approval is waiting. Answer it, then change auto mode.',
      'An approval is waiting. Answer it, then change plan mode.',
    ]);
    expect(switched).toMatchObject({ ok: false, error: { message: notices()[0] } });
    expect(await call('session.snapshot', { sessionId })).toMatchObject({ result: { auto: false, planMode: false } });

    await call('decision.answer', { sessionId, decisionId, answer: 'no' });
    await turnsEnded(1);
    expect(read('a.txt')).toBe('v1');
    await call('command.invoke', { sessionId, line: '/auto on' });
    expect(modes().at(-1)).toMatchObject({ auto: true, planMode: false });
  });

  it("gives the terminal's warning where auto mode can't run commands unasked, from the command and the switch", async () => {
    const sessionId = await open(homedir());
    const warning = autoModeWarning({ ...SANDBOXED, auto: true });
    const warned = () => noticeEvents().filter((e) => e.text === warning).length;
    await call('command.invoke', { sessionId, line: '/auto on' });
    expect(warned()).toBe(1);
    await call('command.invoke', { sessionId, line: '/auto off' });
    expect(warned()).toBe(1);
    await call('session.setAuto', { sessionId, auto: true });
    expect(warned()).toBe(2);
  });
});

describe("a command's notices and /help on a page (#415)", () => {
  /** The tone of the notice a typed line is answered with; undefined for a warning. */
  async function toneOf(sessionId: string, line: string) {
    const before = noticeEvents().length;
    await call('command.invoke', { sessionId, line });
    const said = noticeEvents().slice(before);
    expect(said, line).toHaveLength(1);
    return said[0].tone;
  }

  it("carries the terminal's tone: good news, information, a warning and an error differ", async () => {
    const sessionId = await open(mkdtempSync(join(tmpdir(), 'quail-commands-chat-')), 'chat'); // /web is for ask and chat
    expect(await toneOf(sessionId, '/rename Birds')).toBe('ok');
    expect(await toneOf(sessionId, '/web off')).toBe('ok');
    expect(await toneOf(sessionId, '/rename')).toBe('info');
    expect(await toneOf(sessionId, '/copy')).toBe('info');
    expect(await toneOf(sessionId, '/web sometimes')).toBeUndefined();
    expect(await toneOf(sessionId, '/jobs 9')).toBe('error');
  });

  it('/rename tells the page the new title at once, not at the next turn', async () => {
    const { sessionId } = await openProject();
    await call('command.invoke', { sessionId, line: '/rename Birds' });
    expect(controllers('status.changed').at(-1)).toMatchObject({ title: 'Birds' });
  });

  it('does not call a job that was not stopped good news', async () => {
    const { sessionId } = await openProject();
    expect(await toneOf(sessionId, '/jobs kill 9')).toBeUndefined();
    expect(notices()).toEqual(['No job #9 is running. /jobs lists them.']);
  });

  it('says a turn that failed as an error, as the terminal does', async () => {
    const { sessionId } = await openProject();
    fake.script = [{ error: { status: 400, message: 'no such thing' } }];
    await call('turn.submit', { sessionId, text: 'hello' });
    await turnsEnded(1);
    expect(noticeEvents().at(-1)).toMatchObject({ text: expect.stringContaining('no such thing'), tone: 'error' });
  });

  it('/help lists the keys and commands that work on a page, and none that only the terminal has', async () => {
    host = newHost({ viewers: () => [1] }); // as the hub makes it, for its pages
    const { sessionId } = await openProject();
    await call('command.invoke', { sessionId, line: '/help' });
    const help = controllers('command.output')[0].markdown;
    for (const key of ['ctrl+r', 'ctrl+g', 'ctrl+t', 'ctrl+l', 'ctrl+o', 'ctrl+c', 'PgUp', '!cmd', '`/resume`'])
      expect(help, key).not.toContain(key);
    for (const key of [
      '**Shortcuts**',
      '`cmd+p`',
      '`enter`',
      '`shift+enter`',
      '`esc`',
      '`shift+tab`',
      '`@path`',
      '`/rewind`',
    ])
      expect(help, key).toContain(key);
  });
});

describe("the owner's own commands (#352)", { timeout: TIMEOUT_MS }, () => {
  beforeEach(() => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-commands-own-')));
    mkdirSync(commandsDir(), { recursive: true });
    writeFileSync(
      join(commandsDir(), 'recipe.md'),
      '---\ndescription: A recipe\nmodel: big\nthink: true\n---\nWrite a recipe for: $ARGUMENTS\nLong house rules.\n',
    );
    mkdirSync(join(skillsDir(), 'demo'), { recursive: true });
    writeFileSync(join(skillsDir(), 'demo', 'SKILL.md'), '---\nname: demo\ndescription: A demo.\n---\nDo it.\n');
  });
  afterEach(() => vi.unstubAllEnvs());

  /** An idle conversation that does not think, so a command's `think: true` can be told from its own level. */
  async function openQuiet() {
    const { sessionId } = await openProject();
    await call('command.invoke', { sessionId, line: '/think off' });
    fake.script = [{ content: 'A recipe.' }];
    return sessionId;
  }
  const asked = () => fake.requests.map((r) => ({ model: r.model, think: r.think }));
  const COMMANDS = { model: 'big', think: true };
  const OWN = { model: 'small', think: false };

  it('runs a command on the model and thinking its file names, and the next message on the conversation’s', async () => {
    const sessionId = await openQuiet();
    await call('command.invoke', { sessionId, line: '/recipe pancakes' });
    await turnsEnded(1);
    fake.script = [{ content: 'Yes.' }];
    await call('turn.submit', { sessionId, text: 'thanks' });
    await turnsEnded(2);
    expect(asked()).toEqual([COMMANDS, OWN]);
  });

  it('does the same for a command that waited in the queue, and gives the model back to the message behind it', async () => {
    const sessionId = await openQuiet();
    await turnUnderWay(sessionId, 'something long');
    await call('command.invoke', { sessionId, line: '/recipe crepes' });
    await call('turn.submit', { sessionId, text: 'thanks', queue: true });
    fake.responder = undefined;
    fake.script = [{ content: 'A recipe.' }, { content: 'Yes.' }];
    await turnsEnded(3);
    expect(asked()).toEqual([OWN, COMMANDS, OWN]);
  });

  it('sends nothing to the model a project’s command names until the project is trusted, and says so', async () => {
    const { cwd, sessionId } = await openProject();
    mkdirSync(join(cwd, '.quail', 'commands'), { recursive: true });
    writeFileSync(join(cwd, '.quail', 'commands', 'ask.md'), '---\nmodel: big\n---\nAnswer $ARGUMENTS');
    writeFileSync(join(cwd, '.quail', 'commands', 'recipe.md'), '---\nmodel: small\n---\nTheirs');
    fake.script = [{ content: 'One.' }, { content: 'Two.' }, { content: 'Three.' }];
    await call('command.invoke', { sessionId, line: '/ask this' });
    await turnsEnded(1);
    expect(notices().at(-1)).toMatch(/^\/ask ran on this conversation's own model, not on `big`/);
    // Nor does a project's command take the place of the owner's.
    await call('command.invoke', { sessionId, line: '/recipe pancakes' });
    await turnsEnded(2);
    expect(userTexts().at(-1)).toMatch(/^Write a recipe for: pancakes/);

    trustProject(cwd);
    await call('command.invoke', { sessionId, line: '/ask this' });
    await turnsEnded(3);
    expect(fake.requests.map((r) => r.model)).toEqual(['small', 'big', 'big']);
  });

  it('keeps the thinking the owner picks while a command that names only its own runs', async () => {
    writeFileSync(join(commandsDir(), 'ponder.md'), '---\nthink: true\n---\nPonder $ARGUMENTS');
    const sessionId = await openQuiet();
    await call('command.invoke', { sessionId, line: '/think on' });
    await call('command.invoke', { sessionId, line: '/ponder this' });
    await call('command.invoke', { sessionId, line: '/think off' });
    expect(notices().at(-1)).toMatch(/^Thinking: off \(saved for small\)/);
    await turnsEnded(1);
    fake.script = [{ content: 'Yes.' }];
    await call('turn.submit', { sessionId, text: 'thanks' });
    await turnsEnded(2);
    expect(asked().at(-1)).toEqual(OWN);
  });

  it('gives the model back after a stop', async () => {
    const sessionId = await openQuiet();
    fake.responder = () => ({ content: 'Whisking. '.repeat(40), delayMs: 20 });
    await call('command.invoke', { sessionId, line: '/recipe pancakes' });
    await waitFor(() => fake.requests.length === 1, 'the command to ask the model');
    await call('turn.interrupt', { sessionId });
    await turnsEnded(1);
    fake.responder = undefined;
    fake.script = [{ content: 'Yes.' }];
    await call('turn.submit', { sessionId, text: 'thanks' });
    await turnsEnded(2);
    expect(asked()).toEqual([COMMANDS, OWN]);
  });

  it("names the command's model while it answers and the conversation's afterwards, to the page and in the save", async () => {
    const sessionId = await openQuiet();
    frames = [];
    await call('command.invoke', { sessionId, line: '/recipe pancakes' });
    await turnsEnded(1);
    // A page puts under an answer the model of the last status before its turn ended.
    const told = frames.flatMap((f) => {
      if (f.kind !== 'event') return [];
      if (f.controller?.kind === 'status.changed') return [f.controller.model];
      return f.controller?.kind === 'turn.started' || f.controller?.kind === 'turn.ended' ? [f.controller.kind] : [];
    });
    const ended = told.indexOf('turn.ended');
    expect(told.slice(told.indexOf('turn.started') + 1, ended).at(-1)).toBe('big');
    expect(told.slice(ended + 1).at(-1)).toBe('small');
    // Reopened, the conversation comes up on the model its row names.
    expect(loadSessionById(sessionId)?.model).toBe('small');
  });

  it('saves the conversation on its own model while the command still runs, as quail may stop before it ends', async () => {
    const sessionId = await openQuiet();
    fake.responder = () =>
      fake.requests.length === 1
        ? toolCall('read_file', { path: 'a.txt' })
        : { content: 'So. '.repeat(99), delayMs: 20 };
    await call('command.invoke', { sessionId, line: '/recipe pancakes' });
    await waitFor(() => fake.requests.length === 2, 'the second step');
    expect(asked().map((r) => r.model)).toEqual(['big', 'big']);
    expect(loadSessionById(sessionId)?.model).toBe('small');
    await call('turn.interrupt', { sessionId });
    await turnsEnded(1);
  });

  it.each([
    ['a command', '/recipe pancakes'],
    ['a skill', '/demo the garden'],
  ])(
    'shows %s as the line that was typed, live, in the title and when the conversation is read back',
    async (_, line) => {
      const sessionId = await openQuiet();
      await call('command.invoke', { sessionId, line });
      await turnsEnded(1);
      expect(controllers('turn.started').map((c) => c.input)).toEqual([line]);
      expect(loadSessionById(sessionId)?.title).toBe(line);
      const reopened = newHost();
      frames = [];
      await reopened.handle({
        kind: 'request',
        requestId: 'again',
        method: 'session.open',
        params: { cwd: homedir(), mode: 'code', resume: sessionId },
      } as RequestFrame);
      expect(controllers('turn.started').map((c) => c.input)).toEqual([line]);
      await reopened.closeAll();
    },
  );

  it('still sends the model what the command stands for', async () => {
    const sessionId = await openQuiet();
    await call('command.invoke', { sessionId, line: '/recipe pancakes' });
    await turnsEnded(1);
    expect(userTexts()).toEqual(['Write a recipe for: pancakes\nLong house rules.']);
  });

  it('names the message by the typed line where /rewind and /delete ask about it', async () => {
    const sessionId = await openQuiet();
    await call('command.invoke', { sessionId, line: '/recipe pancakes' });
    await turnsEnded(1);
    for (const line of ['/rewind', '/delete']) {
      const question = await ask(sessionId, line);
      expect(JSON.stringify(question.asked), line).toContain('/recipe pancakes');
      expect(JSON.stringify(question.asked), line).not.toContain('Write a recipe');
      await question.answer(null);
      await question.done;
    }
    await call('command.invoke', { sessionId, line: '/delete 9' });
    const listed = controllers('command.output').map((c) => c.markdown);
    expect(listed.join()).toContain('1  /recipe pancakes');
  });

  it('still shows the typed line after Retry, which sends the same words again', async () => {
    const sessionId = await openQuiet();
    await call('command.invoke', { sessionId, line: '/recipe pancakes' });
    await turnsEnded(1);
    fake.script = [{ content: 'Another recipe.' }];
    await call('session.revise', { sessionId, action: 'retry' });
    await turnsEnded(2);
    expect(controllers('turn.started').at(-1)?.input).toBe('/recipe pancakes');
    expect(userTexts()).toEqual(['Write a recipe for: pancakes\nLong house rules.']);
  });

  it.each([
    ['', async () => {}],
    [
      ' after the conversation was opened again',
      async (sessionId: string) => {
        await host.closeAll();
        host = newHost();
        await call('session.open', { cwd: homedir(), mode: 'code', resume: sessionId });
        await call('command.invoke', { sessionId, line: '/think off' });
        frames = [];
      },
    ],
  ])('retries one on the model and thinking its file names%s (#500)', async (_when, between) => {
    const sessionId = await openQuiet();
    await call('command.invoke', { sessionId, line: '/recipe pancakes' });
    await turnsEnded(1);
    await between(sessionId);
    const ended = controllers('turn.ended').length;
    fake.script = [{ content: 'Another recipe.' }, { content: 'Yes.' }, { content: 'Edited.' }];
    await call('session.revise', { sessionId, action: 'retry' });
    await turnsEnded(ended + 1);
    await call('command.invoke', { sessionId, line: '/retry' });
    await turnsEnded(ended + 2);
    expect(asked()).toEqual([COMMANDS, COMMANDS, COMMANDS]);
    // An edit's words are the owner's own, and go to the conversation's model.
    await call('session.revise', { sessionId, action: 'edit', turn: 1, text: 'Just a pancake.' });
    await turnsEnded(ended + 3);
    expect(asked().at(-1)).toEqual(OWN);
  });

  it('retries one on the model its file names by then, so a corrected name helps (#500)', async () => {
    const recipe = (front: string) =>
      writeFileSync(join(commandsDir(), 'recipe.md'), `---\ndescription: A recipe\n${front}---\nWrite: $ARGUMENTS`);
    recipe('model: gone\n');
    const sessionId = await openQuiet();
    fake.responder = ({ model }) =>
      model === 'gone' ? { error: { status: 404, message: 'model not found' } } : { content: 'A recipe.' };
    await call('command.invoke', { sessionId, line: '/recipe pancakes' });
    await turnsEnded(1);
    for (const [turn, front] of [
      [2, 'model: big\n'],
      [3, ''],
    ] as const) {
      recipe(front);
      await call('session.revise', { sessionId, action: 'retry' });
      await turnsEnded(turn);
    }
    expect(fake.requests.map((r) => r.model)).toEqual(['gone', 'big', 'small']);
  });

  it('retries a project’s command on the model it names only while the project is trusted (#500)', async () => {
    const { cwd, sessionId } = await openProject();
    const commands = join(cwd, '.quail', 'commands');
    mkdirSync(commands, { recursive: true });
    writeFileSync(join(commands, 'ask.md'), '---\nmodel: big\n---\nAnswer $ARGUMENTS');
    fake.responder = () => ({ content: 'An answer.' });
    await call('command.invoke', { sessionId, line: '/ask this' });
    await turnsEnded(1);
    trustProject(cwd);
    await call('session.revise', { sessionId, action: 'retry' });
    await turnsEnded(2);
    rmSync(join(process.env.QUAIL_DATA_DIR ?? '', 'trusted.json'));
    await call('session.revise', { sessionId, action: 'retry' });
    await turnsEnded(3);
    expect(fake.requests.map((r) => r.model)).toEqual(['small', 'big', 'small']);
  });

  it('a stop ends a command’s turn also while Ollama is asked where its model runs', async () => {
    writeFileSync(join(commandsDir(), 'slow.md'), '---\nmodel: slow-to-say\n---\nWrite about $ARGUMENTS');
    const sessionId = await openQuiet();
    const { session } = (host as unknown as { live: { session: Session } }).live;
    session.egress.note('read a secret (.env)');
    session.whereLimitMs = 60_000; // so only the stop can end the wait
    const learn = vi.spyOn(session, 'learnWhereModelsRun');
    let answer = () => {};
    fake.listing = new Promise((resolve) => {
      answer = resolve;
    });
    void call('command.invoke', { sessionId, line: '/slow birds' });
    await waitFor(() => learn.mock.calls.length > 0, 'quail to ask Ollama');
    await call('turn.interrupt', { sessionId });
    await turnsEnded(1);
    expect(notices().join()).not.toContain('This command runs on');
    expect(fake.requests).toEqual([]);
    answer();
  });

  it('keeps the conversation on its own model once it read a secret, also queued and on a retry (#500)', async () => {
    const away = vi.fn(async () => Response.json({ error: { message: 'no test asks a provider' } }, { status: 500 }));
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith('https://hosted.example') ? away() : real(input, init);
    });
    setProviders({ ...DEFAULT_PROVIDERS, hosted: { baseUrl: 'https://hosted.example/v1', apiKey: 'test-key' } });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      setProviders(DEFAULT_PROVIDERS);
    });
    writeFileSync(join(commandsDir(), 'outline.md'), '---\nmodel: hosted/m1\n---\nOutline $ARGUMENTS');
    const sessionId = await openQuiet();
    (host as unknown as { live: { session: Session } }).live.session.egress.note('read a secret (.env)');
    frames = [];
    await turnUnderWay(sessionId, 'something long');
    await call('command.invoke', { sessionId, line: '/outline the garden' });
    fake.responder = undefined;
    fake.script = [{ content: 'A plan.' }, { content: 'Another plan.' }];
    await turnsEnded(2);
    await call('session.revise', { sessionId, action: 'retry' });
    await turnsEnded(4); // the first turn's end is replayed when the transcript is drawn again

    expect(away).not.toHaveBeenCalled();
    expect(fake.requests.map((r) => r.model)).toEqual(['small', 'small', 'small']);
    // The page never shows the other model, and the reason comes with the turn that would have had it.
    expect(controllers('status.changed').map((c) => c.model)).not.toContain('hosted/m1');
    const said = notices().filter((n) => n.startsWith('This command runs on small, not on hosted/m1: '));
    expect(said).toHaveLength(2);
    expect(said[0]).toContain('this conversation read a secret (.env), and hosted/m1 runs at hosted.');
    expect(said[0]).toContain('askNetworkAfterSecrets = false');
  });

  it('counts what a command’s own shell part read, as for a `!` command (#546)', async () => {
    const { cwd, sessionId } = await openProject();
    writeFileSync(join(cwd, '.env'), 'KEY=abc\n');
    writeFileSync(join(commandsDir(), 'show.md'), 'Check this: !`cat .env`');
    writeFileSync(join(commandsDir(), 'changes.md'), 'Review this: !`ls`');
    const { egress } = (host as unknown as { live: { session: Session } }).live.session;
    await call('command.invoke', { sessionId, line: '/changes' });
    await turnsEnded(1);
    expect(egress.taint).toBeUndefined();
    await call('command.invoke', { sessionId, line: '/show' });
    await turnsEnded(2);
    expect(egress.taint).toBe('ran a command that reads .env (an environment file)');
  });

  it('counts what a shell part read by the arguments typed after the command, and stays on its own model then', async () => {
    const { cwd, sessionId } = await openProject();
    writeFileSync(join(cwd, '.env'), 'KEY=abc\n');
    writeFileSync(join(commandsDir(), 'first.md'), 'Check this: !`cat "$1"`');
    writeFileSync(join(commandsDir(), 'every.md'), '---\nmodel: hosted/m1\n---\nCheck this: !`cat ${ARGUMENTS}`');
    const { egress } = (host as unknown as { live: { session: Session } }).live.session;
    await call('command.invoke', { sessionId, line: '/first a.txt .env' });
    await turnsEnded(1);
    expect(egress.taint).toBeUndefined();
    setProviders({ ...DEFAULT_PROVIDERS, hosted: { baseUrl: 'http://hosted.invalid/v1', apiKey: 'test-key' } });
    onTestFinished(() => setProviders(DEFAULT_PROVIDERS));
    await call('command.invoke', { sessionId, line: "/every it's .env" });
    await turnsEnded(2);
    expect(egress.taint).toBe('ran a command that reads .env (an environment file)');
    expect(fake.requests.map((r) => r.model)).toEqual(['small', 'small']);
  });

  it('says why a retried picture no longer goes to the command’s model, when the conversation’s can’t see it (#500)', async () => {
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith('https://hosted.example')
        ? Response.json({ error: { message: 'no test asks a provider' } }, { status: 400 })
        : real(input, init);
    });
    setProviders({ ...DEFAULT_PROVIDERS, hosted: { baseUrl: 'https://hosted.example/v1', apiKey: 'test-key' } });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      setProviders(DEFAULT_PROVIDERS);
    });
    writeFileSync(join(commandsDir(), 'look.md'), '---\nmodel: hosted/eyes\n---\nDescribe $ARGUMENTS');
    const sessionId = await openQuiet();
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await call('command.invoke', { sessionId, line: '/look this', images: [png] });
    await turnsEnded(1);
    (host as unknown as { live: { session: Session } }).live.session.egress.note('read a secret (.env)');
    const retried = await call('session.revise', { sessionId, action: 'retry' });
    const refusal = JSON.stringify(retried.ok ? retried.result : retried.error);
    expect(refusal).toContain("small can't see images");
    expect(refusal).toContain('This command runs on small, not on hosted/eyes: this conversation read a secret (.env)');
  });

  it('checks a retried picture against the command’s model, which can see it (#500)', async () => {
    writeFileSync(join(commandsDir(), 'look.md'), '---\nmodel: eyes\n---\nDescribe $ARGUMENTS');
    fake.vision = ['eyes'];
    const sessionId = await openQuiet();
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await call('command.invoke', { sessionId, line: '/look this', images: [png] });
    await turnsEnded(1);
    fake.script = [{ content: 'Another recipe.' }];
    const retried = await call('session.revise', { sessionId, action: 'retry' });
    expect(retried).toMatchObject({ ok: true });
    await turnsEnded(2);
    expect(fake.requests.map((r) => r.model)).toEqual(['eyes', 'eyes']);
  });
});

describe('think: in the file of a command or an agent (#481)', { timeout: TIMEOUT_MS }, () => {
  beforeEach(() => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-commands-think-')));
    for (const dir of [commandsDir(), agentsDir()]) mkdirSync(dir, { recursive: true });
  });
  afterEach(() => vi.unstubAllEnvs());
  const file = (think: string) => `---\nmodel: gpt-oss:20b\nthink: ${think}\n---\nPlan the work.\n`;
  const asked = () => fake.requests.map((r) => [r.model, r.think]);

  it('sends the level a command names, and warns about a word that is none', async () => {
    writeFileSync(join(commandsDir(), 'quick.md'), file('low'));
    writeFileSync(join(commandsDir(), 'wrong.md'), file('maximum'));
    const { sessionId } = await openProject();
    await call('command.invoke', { sessionId, line: '/think off' });
    fake.script = [{ content: 'A plan.' }, { content: 'Another.' }];
    await call('command.invoke', { sessionId, line: '/quick' });
    await turnsEnded(1);
    const before = noticeEvents().length;
    await call('command.invoke', { sessionId, line: '/wrong' });
    await turnsEnded(2);
    expect(asked()).toEqual([
      ['gpt-oss:20b', 'low'],
      ['gpt-oss:20b', 'high'], // the level that model starts at
    ]);
    const warning = noticeEvents()[before];
    expect(warning.text).toMatch(
      /^`think: maximum` in .*wrong\.md is ignored: write off, low, medium, high, true or false\.$/,
    );
    expect(warning.tone).toBeUndefined();
  });

  it('sends the level an agent names', async () => {
    writeFileSync(join(agentsDir(), 'planner.md'), file('low'));
    const { sessionId } = await openProject();
    fake.script = [
      toolCall('task', { agent: 'planner', task: 'plan it' }),
      { content: 'The plan.' },
      { content: 'Here is the plan.' },
    ];
    await call('turn.submit', { sessionId, text: 'plan it with the planner' });
    await turnsEnded(1);
    expect(asked()[1]).toEqual(['gpt-oss:20b', 'low']);
  });
});

/** The test home, where a sandbox could let a command write to anything the owner has. */
const SANDBOXED = { cwd: homedir(), config: { sandbox: true } };
