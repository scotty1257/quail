import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { queueLabel, savedQueue } from '../src/engine/input';
import type { Frame } from '../src/engine/protocol/frames';
import { closeDb, getDb, loadSessionById } from '../src/store/db';
import { FakeOllama, held as heldReply } from './fake-ollama';

/*
 * Quail's engine killed (kill -9) while it sends a message that waited (#543): after each step of the turn the message
 * is in one place, waiting or in the conversation. The engine is a process of its own, the built helper the desktop app
 * runs, on a database, a folder and a model of the test's.
 *
 * What holds the engine at a step (the hook, the model server's start) waits for the test's gate, and ends by itself
 * after ten seconds, so a run that is killed leaves nothing behind.
 */

type EventFrame = Extract<Frame, { kind: 'event' }>;
type Reply = Extract<Frame, { kind: 'reply' }>;

const repo = resolve(import.meta.dirname, '..');
const bundle = join(repo, 'dist', `killed-engine-test-${process.pid}.mjs`);
const WAIT = { timeout: 15_000, interval: 10 };
const fake = new FakeOllama();
let home = '';
let folder = '';
let engines: Engine[] = [];

/** One engine process with the test's conversation folder open to it. */
class Engine {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly frames: Frame[] = [];
  private readonly exited: Promise<unknown>;
  private stderr = '';
  private partial = '';
  private requests = 0;
  sessionId = '';

  constructor(env: Record<string, string>) {
    this.child = spawn(process.execPath, [bundle], { cwd: folder, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (this.partial + chunk).split('\n');
      this.partial = lines.pop() ?? '';
      this.frames.push(...lines.map((line) => JSON.parse(line) as Frame));
    });
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.child.stdin.on('error', () => {});
    this.exited = new Promise((done) => this.child.once('close', done));
    engines.push(this);
  }

  private send(frame: unknown): void {
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private until<T>(what: string, find: () => T | undefined): Promise<T> {
    return vi.waitFor(() => find() ?? Promise.reject(new Error(`no ${what}. ${this.stderr}`)), WAIT);
  }

  async ask(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requests += 1;
    const requestId = `r${this.requests}`;
    const session = this.sessionId ? { sessionId: this.sessionId } : {};
    this.send({ kind: 'request', requestId, method, params: { ...session, ...params } });
    const reply = await this.until(`reply to ${method}`, () =>
      this.frames.find((f): f is Reply => f.kind === 'reply' && f.requestId === requestId),
    );
    if (!reply.ok) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result as Record<string, unknown>;
  }

  async open(resume?: string, mode = 'chat'): Promise<this> {
    this.send({
      kind: 'hello',
      protocol: { major: 1, minor: 0 },
      client: { name: 'test', version: '0' },
      requires: [],
    });
    await this.until('ready', () => this.frames.find((f) => f.kind === 'ready'));
    const opened = await this.ask('session.open', { cwd: folder, mode, ...(resume ? { resume } : {}) });
    this.sessionId = String(opened.sessionId);
    return this;
  }

  private controllers(kind: string): Record<string, unknown>[] {
    const events = this.frames.filter((f): f is EventFrame => f.kind === 'event');
    return events.flatMap(({ controller }) => (controller?.kind === kind ? [controller] : []));
  }

  waiting = () => (this.controllers('queue.updated').at(-1)?.items ?? []) as string[];
  started = (text: string) =>
    this.until(`turn for ${text}`, () =>
      this.controllers('turn.started').find(({ input, line }) => (line ?? input) === text),
    );
  ended = (turnId: unknown) =>
    this.until(`end of ${turnId}`, () => this.controllers('turn.ended').find((ended) => ended.turnId === turnId));

  /** Send on the waiting message with these words. */
  async press(text: string): Promise<unknown> {
    const index = await vi.waitFor(() => {
      expect(this.waiting()).toContain(text);
      return this.waiting().indexOf(text);
    }, WAIT);
    return (await this.ask('queue.send', { index, text })).turnId;
  }

  /** The app that runs the engine quits. */
  async quit(): Promise<void> {
    this.child.stdin.end();
    await this.exited;
  }

  async kill(): Promise<void> {
    this.child.kill('SIGKILL');
    await this.exited;
  }
}

beforeAll(async () => {
  await build({
    entryPoints: [join(repo, 'src', 'engine', 'main.ts')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    logLevel: 'error',
  });
  await fake.start();
}, 60_000);
afterAll(() => {
  rmSync(bundle, { force: true });
  fake.close();
});

/** Waits until the test opens its gate or removes its folder, once it has noted under `name` that it runs. */
const held = (name: string) =>
  `echo x >> '${folder}/${name}'; i=0; while [ -d '${folder}' ] && [ ! -e '${folder}/gate' ] && [ $i -lt 1000 ]; do sleep 0.01; i=$((i+1)); done`;
const openGate = () => writeFileSync(join(folder, 'gate'), '');
const runsOf = (name: string) =>
  existsSync(join(folder, name)) ? readFileSync(join(folder, name), 'utf8').length / 2 : 0;
const runs = (name: string, times = 1) => vi.waitFor(() => expect(runsOf(name)).toBe(times), WAIT);

function configure(more = ''): void {
  const models = ['ask', 'chat', 'code', 'heavy', 'fast'].map((mode) => `${mode} = "small"`).join('\n');
  writeFileSync(
    join(home, 'config.toml'),
    `grounding = "off"\ncheckpoints = false\n[models]\n${models}\n[local]\nport = 1\nstart = false\n[memory]\ncapture = "off"\n${more}`,
  );
}
/** From the next engine on, a hook reads each message before it goes: this shell command. */
const hook = (command: string) => configure(`[[hooks]]\nevent = "UserPromptSubmit"\ncommand = """${command}"""\n`);
/** One that takes until the gate opens. */
const slowHook = () => hook(held('hooked'));
/** From the next engine on, the conversation's model runs on a server that quail starts with this program. */
async function modelOnServer(sessionId: string, ...start: string[]): Promise<void> {
  const baseUrl = `http://127.0.0.1:${await freePort()}/v1`;
  configure(`[providers.slow]\nkind = "llama-server"\nbaseUrl = "${baseUrl}"\nstart = ${JSON.stringify(start)}\n`);
  // As the conversation is saved once that model answered in it.
  getDb().prepare('UPDATE sessions SET model = ? WHERE id = ?').run('slow/one', sessionId);
  closeDb();
}

beforeEach(() => {
  fake.reset();
  home = realpathSync(mkdtempSync(join(tmpdir(), 'quail-killed-')));
  folder = join(home, 'project');
  mkdirSync(folder);
  mkdirSync(join(home, 'commands'));
  writeFileSync(join(home, 'commands', 'slow.md'), `Slow $ARGUMENTS !\`echo x >> '${folder}/written'; echo opened\``);
  configure();
  for (const name of ['QUAIL_CONFIG_DIR', 'QUAIL_DATA_DIR']) vi.stubEnv(name, home);
  vi.stubEnv('QUAIL_DB', join(home, 't.db'));
  closeDb();
});
afterEach(async () => {
  openGate();
  for (const engine of engines) await engine.kill();
  engines = [];
  closeDb();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const newEngine = () =>
  new Engine({
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    SHELL: '/bin/sh',
    QUAIL_CONFIG_DIR: home,
    QUAIL_DATA_DIR: home,
    QUAIL_DB: join(home, 't.db'),
    OLLAMA_HOST: fake.host,
    QUAIL_OLLAMA_BIN: join(home, 'no-ollama'),
    NODE_ENV: 'test',
  });

/** A saved conversation, “first”, in which these wait: the engine that had it was killed while it answered. */
async function waitingIn(...lines: string[]): Promise<string> {
  const engine = await newEngine().open();
  fake.script = [{ content: 'Hello.' }, { hang: true }];
  await engine.ended((await engine.ask('turn.submit', { text: 'first' })).turnId);
  await engine.ask('turn.submit', { text: 'long one' });
  await vi.waitFor(() => expect(fake.requests).toHaveLength(2), WAIT);
  for (const line of lines) {
    if (line.startsWith('/')) await engine.ask('command.invoke', { line });
    else await engine.ask('turn.submit', { text: line, queue: true });
  }
  await vi.waitFor(() => expect(engine.waiting()).toEqual(lines), WAIT);
  await engine.kill();
  fake.requests = [];
  fake.script = [];
  return engine.sessionId;
}

/** How often the message is where it can be once its engine is gone and a new one has opened the conversation. */
async function placesOf(sessionId: string, text: string, label = text) {
  const again = await newEngine().open(sessionId);
  closeDb();
  const { queued = null, messages = [] } = loadSessionById(sessionId) ?? {};
  const waits = savedQueue(queued).filter((input) => queueLabel(input) === label).length;
  const said = messages.filter((m) => m.role === 'user' && m.content.includes(text)).length;
  return { again, places: { waits, said } };
}

/** What waits in any saved conversation. */
function waitingAnywhere(): string[] {
  const rows = getDb().prepare('SELECT queued FROM sessions').all() as { queued: string | null }[];
  return rows.flatMap(({ queued }) => savedQueue(queued)).map(queueLabel);
}

/** The message goes to the model once, when the owner sends it from where it waits. */
async function goesOnce(engine: Engine, line: string, text = line): Promise<void> {
  openGate();
  fake.script = [{ content: 'Sent now.' }];
  const turnId = await engine.press(line);
  expect(turnId).toBeTruthy();
  await engine.ended(turnId);
  const asked = fake.requests.filter(({ messages }) => messages.at(-1)?.content.includes(text));
  expect(asked).toHaveLength(1);
  expect(engine.waiting()).not.toContain(line);
}

describe('an engine killed while it sends a message that waited', () => {
  it('at the start of the turn: the message waits again, and goes once', async () => {
    const id = await waitingIn('and the hotel', 'and the train');
    slowHook();
    const engine = await newEngine().open(id);
    await engine.press('and the hotel');
    await engine.started('and the hotel');
    await engine.kill();

    const { again, places } = await placesOf(id, 'and the hotel');
    expect(places).toEqual({ waits: 1, said: 0 });
    await vi.waitFor(() => expect(again.waiting()).toEqual(['and the hotel', 'and the train']), WAIT);
    await goesOnce(again, 'and the hotel');
  }, 60_000);

  it('while a hook reads it: the message waits again, and goes once', async () => {
    const id = await waitingIn('and the hotel');
    slowHook();
    const engine = await newEngine().open(id);
    await engine.press('and the hotel');
    await runs('hooked');
    await engine.kill();

    const { again, places } = await placesOf(id, 'and the hotel');
    expect(places).toEqual({ waits: 1, said: 0 });
    await goesOnce(again, 'and the hotel');
  }, 60_000);

  it('while the model server starts: the message waits again', async () => {
    const id = await waitingIn('and the hotel');
    writeFileSync(join(home, 'serve.sh'), held('serving'));
    await modelOnServer(id, '/bin/sh', join(home, 'serve.sh'));
    const engine = await newEngine().open(id);
    await engine.press('and the hotel');
    await runs('serving');
    await engine.kill();

    const { places } = await placesOf(id, 'and the hotel');
    expect(places).toEqual({ waits: 1, said: 0 });
  }, 60_000);

  it('while the model answers: the message is in the conversation, and waits no more', async () => {
    const id = await waitingIn('and the hotel');
    const engine = await newEngine().open(id);
    fake.script = [{ hang: true }];
    await engine.press('and the hotel');
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1), WAIT);
    await engine.kill();

    const { places } = await placesOf(id, 'and the hotel');
    expect(places).toEqual({ waits: 0, said: 1 });
  }, 60_000);

  it.each([
    ['before the step it goes in at', false],
    ['while a hook reads it, once the turn has ended for it', true],
  ])(
    'with a message sent into the running turn, %s: it waits again, and goes once',
    async (_when, isTaken) => {
      // Lets the first message through and holds the other.
      hook(`grep -q hotel || exit 0; ${held('hooked')}`);
      const engine = await newEngine().open(undefined, 'code');
      const answer = heldReply();
      const step = { tool_calls: [{ function: { name: 'list_files', arguments: {} } }], until: answer.until };
      fake.responder = (req) => (req.tools?.length && fake.requests.length === 1 ? step : undefined);
      const { turnId } = await engine.ask('turn.submit', { text: 'first' });
      await vi.waitFor(() => expect(fake.requests).toHaveLength(1), WAIT);
      for (const text of ['and the train', 'and the hotel']) await engine.ask('turn.submit', { text, queue: true });
      expect(await engine.press('and the hotel')).toBeNull();
      if (isTaken) {
        answer.release();
        await engine.ended(turnId);
        await runs('hooked');
      }
      await engine.kill();
      answer.release();
      fake.responder = undefined;

      const { again, places } = await placesOf(engine.sessionId, 'and the hotel');
      expect(places).toEqual({ waits: 1, said: 0 });
      await goesOnce(again, 'and the hotel');
    },
    60_000,
  );

  it('before a command it wrote is in the conversation: that waits as it was written, and its shell part runs once', async () => {
    const id = await waitingIn('/slow one');
    expect(runsOf('written')).toBe(1);
    slowHook();
    const engine = await newEngine().open(id);
    await engine.press('/slow one');
    await runs('hooked');
    await engine.kill();

    const { again, places } = await placesOf(id, 'Slow one', '/slow one');
    expect(places).toEqual({ waits: 1, said: 0 });
    await goesOnce(again, '/slow one', 'Slow one');
    expect(runsOf('written')).toBe(1);
  }, 60_000);

  it('after it wrote a command that held the conversation: its shell part is not run again either', async () => {
    const id = await waitingIn();
    slowHook();
    const engine = await newEngine().open(id);
    await engine.ask('command.invoke', { line: '/slow one' });
    await runs('hooked');
    await engine.kill();

    const { again, places } = await placesOf(id, 'Slow one', '/slow one');
    expect(places).toEqual({ waits: 1, said: 0 });
    await goesOnce(again, '/slow one', 'Slow one');
    expect(runsOf('written')).toBe(1);
  }, 60_000);

  it.each(['writes its message', 'has a hook read it'])(
    'while a command that is the first thing said in a new conversation %s: it waits there',
    async (step) => {
      const isWriting = step === 'writes its message';
      const slowPart = isWriting ? held('writing') : 'true';
      writeFileSync(join(home, 'commands', 'trip.md'), `Trip $ARGUMENTS !\`${slowPart}; echo opened\``);
      if (!isWriting) slowHook();
      const engine = await newEngine().open();
      // While the command is being written the reply is still to come, and the engine is gone by then.
      void engine.ask('command.invoke', { line: '/trip one' }).catch(() => {});
      await runs(isWriting ? 'writing' : 'hooked');
      await engine.kill();

      const { again, places } = await placesOf(engine.sessionId, 'Trip one', '/trip one');
      expect(places).toEqual({ waits: 1, said: 0 });
      await goesOnce(again, '/trip one', 'Trip one');
    },
    60_000,
  );

  it.each(['a new conversation', 'one with answers'])(
    'while a command that was stopped in %s is sent again: it waits, and its shell part ran once',
    async (where) => {
      const id = where === 'one with answers' ? await waitingIn() : undefined;
      slowHook();
      const engine = await newEngine().open(id);
      const stopped = engine.ask('command.invoke', { line: '/slow one' });
      await runs('hooked');
      await engine.ask('turn.interrupt', {});
      await stopped;
      await engine.press('/slow one');
      await runs('hooked', 2);
      await engine.kill();

      const { again, places } = await placesOf(engine.sessionId, 'Slow one', '/slow one');
      expect(places).toEqual({ waits: 1, said: 0 });
      await goesOnce(again, '/slow one', 'Slow one');
      expect(runsOf('written')).toBe(1);
    },
    60_000,
  );

  it('with the conversation open in another window: that one has the message only once the engine is gone', async () => {
    const id = await waitingIn('and the hotel');
    slowHook();
    const [engine, other] = [await newEngine().open(id), await newEngine().open(id)];
    await vi.waitFor(() => expect(other.waiting()).toEqual(['and the hotel']), WAIT);
    await engine.press('and the hotel');
    await runs('hooked');
    expect((await other.ask('queue.send', { index: 0, text: 'and the hotel' })).turnId).toBeNull();
    expect(other.waiting()).toEqual([]);
    await engine.kill();

    openGate();
    fake.script = [{ content: 'Sent now.' }];
    const { turnId } = await other.ask('queue.send', { index: 0, text: 'and the hotel' });
    expect(turnId).toBeTruthy();
    await other.ended(turnId);
    expect(fake.requests).toHaveLength(1);
    closeDb();
    const said = loadSessionById(id)?.messages.filter((m) => m.content.includes('and the hotel'));
    expect(said).toHaveLength(1);
  }, 60_000);
});

describe('a message that waited and was sent', () => {
  it('does not wait again when a hook blocks it', async () => {
    const id = await waitingIn('and the hotel');
    hook('exit 2');
    const engine = await newEngine().open(id);
    await engine.ended(await engine.press('and the hotel'));
    await engine.kill();
    expect((await placesOf(id, 'and the hotel')).places).toEqual({ waits: 0, said: 0 });
  }, 60_000);

  it('does not wait again when its model server does not start', async () => {
    const id = await waitingIn('and the hotel');
    await modelOnServer(id, '/usr/bin/false');
    const engine = await newEngine().open(id);
    await engine.ended(await engine.press('and the hotel'));
    await engine.kill();
    expect((await placesOf(id, 'and the hotel')).places).toEqual({ waits: 0, said: 0 });
  }, 60_000);

  it('waits again when the owner stops it while a hook reads it', async () => {
    const id = await waitingIn('and the hotel');
    slowHook();
    const engine = await newEngine().open(id);
    const turnId = await engine.press('and the hotel');
    await runs('hooked');
    await engine.ask('turn.interrupt', {});
    await engine.ended(turnId);
    await engine.kill();
    expect((await placesOf(id, 'and the hotel')).places).toEqual({ waits: 1, said: 0 });
  }, 60_000);

  it('waits again when quail quits while a hook reads it', async () => {
    const id = await waitingIn('and the hotel');
    slowHook();
    const engine = await newEngine().open(id);
    await engine.press('and the hotel');
    await runs('hooked');
    await engine.quit();
    expect((await placesOf(id, 'and the hotel')).places).toEqual({ waits: 1, said: 0 });
  }, 60_000);

  it('waits again when quail quits and nobody sees why it was refused', async () => {
    const id = await waitingIn('and the hotel');
    hook(`trap 'exit 2' TERM; ${held('hooked')}`);
    const engine = await newEngine().open(id);
    await engine.press('and the hotel');
    await runs('hooked');
    await engine.quit();
    expect((await placesOf(id, 'and the hotel')).places).toEqual({ waits: 1, said: 0 });
  }, 60_000);

  it('waits again then also after /clear, in the conversation it came from', async () => {
    const id = await waitingIn('and the hotel');
    hook(`trap 'exit 2' TERM; ${held('hooked')}`);
    const engine = await newEngine().open(id);
    await vi.waitFor(() => expect(engine.waiting()).toEqual(['and the hotel']), WAIT);
    await engine.ask('command.invoke', { line: '/clear' });
    await engine.press('and the hotel');
    await runs('hooked');
    await engine.quit();
    // The conversation it came from has an id of its own since /clear.
    expect(waitingAnywhere()).toEqual(['and the hotel']);
  }, 60_000);

  it('waits where the owner sees it when they stop it after /clear, and in one place once quail is killed', async () => {
    const id = await waitingIn('and the hotel');
    slowHook();
    const engine = await newEngine().open(id);
    await vi.waitFor(() => expect(engine.waiting()).toEqual(['and the hotel']), WAIT);
    await engine.ask('command.invoke', { line: '/clear' });
    const turnId = await engine.press('and the hotel');
    await runs('hooked');
    await engine.ask('turn.interrupt', {});
    expect(await engine.ended(turnId)).toMatchObject({ queued: true });
    await vi.waitFor(() => expect(engine.waiting()).toEqual(['and the hotel']), WAIT);
    await engine.kill();
    expect(waitingAnywhere()).toEqual(['and the hotel']);
  }, 60_000);

  it('is gone everywhere once it is taken back after that', async () => {
    const id = await waitingIn('and the hotel');
    slowHook();
    const engine = await newEngine().open(id);
    await vi.waitFor(() => expect(engine.waiting()).toEqual(['and the hotel']), WAIT);
    await engine.ask('command.invoke', { line: '/clear' });
    const turnId = await engine.press('and the hotel');
    await runs('hooked');
    await engine.ask('turn.interrupt', {});
    await engine.ended(turnId);
    await vi.waitFor(() => expect(engine.waiting()).toEqual(['and the hotel']), WAIT);
    await engine.ask('queue.recall', { index: 0, text: 'and the hotel' });
    await engine.kill();
    expect(waitingAnywhere()).toEqual([]);
  }, 60_000);

  it('is saved also when an earlier one was taken back out of a conversation nothing was said in', async () => {
    slowHook();
    const engine = await newEngine().open();
    for (const [i, text] of ['and the hotel', 'and the train'].entries()) {
      await engine.ask('turn.submit', { text });
      await runs('hooked', i + 1);
      await engine.ask('turn.interrupt', {});
      await vi.waitFor(() => expect(engine.waiting()).toEqual([text]), WAIT);
      if (i === 0) await engine.ask('queue.recall', { index: 0, text });
    }
    await engine.kill();
    expect(waitingAnywhere()).toEqual(['and the train']);
  }, 60_000);

  it('waits again then also when it is a command that had just been written', async () => {
    const id = await waitingIn();
    hook(`trap 'exit 2' TERM; ${held('hooked')}`);
    const engine = await newEngine().open(id);
    await engine.ask('command.invoke', { line: '/slow one' });
    await runs('hooked');
    await engine.quit();
    expect((await placesOf(id, 'Slow one', '/slow one')).places).toEqual({ waits: 1, said: 0 });
  }, 60_000);
});

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer().once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => done(typeof address === 'object' && address ? address.port : 0));
    });
  });
}
