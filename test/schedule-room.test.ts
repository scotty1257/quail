import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { chatStream } from '../src/llm/client';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { beforeModelUse, forgetUses, type HeldModel, holdModel, processStart, restModel } from '../src/models/inuse';
import * as llamastart from '../src/models/llamastart';
import { loadLocalModel } from '../src/models/local';
import { createSession } from '../src/modes';
import { dataDir } from '../src/paths';
import { inRoom, modelInTheWay, type Patience, withOneModel } from '../src/schedule/room';
import { fireSchedule, type RunParts } from '../src/schedule/run';
import { closeDb, listSessions } from '../src/store/db';
import { addSchedule, scheduleById } from '../src/store/schedules';
import { fakeLaunchd } from './fake-launchd';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { realTempDir, stubHome } from './helpers';

/** A run of a schedule on a Mac where another quail has a model in memory. */

const router = new FakeOpenAI('llama');
const ollama = new FakeOllama();
let children: ChildProcess[];
let shown: string[];
let logged: string[];
let parts: RunParts;

beforeAll(async () => {
  await Promise.all([router.start(), ollama.start()]);
});
afterAll(() => {
  router.close();
  ollama.close();
});
beforeEach(() => {
  ollama.reset();
  router.script = [];
  router.requests = [];
  router.loads = [];
  router.responder = undefined;
  router.routerModels = [
    { id: 'ornith', status: 'unloaded' },
    { id: 'magpie', status: 'unloaded' },
  ];
  const home = realTempDir('schedule-room');
  stubHome(home);
  vi.stubEnv('QUAIL_DATA_DIR', join(home, 'data', 'quail'));
  mkdirSync(dataDir(), { recursive: true });
  [children, shown, logged] = [[], [], []];
  parts = {
    launchd: fakeLaunchd(),
    notify: (_, text) => !!shown.push(text),
    log: (line) => logged.push(line),
    limitMs: 60_000,
    waitMs: 300,
    lookMs: 20,
  };
});
afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  closeDb();
  setProviders({});
  vi.unstubAllEnvs();
});

/** Every model is `local/ornith` on the fake router, and `quokka` is a provider whose server quail starts. */
function config(over: Partial<Config> = {}): Config {
  const c: Config = {
    ...structuredClone(DEFAULTS),
    startOllama: false,
    grounding: 'off',
    ...over,
  };
  const { port } = new URL(router.base);
  c.local = { ...c.local, port: Number(port), start: false };
  c.providers = {
    ...c.providers,
    local: localProvider(Number(port)),
    quokka: { kind: 'llama-server', baseUrl: 'http://127.0.0.1:9/v1', start: ['/bin/sleep', '60'] },
  };
  const model = 'local/ornith';
  c.models = { ...c.models, chat: model, code: model, work: model, ask: model, fast: model, heavy: model };
  setProviders(c.providers);
  return c;
}

/** A stand-in for the server quail started for `quokka`: a program of this test's own. */
function startedServer(): ChildProcess {
  const child = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
  children.push(child);
  writeFileSync(
    join(dataDir(), 'provider-servers.json'),
    JSON.stringify({ quokka: { pid: child.pid, bin: '/bin/sleep' } }),
  );
  return child;
}

/** What a quail has noted of a model: a turn on it `running`, or when the last one `ended`. */
type Noted = { running?: unknown; ended?: unknown; makesRoom?: unknown };
const minutesAgo = (minutes: number): Noted => ({ ended: Date.now() - minutes * 60_000 });

/** Another quail that uses or used `model`: by default the process this test was started by, which is running. */
function another(
  model: string,
  noted: Noted = { running: true },
  pid = process.ppid,
  began: string | null | undefined = processStart(pid),
): () => void {
  const folder = join(dataDir(), 'models-in-use');
  mkdirSync(folder, { recursive: true });
  const write = (value: object) => writeFileSync(join(folder, `${pid}.json`), JSON.stringify(value));
  write({ began, models: [{ model, ...noted }] });
  return () => write({ began, models: [] });
}

const isRunning = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;
const schedule = () => addSchedule({ timing: 'daily 8:00', prompt: 'hello', above: 0 });
const load = (id: string) => {
  for (const m of router.routerModels ?? []) m.status = m.id === id ? 'loaded' : 'unloaded';
};

// Schedules run on a Mac only, and so does this: quail knows a server it started by the path `ps` gives, and the `ps` of
// Linux gives just the name.
describe.runIf(process.platform === 'darwin')('a run that needs the memory another quail’s model is in', () => {
  it('leaves the server running, and says which model was in use and how to run it later', async () => {
    const server = startedServer();
    another('quokka/quokka');
    const id = schedule();
    await fireSchedule(config(), id, parts);
    await new Promise((r) => setTimeout(r, 50)); // a signal takes a moment to arrive
    expect(isRunning(server)).toBe(true);
    expect(router.requests).toEqual([]);
    expect(scheduleById(id)?.failure).toMatch(/quokka\/quokka/);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatch(/failed: Another quail is using quokka\/quokka, and only one model fits\./);
    expect(shown[0]).toContain(`quail schedule run ${id}`);
  });

  it('counts a model as in use until 15 minutes after its last turn, and says which of the two it is', async () => {
    const server = startedServer();
    another('quokka/quokka', minutesAgo(14.5));
    const early = schedule();
    await fireSchedule(config(), early, parts);
    expect(isRunning(server)).toBe(true);
    expect(router.requests).toEqual([]);
    expect(shown[0]).toMatch(/failed: Another quail used quokka\/quokka less than 15 minutes ago, and only one model/);
    expect(shown[0]).toContain(`quail schedule run ${early}`);
    expect(shown[0]).not.toMatch(/is using|in use/);

    another('quokka/quokka', minutesAgo(15.1));
    const late = schedule();
    await fireSchedule(config(), late, parts);
    expect(scheduleById(late)?.failure).toBeNull();
    expect(router.requests).toHaveLength(1);
    await vi.waitFor(() => expect(isRunning(server)).toBe(false));
  });

  it('looks again before it repeats a request that the router refused while it loads a model for another quail', async () => {
    const id = schedule();
    router.responder = () => {
      another('local/magpie');
      for (const m of router.routerModels ?? []) m.status = m.id === 'magpie' ? 'loaded' : 'unloaded';
      return { error: { status: 500, message: 'model limit reached, try again later' } };
    };
    await fireSchedule(config(), id, parts);
    expect(router.requests).toHaveLength(1);
    expect(shown[0]).toMatch(/failed: Another quail is using local\/magpie/);
  });

  it('counts the minutes the same after the clock was set back', async () => {
    startedServer();
    another('quokka/quokka', minutesAgo(-14.5));
    const early = schedule();
    await fireSchedule(config(), early, parts);
    expect(scheduleById(early)?.failure).toMatch(/used quokka\/quokka less than 15 minutes ago/);
    another('quokka/quokka', minutesAgo(-15.5));
    const late = schedule();
    await fireSchedule(config(), late, parts);
    expect(scheduleById(late)?.failure).toBeNull();
  });

  it('sees a turn that began while it asked the servers what they have', async () => {
    another('quokka/quokka', minutesAgo(1)); // its server is not running, so nothing is in the way yet
    const c = config();
    vi.spyOn(llamastart, 'llamaHealth').mockImplementationOnce(async () => {
      another('local/magpie');
      load('magpie');
      return 'ok';
    });
    expect(await modelInTheWay(c, 'local/ornith')).toEqual({ model: 'local/magpie', used: 'now' });
    vi.restoreAllMocks();
  });

  it('counts what llama-server and Ollama have in memory together', async () => {
    const run = async (c: Config) => {
      const id = schedule();
      await fireSchedule(c, id, parts);
      return scheduleById(id)?.failure ?? 'answered';
    };
    const onOllama = () => {
      const c = config({ host: ollama.host });
      c.models = { ...c.models, chat: 'small', fast: 'small', heavy: 'small' };
      return c;
    };
    const onRouter = () => config({ host: ollama.host });
    load('magpie');
    another('local/magpie');
    expect(await run(onOllama())).toMatch(/is using local\/magpie/);
    ollama.ps = ['small']; // there already, so it takes no more
    expect(await run(onOllama())).toBe('answered');

    [ollama.ps, router.requests] = [['big'], []];
    load('none');
    another('big');
    expect(await run(onRouter())).toMatch(/is using big/);
    expect(router.requests).toEqual([]);
    load('ornith');
    expect(await run(onRouter())).toBe('answered');

    const server = startedServer();
    another('quokka/quokka');
    ollama.ps = [];
    expect(await run(onOllama())).toMatch(/is using quokka\/quokka/);
    expect(isRunning(server)).toBe(true);
  });

  it('goes on once the 15 minutes are over', async () => {
    startedServer();
    another('quokka/quokka', { ended: Date.now() - 15 * 60_000 + 400 });
    const id = schedule();
    await fireSchedule(config(), id, { ...parts, waitMs: 20_000 });
    expect(logged.join('\n')).toMatch(/used quokka\/quokka less than 15 minutes ago/);
    expect(scheduleById(id)?.failure).toBeNull();
  });

  it.each<[string, Noted, string | null | undefined]>([
    ['no time', {}, processStart(process.ppid)],
    ['a time that is no number', { ended: 'yesterday' }, processStart(process.ppid)],
    ['no number at all', { ended: null, running: 'no' }, processStart(process.ppid)],
    ['no start of its process', { running: true }, null],
  ])('leaves a model alone for 15 minutes after a note with %s was written', async (_, noted, began) => {
    const server = startedServer();
    another('quokka/quokka', noted, process.ppid, began);
    const early = schedule();
    await fireSchedule(config(), early, parts);
    expect(isRunning(server)).toBe(true);
    expect(router.requests).toEqual([]);
    expect(shown[0]).toMatch(/failed: Another quail may be using quokka\/quokka/);

    const longAgo = new Date(Date.now() - 15.1 * 60_000);
    utimesSync(join(dataDir(), 'models-in-use', `${process.ppid}.json`), longAgo, longAgo);
    const late = schedule();
    await fireSchedule(config(), late, parts);
    expect(scheduleById(late)?.failure).toBeNull();
    await vi.waitFor(() => expect(isRunning(server)).toBe(false));
  });

  it('waits, and answers once the other one has let go of it', async () => {
    startedServer();
    const letGo = another('quokka/quokka');
    const id = schedule();
    const running = fireSchedule(config(), id, { ...parts, waitMs: 20_000 });
    await vi.waitFor(() => expect(logged.join('\n')).toMatch(/quokka\/quokka/));
    expect(router.requests).toEqual([]);
    letGo();
    await running;
    expect(scheduleById(id)?.failure).toBeNull();
    expect(router.requests).toHaveLength(1);
  });

  it('doesn’t wait for a quail that has ended, or for a program that has its number by now', async () => {
    another('quokka/quokka', { running: true }, 999_999_999, 'Fri Dec 26 08:00:00 2026');
    another('quokka/quokka', { running: true }, process.ppid, 'Thu Jan  1 00:00:00 1970');
    const server = startedServer();
    const id = schedule();
    await fireSchedule(config(), id, parts);
    expect(scheduleById(id)?.failure).toBeNull();
    expect(router.requests).toHaveLength(1);
    await vi.waitFor(() => expect(isRunning(server)).toBe(false));
  });

  it('doesn’t have the router unload a model in use for its own', async () => {
    load('magpie');
    another('local/magpie');
    const id = schedule();
    await fireSchedule(config(), id, parts);
    expect(router.requests).toEqual([]);
    expect(scheduleById(id)?.failure).toMatch(/local\/magpie/);
  });

  it('answers at once when the other one has the same model, or none in memory', async () => {
    load('ornith');
    another('local/ornith');
    const same = schedule();
    await fireSchedule(config(), same, parts);
    expect(scheduleById(same)?.failure).toBeNull();
    load('none');
    another('local/magpie');
    const none = schedule();
    await fireSchedule(config(), none, parts);
    expect(scheduleById(none)?.failure).toBeNull();
  });

  it('waits for a model that another quail makes room for, though nothing is in memory yet', async () => {
    for (const [other, own] of [
      ['local/magpie', 'quokka/quokka'],
      ['quokka/quokka', 'local/ornith'],
    ]) {
      const done = another(other, { running: true, makesRoom: true });
      expect(await modelInTheWay(config(), own)).toEqual({ model: other, used: 'now', makesRoom: true });
      done();
      expect(await modelInTheWay(config(), own)).toBeUndefined();
    }
  });

  it('stops where it is when the owner loads another model while it runs', async () => {
    load('ornith');
    const id = schedule();
    router.responder = () => {
      load('magpie');
      another('local/magpie');
      return { tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }] };
    };
    await fireSchedule(config(), id, parts);
    expect(router.requests).toHaveLength(1);
    expect(scheduleById(id)?.failure).toMatch(/local\/magpie/);
    expect(listSessions()).toHaveLength(1);
  });

  it('uses one model from beginning to end', async () => {
    const c = config({ grounding: 'always' });
    c.models = { ...c.models, fast: 'local/magpie', heavy: 'local/magpie', embed: 'local/magpie' };
    const id = schedule();
    router.responder = () => ({ content: '{}' });
    await fireSchedule(c, id, parts);
    expect(router.requests.length).toBeGreaterThan(0);
    expect(new Set(router.requests.map((r) => r.model))).toEqual(new Set(['ornith']));
  });
});

describe('what a quail notes of the models it uses', () => {
  const path = () => join(dataDir(), 'models-in-use', `${process.pid}.json`);
  const noted = () => (existsSync(path()) ? JSON.parse(readFileSync(path(), 'utf8')).models : undefined);
  const lately = { ended: expect.closeTo(Date.now(), -5) };
  const conversation = (mode: 'chat' | 'code' = 'chat') =>
    createSession({ config: config(), mode, cwd: dataDir(), model: 'local/ornith' });
  const turnOf = (session: ReturnType<typeof conversation>, text = 'hi') =>
    session.run(text, { signal: new AbortController().signal, approve: async () => 'yes' });
  const answer = async (session: ReturnType<typeof conversation>) => {
    for await (const _ of turnOf(session));
  };
  beforeEach(forgetUses);

  it('is that a turn runs, and then when it ended, written once each', async () => {
    const session = conversation('code');
    const seen: unknown[] = [];
    const files = new Set<number>();
    router.responder = () => {
      seen.push(noted());
      files.add(statSync(path()).ino); // each write makes a new file
      return seen.length < 4
        ? { tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }] }
        : { content: 'done' };
    };
    expect(noted()).toBeUndefined();
    await answer(session);
    expect(seen).toEqual(Array(4).fill([{ model: 'local/ornith', running: true }]));
    expect(files.size).toBe(1);
    expect(noted()).toEqual([{ model: 'local/ornith', ...lately }]);
    expect(JSON.parse(readFileSync(path(), 'utf8')).began).toBe(processStart(process.pid));
    session.close();
    expect(noted()).toBeUndefined();
  });

  it('is when the turn ended too when it was stopped or failed', async () => {
    const session = conversation();
    router.script = [{ error: { status: 400, message: 'no' } }];
    await expect(answer(session)).rejects.toThrow();
    expect(noted()).toEqual([{ model: 'local/ornith', ...lately }]);
    for await (const _ of turnOf(session)) break;
    expect(noted()).toEqual([{ model: 'local/ornith', ...lately }]);
    session.close();
  });

  it('stays while one of two conversations on the model is closed', async () => {
    const [one, other] = [conversation(), conversation()];
    await answer(other);
    await answer(one);
    one.close();
    expect(noted()).toEqual([{ model: 'local/ornith', ...lately }]);
    other.close();
    expect(noted()).toBeUndefined();
  });

  it('is what a command asks of a model outside a turn as well', async () => {
    const seen: unknown[] = [];
    router.responder = () => {
      seen.push(noted());
      return { content: 'ok' };
    };
    config();
    const messages = [{ role: 'user', content: 'hi' }];
    for await (const _ of chatStream('', { model: 'local/magpie', messages, carries: undefined, holdsMoney: false }));
    expect(seen).toEqual([[{ model: 'local/magpie', running: true }]]);
    expect(noted()).toEqual([{ model: 'local/magpie', ...lately }]);
  });

  it('is a model that loads', async () => {
    const c = config();
    router.loadDelayMs = 100;
    const loading = loadLocalModel(c.local, 'magpie', { pollMs: 10 });
    await vi.waitFor(() => expect(router.loads).toEqual(['magpie']));
    expect(noted()).toEqual([{ model: 'local/magpie', running: true }]);
    await loading;
    expect(noted()).toEqual([{ model: 'local/magpie', ...lately }]);
  });

  it('is nothing of a hosted model, and the time of the one on this Mac before it', () => {
    setProviders(DEFAULT_PROVIDERS);
    const turn = {};
    holdModel(turn, 'openrouter/a/b');
    expect(noted()).toBeUndefined();
    holdModel(turn, 'local/ornith');
    holdModel(turn, 'openrouter/a/b'); // the turn goes on there
    expect(noted()).toEqual([{ model: 'local/ornith', ...lately }]);
  });

  it('is nothing of a conversation closed right after its subagent', async () => {
    const session = conversation('code');
    let asked = 0;
    router.responder = () => {
      asked++;
      if (asked > 1) return { content: 'nothing here' };
      return { tool_calls: [{ function: { name: 'task', arguments: { agent: 'explore', task: 'look around' } } }] };
    };
    for await (const ev of turnOf(session, 'look')) if (ev.type === 'tool_end') break;
    expect(asked).toBeGreaterThan(1);
    session.close();
    expect(noted()).toBeUndefined();
  });
});

describe('a run that quail starts itself, beside the owner’s own chats', () => {
  const LONG: Patience = { waitMs: 60_000, lookMs: 30_000 };
  const SHORT: Patience = { waitMs: 300, lookMs: 10 };
  const soon = () => new Promise((resolve) => setTimeout(resolve, 60));
  const never = () => new Promise<void>(() => {});
  let gaveUp: HeldModel[];
  const run = <T>(work: () => Promise<T>, patience = SHORT, signal = new AbortController().signal) => {
    const log = (line: string) => logged.push(line);
    return inRoom(config(), patience, { signal, log, gaveUp: (held) => gaveUp.push(held) }, work);
  };
  beforeEach(() => {
    forgetUses();
    gaveUp = [];
  });

  it('is the only one, and the next begins when it has ended, however it did', async () => {
    const steps: string[] = [];
    let fail = () => {};
    const first = run(() => {
      steps.push('first');
      return new Promise((_, reject) => (fail = () => reject(new Error('broken'))));
    });
    const second = run(async () => steps.push('second'));
    await soon();
    expect(steps).toEqual(['first']);
    fail();
    await expect(first).rejects.toThrow('broken');
    await second;
    expect(steps).toEqual(['first', 'second']);
  });

  it('that is stopped before its turn never begins, and lets nobody past the one that runs', async () => {
    const steps: string[] = [];
    let end = () => {};
    const first = run(() => new Promise<void>((resolve) => (end = resolve)));
    const stop = new AbortController();
    const second = run(async () => steps.push('second'), SHORT, stop.signal);
    const third = run(async () => steps.push('third'));
    stop.abort();
    await expect(second).rejects.toThrow(/abort/i);
    await soon();
    expect(steps).toEqual([]);
    end();
    await Promise.all([first, third]);
    expect(steps).toEqual(['third']);
  });

  it('begins when the answer the owner waits for is written', async () => {
    const chat = {};
    holdModel(chat, 'local/ornith');
    let isBegun = false;
    const begun = run(async () => (isBegun = true));
    await soon();
    expect(isBegun).toBe(false);
    restModel(chat);
    await begun;
    expect(isBegun).toBe(true);
  });

  it('begins when an answer in another quail is written, on the same model too', async () => {
    const end = another('local/ornith');
    let isBegun = false;
    const begun = run(async () => (isBegun = true));
    await soon();
    expect(isBegun).toBe(false);
    end();
    await begun;
  });

  it('waits no longer than it has patience for', async () => {
    holdModel({}, 'local/ornith');
    await expect(run(async () => 'begun', { waitMs: 30, lookMs: 10 })).resolves.toBe('begun');
  });

  it('ends at once when it is stopped while it waits for an answer', async () => {
    holdModel({}, 'local/ornith');
    const stop = new AbortController();
    const waits = run(never, LONG, stop.signal);
    setTimeout(() => stop.abort(), 20);
    await expect(waits).rejects.toThrow(/abort/i);
  });

  it('waits for the memory another quail’s model is in, and the owner’s chats here do not', async () => {
    load('magpie');
    another('local/magpie', minutesAgo(1));
    let end = () => {};
    const asked: string[] = [];
    const doing = run(async () => {
      await new Promise<void>((resolve) => (end = resolve));
      await beforeModelUse('local/ornith').catch((e) => asked.push((e as Error).message));
    });
    await soon();
    await expect(beforeModelUse('local/ornith')).resolves.toBeUndefined(); // a chat’s, while the run goes on
    expect(gaveUp).toEqual([]);
    end();
    await doing;
    expect(asked).toEqual(['Another quail used local/magpie less than 15 minutes ago']);
    expect(gaveUp).toEqual([{ model: 'local/magpie', used: 'lately' }]);
    await expect(beforeModelUse('local/ornith')).resolves.toBeUndefined(); // nothing is left of it afterwards
  });

  it('ends at once when it is stopped while it waits for memory', async () => {
    load('magpie');
    another('local/magpie', minutesAgo(1));
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    await expect(run(() => beforeModelUse('local/ornith', stop.signal), LONG, stop.signal)).rejects.toThrow();
  });
});

describe('withOneModel', () => {
  it('gives every local role but a hosted or an empty one the model of the run', () => {
    const c = config();
    Object.assign(c.models, { fast: 'local/magpie', heavy: '', agent: 'openrouter/x/y', assistant: 'local/magpie' });
    expect(withOneModel(c, 'local/ornith').models).toMatchObject({
      fast: 'local/ornith',
      heavy: '',
      agent: 'openrouter/x/y',
      assistant: 'local/ornith',
    });
    // An empty one is the chat model, whichever that is.
    expect(withOneModel({ ...c, models: { ...c.models, assistant: '' } }, 'local/ornith').models.assistant).toBe('');
  });
});
