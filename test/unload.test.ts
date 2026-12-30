import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { chatStream } from '../src/llm/client';
import { resetModelUse } from '../src/llm/modeluse';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { beginUse, forgetUses, holdModel, processStart, restModel, whileUsing } from '../src/models/inuse';
import { fastModel, prepareModelServer } from '../src/models/providerstart';
import { unloadModels } from '../src/models/unload';
import { beginUnload, isUnloaded, unloadedAt, unloadUnderWay } from '../src/models/unloading';
import { dataDir } from '../src/paths';
import { completeFast } from '../src/util/llm';
import { FakeOllama, held } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { realTempDir, stubHome } from './helpers';

/** Unloading the model on the owner's word: what it frees, what it leaves, when it refuses, and what runs into it. */

const router = new FakeOpenAI('llama');
const ollama = new FakeOllama();
let children: ChildProcess[];
let servers: Server[];

beforeAll(async () => {
  await Promise.all([router.start(), ollama.start()]);
});
afterAll(() => {
  router.close();
  ollama.close();
});
beforeEach(() => {
  router.reset();
  router.singleModel = undefined;
  router.routerModels = [
    { id: 'Ornith-1.5-35B-A3B', status: 'loaded' },
    { id: 'magpie-7b', status: 'unloaded' },
  ];
  ollama.reset();
  [children, servers] = [[], []];
  const home = realTempDir('unload');
  stubHome(home);
  vi.stubEnv('QUAIL_DATA_DIR', join(home, 'data', 'quail'));
  mkdirSync(join(dataDir(), 'models-in-use'), { recursive: true });
  forgetUses();
  resetModelUse();
});
afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  forgetUses();
  setProviders(DEFAULT_PROVIDERS);
  vi.unstubAllEnvs();
});

const ORNITH = 'local/Ornith-1.5-35B-A3B';
const routerPort = () => Number(new URL(router.base).port);

/** Ornith on the fake router for every job, and `quokka`, a provider whose server quail starts, on `quokkaPort`. */
function config(o: { port?: number; quokkaPort?: number; start?: string[] | null } = {}) {
  const { port = routerPort(), quokkaPort = 9, start = ['/bin/sleep', '60'] } = o;
  const c: Config = { ...structuredClone(DEFAULTS), host: ollama.host, startOllama: false };
  c.local = { ...c.local, port, start: false };
  c.providers = {
    ...c.providers,
    local: localProvider(port),
    quokka: { kind: 'llama-server', baseUrl: `http://127.0.0.1:${quokkaPort}/v1`, ...(start ? { start } : {}) },
  };
  c.models = { ...c.models, chat: ORNITH, code: ORNITH, work: ORNITH, ask: ORNITH, fast: ORNITH, heavy: '', embed: '' };
  setProviders(c.providers);
  return c;
}

const QUICK = { pollMs: 10, goneMs: 2000 };
const unload = (c = config(), model?: string) => unloadModels(c, { ...QUICK, model });
const loaded = () => router.routerModels?.filter((m) => m.status === 'loaded').map((m) => m.id);

/** What a small request to `model` answers. */
async function ask(c: Config, model = ORNITH): Promise<string> {
  let text = '';
  for await (const ev of chatStream(c.host, {
    model,
    messages: [{ role: 'user', content: 'hello' }],
    carries: undefined,
    holdsMoney: false,
  }))
    if (ev.type === 'text') text += ev.text;
  return text;
}

/** A program of this test's own as the server quail started for `quokka`. */
function startedServer(): ChildProcess {
  const child = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
  children.push(child);
  noteStarted(child, '/bin/sleep');
  return child;
}
const noteStarted = ({ pid }: ChildProcess, bin: string) =>
  writeFileSync(join(dataDir(), 'provider-servers.json'), JSON.stringify({ quokka: { pid, bin } }));
const isRunning = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

/** Another quail, the process this test was started by, that notes `noted` of `model`. */
function another(model: string, noted: object): void {
  const note = { began: processStart(process.ppid), models: [{ model, ...noted }] };
  writeFileSync(join(dataDir(), 'models-in-use', `${process.ppid}.json`), JSON.stringify(note));
}

/** The note of an unload by the process `pid` that began `ago` ms ago and has not ended. */
const unloadBy = (pid: number, ago = 0) =>
  writeFileSync(
    join(dataDir(), 'models-in-use', 'unload.json'),
    JSON.stringify({ pid, at: Date.now() - ago, state: 'going' }),
  );

describe('unloading the model', () => {
  it('frees the router’s model, waits until it is gone, and says what the next message does', async () => {
    router.unloadDelayMs = 80;
    expect(await unload()).toBe('Ornith 1.5 35B-A3B is unloaded. Your next message loads it again.');
    expect(router.unloads).toEqual(['Ornith-1.5-35B-A3B']);
    expect(loaded()).toEqual([]);
  });

  it('frees a model that another program had the router load, too', async () => {
    router.routerModels![1].status = 'loaded';
    router.routerModels![0].status = 'unloaded';
    expect(await unload()).toBe('Magpie 7B is unloaded. Your next message loads the model it needs.');
  });

  it('says so when nothing is loaded, and when nothing runs', async () => {
    router.routerModels![0].status = 'unloaded';
    expect(await unload()).toBe('No model is loaded.');
    expect(await unload(config({ port: 9 }))).toBe('No model is loaded.');
    expect(router.unloads).toEqual([]);
  });

  it('never says nothing is loaded when the router doesn’t say what it has', async () => {
    const mute = createServer((req, res) => res.writeHead(req.url === '/health' ? 200 : 500).end('{}'));
    servers.push(mute);
    await new Promise<void>((ok) => mute.listen(0, '127.0.0.1', ok));
    const { port } = mute.address() as AddressInfo;
    await expect(unload(config({ port }))).rejects.toThrow(
      `llama-server on port ${port} didn't say what it has loaded. Try again in a moment.`,
    );
  });

  it('says so when the model doesn’t go', async () => {
    router.unloadDelayMs = 400;
    await expect(unloadModels(config(), { pollMs: 10, goneMs: 50 })).rejects.toThrow(
      "Ornith 1.5 35B-A3B didn't unload. Try again in a moment.",
    );
  });

  it('leaves a llama-server of one model alone, and says so', async () => {
    router.routerModels = undefined;
    router.singleModel = 'jay.gguf';
    expect(await unload()).toBe(
      `No model is loaded that quail can unload. The llama-server on port ${routerPort()} was started with one model, so it is left alone.`,
    );
  });

  it('unloads the models of quail’s that Ollama has, and leaves the others', async () => {
    router.routerModels![0].status = 'unloaded';
    const c = config();
    c.models = { ...c.models, chat: 'finch:8b' };
    ollama.ps = ['finch:8b', 'heron:latest'];
    expect(await unload(c)).toBe(
      "Finch 8B is unloaded. Your next message loads it again. Ollama also has Heron, which quail isn't set to use, so it is left there.",
    );
    expect(ollama.unloaded).toEqual(['finch:8b']);
  });

  it('unloads the model of Ollama’s that another quail used a moment ago', async () => {
    router.routerModels![0].status = 'unloaded';
    ollama.ps = ['heron:latest'];
    another('heron', { ended: Date.now() - 5000 });
    expect(await unload()).toBe('Heron is unloaded. Your next message loads the model it needs.');
    expect(ollama.unloaded).toEqual(['heron:latest']);
  });

  it('gives up on an Ollama that never answers, says what is still loaded, and takes its request back', async () => {
    router.routerModels![0].status = 'unloaded';
    const c = config();
    c.models = { ...c.models, chat: 'finch:8b' };
    ollama.ps = ['finch:8b'];
    ollama.stuck = ['/api/generate'];
    const began = Date.now();
    await expect(unloadModels(c, { pollMs: 10, goneMs: 100 })).rejects.toThrow(
      "Finch 8B didn't unload. Try again in a moment.",
    );
    expect(Date.now() - began).toBeLessThan(2000);
    expect(unloadUnderWay()).toBe(false);
  });

  it('shows a name the server gives in one line', async () => {
    router.routerModels = [{ id: 'jay\n\u001b[31mred', status: 'loaded' }];
    const said = await unload();
    expect(said).not.toMatch(/\p{Cc}/u);
  });
});

// quail knows a server it started by the path `ps` gives, and the `ps` of Linux gives just the name.
describe.runIf(process.platform === 'darwin')('the servers quail started', () => {
  it('stops them and waits until they are gone', async () => {
    router.routerModels![0].status = 'unloaded';
    const server = startedServer();
    expect(await unload()).toBe('The server for quokka is stopped. Your next message to it starts it again.');
    expect(isRunning(server)).toBe(false);
  });

  it('names both when it frees a model and stops a server', async () => {
    startedServer();
    expect(await unload()).toBe(
      'Ornith 1.5 35B-A3B is unloaded. The server for quokka is stopped. Your next message loads the model it needs.',
    );
  });

  it('has a turn that begins meanwhile wait, and start the server again', async () => {
    router.routerModels![0].status = 'unloaded';
    startedServer();
    const c = config({ quokkaPort: 9, start: [process.execPath, '-e', '0'] });
    const unloading = unload(c);
    const lines = prepareModelServer(c, 'quokka/quokka', { pollMs: 5, timeoutMs: 20 });
    const first = lines.next();
    expect(await unloading).toMatch(/^The server for quokka is stopped/);
    expect((await first).value).toMatch(/^Starting the server for quokka/);
    await lines.return(undefined);
  });

  it('has a background job that begins meanwhile use the fast model, not the server that is stopping', async () => {
    startedServer();
    router.unloadDelayMs = 60;
    const c = config();
    const unloading = unload(c);
    router.script = [{ content: 'A title' }];
    const request = { messages: [{ role: 'user', content: 'name it' }], carries: undefined };
    expect(await completeFast(c, request, { holdsMoney: false })).toBe('A title');
    await unloading;
    expect(router.requests).toHaveLength(1);
  });

  it('remembers one that outlives the wait until it has ended, so a second try stops it too', async () => {
    router.routerModels![0].status = 'unloaded';
    const server = spawn(process.execPath, [
      '-e',
      "process.on('SIGTERM', () => console.log('told')); console.log('ready'); setInterval(() => {}, 1000)",
    ]);
    children.push(server);
    const said = { text: '' };
    server.stdout.on('data', (d) => (said.text += d));
    await vi.waitFor(() => expect(said.text).toContain('ready'), 5000);
    noteStarted(server, process.execPath);
    const c = config({ quokkaPort: 9 });
    for (const times of [1, 2]) {
      await expect(unloadModels(c, { pollMs: 10, goneMs: 60, model: 'quokka/quokka' })).rejects.toThrow(
        /^The server for quokka was told to stop, and still runs\. Try again in a moment\.$/,
      );
      await vi.waitFor(() => expect(said.text.match(/told/g)).toHaveLength(times));
      // It has the memory still, so a background job goes to it rather than load a second model.
      expect(fastModel(c)).toBe('quokka/quokka');
    }
    server.kill('SIGKILL');
    await vi.waitFor(() => expect(isRunning(server)).toBe(false));
    expect(await unload(c, 'quokka/quokka')).toBe('No model is loaded.');
  });

  it('are not stopped while a model of theirs is in use, also when these settings don’t start them', async () => {
    const server = startedServer();
    const c = config({ start: null });
    const talk = { title: 'Trip' };
    holdModel(talk, 'quokka/quokka');
    const refused = async (why: string) => {
      await expect(unload(c)).rejects.toThrow(why);
      expect(isRunning(server)).toBe(true);
      expect(router.unloads).toEqual([]);
    };
    await refused('“Trip” is using Quokka. Unload it when that is done, or stop it first.');
    restModel(talk);
    another('quokka/quokka', { running: true });
    await refused('Another quail is using Quokka. Unload it when that is done.');
    another('quokka/quokka', { ended: Date.now() - 60_000 });
    expect(await unload(c)).toMatch(/The server for quokka is stopped/);
  });
});

describe('a server quail did not start', () => {
  it('is left alone, and it says so when the conversation is on it', async () => {
    const own = createServer((_, res) => res.end('{"status":"ok"}'));
    servers.push(own);
    await new Promise<void>((ok) => own.listen(0, '127.0.0.1', ok));
    const { port } = own.address() as AddressInfo;
    const left = "Quail didn't start the server for quokka, so it is left alone.";
    router.routerModels![0].status = 'unloaded';
    expect(await unload(config({ quokkaPort: port }), 'quokka/quokka')).toBe(
      `No model is loaded that quail can unload. ${left}`,
    );
    expect(await unload(config({ quokkaPort: port, start: null }), 'quokka/quokka')).toBe(
      `No model is loaded that quail can unload. ${left}`,
    );
    expect(own.listening).toBe(true);
  });
});

describe('an unload while something uses the model', () => {
  const refused = async (why: string, c = config()) => {
    await expect(unload(c)).rejects.toThrow(why);
    expect(router.unloads).toEqual([]);
    expect(loaded()).toEqual(['Ornith-1.5-35B-A3B']);
  };

  it('is refused for a conversation’s turn, by its title, until the turn ends', async () => {
    const talk = { title: 'Quail\nmigration' };
    holdModel(talk, ORNITH);
    await refused('“Quail\\nmigration” is using Ornith 1.5 35B-A3B. Unload it when that is done, or stop it first.');
    talk.title = undefined as never;
    await refused('A conversation is using Ornith 1.5 35B-A3B. Unload it when that is done, or stop it first.');
    restModel(talk);
    expect(await unload()).toMatch(/is unloaded/);
  });

  it('is refused for a background job and for a load, which it tells apart', async () => {
    const end = beginUse(ORNITH);
    await refused('A background job, such as saving a memory, is using Ornith 1.5 35B-A3B. Try again in a moment.');
    end();
    const load = whileUsing(ORNITH, () => new Promise((ok) => setTimeout(ok, 30)), 'loading');
    await refused('Ornith 1.5 35B-A3B is still loading. Unload it once it has loaded.');
    await load;
  });

  it('is refused for another quail that uses it now, and not for one that used it a while ago', async () => {
    another(ORNITH, { running: true });
    await refused('Another quail is using Ornith 1.5 35B-A3B. Unload it when that is done.');
    another(ORNITH, { ended: Date.now() - 60_000 });
    expect(await unload()).toMatch(/is unloaded/);
  });

  it('is not refused for a model it does not free', async () => {
    const c = config({ start: null });
    holdModel({ title: 'Elsewhere' }, 'quokka/quokka');
    expect(await unload(c)).toMatch(/^Ornith 1.5 35B-A3B is unloaded/);
  });

  it('does not hold up requests once it was refused', async () => {
    const end = beginUse(ORNITH);
    const before = unloadedAt();
    await expect(unload()).rejects.toThrow();
    end();
    router.script = [{ content: 'still here' }];
    expect(await ask(config())).toBe('still here');
    expect(unloadedAt()).toBe(before);
  });
});

describe('an unload while another program uses the router', () => {
  /** A request that quail knows nothing of, as a script of the owner's makes, until `release`. */
  async function script() {
    const { until, release } = held();
    router.script = [{ content: 'for the script', until }];
    const answer = fetch(`${router.base}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'Ornith-1.5-35B-A3B', messages: [{ role: 'user', content: 'count' }] }),
    }).then((r) => r.text());
    await vi.waitFor(() => expect(router.requests).toHaveLength(1));
    return { answer, release };
  }

  it('is refused while the model works on something, and frees nothing', async () => {
    ollama.ps = ['finch:8b'];
    const c = config();
    c.models = { ...c.models, chat: 'finch:8b' };
    const { answer, release } = await script();
    await expect(unload(c)).rejects.toThrow('Something is using Ornith 1.5 35B-A3B. Unload it when that is done.');
    expect([router.unloads, ollama.unloaded]).toEqual([[], []]);
    expect(unloadUnderWay()).toBe(false);
    release();
    expect(await answer).toContain('script');
    expect(await unload(c)).toMatch(/is unloaded|are unloaded/);
  });

  it('goes on when the router doesn’t say whether it works', async () => {
    for (const slots of ['off', 'other', 'mute'] as const) {
      router.routerModels![0].status = 'loaded';
      Object.assign(router, { slots, requests: [] });
      const { answer, release } = await script();
      expect(await unloadModels(config(), { ...QUICK, slotsMs: 50 })).toMatch(/is unloaded/);
      release();
      await answer;
    }
  });

  it('never has the router load a model just to ask', async () => {
    router.routerModels = [{ id: 'magpie-7b', status: 'loading' }];
    await unload();
    expect(loaded()).toEqual([]);
  });
});

describe('a request that starts during an unload', () => {
  it('waits for it and loads the model again', async () => {
    router.unloadDelayMs = 80;
    router.script = [{ content: 'loaded again' }];
    const c = config();
    const unloading = unload(c);
    await new Promise((ok) => setTimeout(ok, 20)); // the router has said yes, and the model is on its way out
    const answer = ask(c);
    expect(await unloading).toMatch(/is unloaded/);
    expect(await answer).toBe('loaded again');
    expect(loaded()).toEqual(['Ornith-1.5-35B-A3B']);
  });

  it('waits for another quail’s, and not for one whose quail is gone or that never ended', async () => {
    const c = config();
    unloadBy(process.ppid);
    let answered = false;
    router.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
    const waits = ask(c).then(() => (answered = true));
    await new Promise((ok) => setTimeout(ok, 120));
    expect(answered).toBe(false);
    unloadBy(999_999);
    await waits;
    unloadBy(process.ppid, 61_000);
    expect(await ask(c)).toBe('two');
  });

  it('gives up the wait when it is stopped', async () => {
    unloadBy(process.ppid);
    const stop = new AbortController();
    const messages = [{ role: 'user', content: 'hello' }];
    const request = { model: ORNITH, messages, carries: undefined, holdsMoney: false, signal: stop.signal };
    const answer = chatStream(config().host, request).next();
    setTimeout(() => stop.abort(), 20);
    await expect(answer).rejects.toThrow(/interrupted/i);
  });

  it('is told of a second unload that one is under way', async () => {
    router.unloadDelayMs = 60;
    const first = unload();
    await expect(unload()).rejects.toThrow('The model is already being unloaded.');
    expect(await first).toMatch(/is unloaded/);
  });
});

describe('two quails that unload in the same instant', () => {
  it('never leave each other’s note of an unload under way behind', async () => {
    unloadBy(process.ppid);
    const end = beginUnload();
    expect(unloadUnderWay()).toBe(true);
    end(false);
    expect(unloadUnderWay()).toBe(false);
    router.script = [{ content: 'at once' }];
    expect(await ask(config())).toBe('at once');
  });

  it('leave what the other wrote when it was done', () => {
    unloadBy(process.ppid);
    const end = beginUnload();
    const out = { pid: process.ppid, at: Date.now() - 5, state: 'out' };
    writeFileSync(join(dataDir(), 'models-in-use', 'unload.json'), JSON.stringify(out));
    end(false);
    expect([isUnloaded(), unloadedAt()]).toEqual([true, out.at]);
  });
});

describe('what quail remembers of an unload', () => {
  it('that the model is out, until something uses one again', async () => {
    expect(isUnloaded()).toBe(false);
    await unload();
    expect(isUnloaded()).toBe(true);
    const at = unloadedAt();
    router.script = [{ content: 'hello' }];
    await ask(config());
    expect(isUnloaded()).toBe(false);
    expect(unloadedAt()).toBe(at);
  });

  it('nothing of one that found no model loaded', async () => {
    router.routerModels![0].status = 'unloaded';
    await unload();
    expect(unloadedAt()).toBeUndefined();
    expect(existsSync(join(dataDir(), 'models-in-use', 'unload.json'))).toBe(false);
  });
});
