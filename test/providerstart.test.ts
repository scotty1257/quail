import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { restartableServer } from '../src/agent/restart';
import { type Config, DEFAULTS } from '../src/config';
import { INTERRUPTED_NOTE } from '../src/interaction/strip';
import { localProvider, setProviders } from '../src/llm/providers';
import { forgetUses } from '../src/models/inuse';
import { isGone } from '../src/models/llamastart';
import {
  ensureProviderServer,
  fastModel,
  ProviderStartError,
  prepareModelServer,
  providerLogPath,
  startableProvider,
  startId,
  stopStartedServers,
} from '../src/models/providerstart';
import { createSession } from '../src/modes';
import { dataDir } from '../src/paths';
import { FakeOpenAI } from './fake-openai';
import { tempDir } from './helpers';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  rmSync(join(dataDir(), 'provider-servers.json'), { force: true });
});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

/**
 * A stand-in on `port`: /health answers 200, and a router's /v1/models and /models/unload when `router` is given. As
 * llama-server's, it says yes to an unload before the model is gone, `goneMs` later (at once by default).
 */
async function fakeServer(
  port: number,
  router?: { loaded: string[]; unloaded: string[]; goneMs?: number; listMs?: number },
) {
  const s = createServer((req, res) => {
    if (req.url === '/health') return res.writeHead(200).end('{"status":"ok"}');
    if (router && req.url === '/v1/models') {
      const data = [...new Set(['ornith', ...router.loaded])].map((id) => ({
        id,
        status: { value: router.loaded.includes(id) ? 'loaded' : 'unloaded' },
      }));
      return void setTimeout(() => res.writeHead(200).end(JSON.stringify({ data })), router.listMs ?? 0);
    }
    if (router && req.url === '/models/load') {
      req.on('data', (body) => router.loaded.push(JSON.parse(String(body)).model));
      req.on('end', () => res.writeHead(200).end('{"success":true}'));
      return;
    }
    if (router && req.url === '/models/unload') {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const { model } = JSON.parse(body) as { model: string };
        router.unloaded.push(model);
        const go = () => (router.loaded = router.loaded.filter((id) => id !== model));
        if (router.goneMs) setTimeout(go, router.goneMs);
        else go();
        res.writeHead(200).end('{"success":true}');
      });
      return;
    }
    res.writeHead(404).end();
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(port, '127.0.0.1', r));
}

/** A config with quail's router on `localPort` and a `quokka` provider on `port` with `start`. */
function configWith(port: number, start: unknown, localPort = 1, baseUrl = `http://127.0.0.1:${port}/v1`): Config {
  const config = structuredClone(DEFAULTS);
  config.local = { ...config.local, port: localPort };
  config.providers = {
    ...config.providers,
    local: localProvider(localPort),
    quokka: { kind: 'llama-server', baseUrl, start: start as string[] },
  };
  return config;
}

const BIN = process.execPath; // a file that exists, standing in for the patched llama-server

/** A spawn that records its call and brings up a fake server on the port instead of running anything. */
function fakeSpawn(port: number, pid = 4242) {
  const calls: { bin: string; args: string[]; opts: SpawnOptions }[] = [];
  const spawn = (bin: string, args: string[], opts: SpawnOptions) => {
    calls.push({ bin, args, opts });
    void fakeServer(port);
    return Object.assign(new EventEmitter(), { pid, unref() {} }) as unknown as ChildProcess;
  };
  return { calls, spawn };
}

const startedFile = () => join(dataDir(), 'provider-servers.json');

describe('which providers quail starts', () => {
  it('a provider with a start command on this machine, its program and ~ expanded', () => {
    const p = startableProvider(configWith(8091, ['~/bin/llama-server', '-m', '~/models/q.gguf']), 'quokka/quokka');
    expect(p).toEqual({
      name: 'quokka',
      port: 8091,
      argv: [join(homedir(), 'bin/llama-server'), '-m', join(homedir(), 'models/q.gguf')],
    });
    expect(startableProvider(configWith(8091, undefined), 'quokka/quokka')).toBeUndefined();
    expect(startableProvider(configWith(8091, [BIN]), 'local/ornith')).toBeUndefined();
    expect(startableProvider(configWith(8091, [BIN]), 'qwen3:8b')).toBeUndefined();
  });

  it('refuses a start command it cannot run safely, saying what to fix', () => {
    const refused = (start: unknown, baseUrl?: string) => () =>
      startableProvider(configWith(8091, start, 1, baseUrl), 'quokka/quokka');
    expect(refused('llama-server -m x')).toThrow(/must be a list of strings/);
    expect(refused([])).toThrow(/must be a list of strings/);
    expect(refused([BIN, 3])).toThrow(/must be a list of strings/);
    const whole = refused(['llama-server --api-key fake-key -m x.gguf']);
    expect(whole).toThrow(
      new ProviderStartError("[providers.quokka] start must start with the program's full path (or ~/…)"),
    );
    expect(refused([BIN], 'https://example.com:8091/v1')).toThrow(/127\.0\.0\.1/);
    expect(refused([BIN], 'http://10.0.0.2:8091/v1')).toThrow(/127\.0\.0\.1/);
    expect(refused([BIN], 'http://127.0.0.1/v1')).toThrow(/127\.0\.0\.1/);
    expect(refused([BIN], 'nonsense')).toThrow(ProviderStartError);
  });

  it.each([
    ['http://fake-user:fake-pass@10.0.0.2:8091/v1?key=fake-key#fake-part', ' (it is http://10.0.0.2:8091/v1)'],
    ['fake-user:fake-pass@127.0.0.1:8091/v1', ''],
    ['127.0.0.1:8091/v1', undefined],
    ['localhost:8091/v1', ''],
  ])('never shows the user, password or key of a baseUrl it refuses: %s', (baseUrl, shown) => {
    const refused = () => startableProvider(configWith(8091, [BIN], 1, baseUrl), 'quokka/quokka');
    const must = '[providers.quokka] baseUrl must be http://127.0.0.1:<port>/v1 for quail to start its server';
    const noUrl = "[providers.quokka] baseUrl isn't a URL, so quail won't start its server";
    expect(refused).toThrow(new ProviderStartError(shown === undefined ? noUrl : `${must}${shown}`));
  });
});

describe('starting a provider server', () => {
  it('runs the command detached from the home folder, logs it, remembers it and waits for /health', async () => {
    const port = await freePort();
    const config = configWith(port, [BIN, '--port', String(port)]);
    const { calls, spawn } = fakeSpawn(port);
    await ensureProviderServer(config, startableProvider(config, 'quokka/quokka')!, { spawn, pollMs: 20 });
    expect(calls).toHaveLength(1);
    expect(calls[0].bin).toBe(BIN);
    expect(calls[0].args).toEqual(['--port', String(port)]);
    expect(calls[0].opts).toMatchObject({ detached: true, cwd: homedir() });
    expect(readFileSync(providerLogPath('quokka'), 'utf8')).toContain(`quail started quokka`);
    expect(JSON.parse(readFileSync(startedFile(), 'utf8'))).toEqual({
      quokka: { pid: 4242, bin: BIN, start: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
  });

  it('leaves a server that already answers alone', async () => {
    const port = await freePort();
    await fakeServer(port);
    const config = configWith(port, [BIN]);
    const { calls, spawn } = fakeSpawn(port);
    await ensureProviderServer(config, startableProvider(config, 'quokka/quokka')!, { spawn, pollMs: 20 });
    expect(calls).toHaveLength(0);
  });

  it("frees the GPU first: unloads the router's model and stops the other servers quail started", async () => {
    const [port, localPort] = [await freePort(), await freePort()];
    const router = { loaded: ['inkling'], unloaded: [] as string[] };
    await fakeServer(localPort, router);
    writeFileSync(startedFile(), JSON.stringify({ loyal: { pid: 777, bin: '/opt/llama-server' } }));
    const killed: number[] = [];
    const config = configWith(port, [BIN], localPort);
    const { spawn } = fakeSpawn(port);
    await ensureProviderServer(config, startableProvider(config, 'quokka/quokka')!, {
      spawn,
      pollMs: 20,
      command: (pid) => (pid === 777 ? '/opt/llama-server' : undefined),
      kill: (pid) => killed.push(pid),
      isAlive: () => false,
    });
    expect(router.unloaded).toEqual(['inkling']);
    expect(killed).toEqual([777]);
    expect(Object.keys(JSON.parse(readFileSync(startedFile(), 'utf8')))).toEqual(['quokka']);
  });

  // Two large models at once don't fit: the one that comes second fails with a compute error.
  it('starts it only once the model and the servers before it have left the memory', async () => {
    const [port, localPort] = [await freePort(), await freePort()];
    const router = { loaded: ['inkling', 'magpie'], unloaded: [] as string[], goneMs: 80 };
    await fakeServer(localPort, router);
    writeFileSync(startedFile(), JSON.stringify({ loyal: { pid: 777, bin: '/opt/llama-server' } }));
    let ending = 0;
    const { spawn } = fakeSpawn(port);
    const there: unknown[] = [];
    const noted: string[] = [];
    const config = configWith(port, [BIN], localPort);
    await ensureProviderServer(config, startableProvider(config, 'quokka/quokka')!, {
      spawn: (...call) => {
        there.push([...router.loaded], Date.now() - ending >= 150);
        return spawn(...call);
      },
      pollMs: 20,
      command: () => '/opt/llama-server',
      kill: () => (ending = Date.now()),
      isAlive: () => {
        noted.push(readFileSync(join(dataDir(), 'models-in-use', `${process.pid}.json`), 'utf8'));
        return Date.now() - ending < 150;
      },
    });
    expect(there).toEqual([[], true]);
    for (const note of noted) expect(note).toContain('"model":"quokka/quokka","running":true,"makesRoom":true');
  });

  it('starts it all the same when the model before it doesn’t go', async () => {
    const [port, localPort] = [await freePort(), await freePort()];
    await fakeServer(localPort, { loaded: ['inkling'], unloaded: [], goneMs: 60_000 });
    const config = configWith(port, [BIN], localPort);
    const { calls, spawn } = fakeSpawn(port);
    await ensureProviderServer(config, startableProvider(config, 'quokka/quokka')!, { spawn, pollMs: 20, goneMs: 60 });
    expect(calls).toHaveLength(1);
  });

  it('says why when the server stops while starting, with the end of its log', async () => {
    const port = await freePort();
    const config = configWith(port, [BIN]);
    const spawn = () => {
      writeFileSync(providerLogPath('quokka'), 'error: unknown model architecture\n', { flag: 'a' });
      const child = Object.assign(new EventEmitter(), { pid: 1, unref() {} });
      setTimeout(() => child.emit('exit', 1, null), 5);
      return child as unknown as ChildProcess;
    };
    await expect(
      ensureProviderServer(config, startableProvider(config, 'quokka/quokka')!, { spawn, pollMs: 20 }),
    ).rejects.toThrow(/stopped while starting \(exit code 1\)[\s\S]*unknown model architecture/);
  });

  it('names the program when it does not exist', async () => {
    const config = configWith(await freePort(), ['/nowhere/llama-server']);
    await expect(ensureProviderServer(config, startableProvider(config, 'quokka/quokka')!)).rejects.toThrow(
      /\/nowhere\/llama-server, which doesn't exist/,
    );
  });
});

describe('Stop while a provider server starts', () => {
  /** A spawn whose server never answers. Each start's child is kept, for a test that ends it. */
  function heldSpawn() {
    const started: EventEmitter[] = [];
    const spawn = () => {
      const child = Object.assign(new EventEmitter(), { pid: 4242, unref() {} });
      started.push(child);
      return child as unknown as ChildProcess;
    };
    return { started, spawn };
  }

  /** A start of quokka's server on a free port that was stopped as soon as the program ran. */
  async function stoppedStart() {
    const port = await freePort();
    const config = configWith(port, [BIN]);
    const provider = startableProvider(config, 'quokka/quokka')!;
    const { started, spawn } = heldSpawn();
    const start = (signal?: AbortSignal) =>
      ensureProviderServer(config, provider, { spawn, pollMs: 20, ...(signal ? { signal } : {}) });
    const stop = new AbortController();
    const first = start(stop.signal);
    await vi.waitFor(() => expect(started).toHaveLength(1));
    stop.abort();
    await first;
    return { port, started, start };
  }

  /** Waits until quail has asked /health `times` more, so a start has found the server not answering. */
  async function askedAgain(times: number) {
    const asked = vi.spyOn(globalThis, 'fetch');
    await vi.waitFor(() => expect(asked.mock.calls.length).toBeGreaterThanOrEqual(times));
    asked.mockRestore();
  }

  it('ends the wait at once, and the next message waits for the same server', async () => {
    const { port, started, start } = await stoppedStart();
    const next = start();
    await askedAgain(2);
    await fakeServer(port);
    await next;
    expect(started).toHaveLength(1);
  });

  it('the next messages start one server between them when that one ends meanwhile', async () => {
    const { port, started, start } = await stoppedStart();
    const next = Promise.all([start(), start()]);
    await askedAgain(4);
    started[0].emit('exit', null, 'SIGTERM');
    await vi.waitFor(() => expect(started.length).toBeGreaterThanOrEqual(2));
    await fakeServer(port);
    await next;
    expect(started).toHaveLength(2);
  });

  it('another provider on the same port starts its own server, and does not take that one for it', async () => {
    const { port, started } = await stoppedStart();
    const config = configWith(port, [BIN]);
    config.providers.wombat = { ...config.providers.quokka };
    const { started: startedNext, spawn } = heldSpawn();
    const stopped: number[] = [];
    const kill = (pid: number) => void stopped.push(pid);
    const wombat = startableProvider(config, 'wombat/wombat')!;
    const next = ensureProviderServer(config, wombat, {
      spawn,
      pollMs: 20,
      command: () => BIN,
      kill,
      isAlive: () => false,
    });
    await vi.waitFor(() => expect(startedNext).toHaveLength(1));
    expect(stopped).toEqual([4242]);
    await fakeServer(port);
    await next;
    expect(started).toHaveLength(1);
  });

  it('says and starts nothing for a turn that was stopped before it came to the server', async () => {
    const { started, spawn } = heldSpawn();
    const said: string[] = [];
    const config = configWith(await freePort(), [BIN]);
    for await (const text of prepareModelServer(config, 'quokka/quokka', { spawn, signal: AbortSignal.abort() }))
      said.push(text);
    expect([said, started]).toEqual([[], []]);
  });

  it('leaves a server that stopped by itself to be started again by the next message', async () => {
    const { port, started, start } = await stoppedStart();
    started[0].emit('exit', 1, null);
    const next = start();
    await vi.waitFor(() => expect(started).toHaveLength(2));
    await fakeServer(port);
    await next;
  });

  it('a server stopped to make room for another model is started again, not waited for', async () => {
    const { port, started, start } = await stoppedStart();
    expect(stopStartedServers(undefined, { command: () => BIN, kill: () => {} })).toEqual(['quokka']);
    const next = start();
    await vi.waitFor(() => expect(started).toHaveLength(2));
    await fakeServer(port);
    await next;
  });

  it('ends the wait for a server that is slow to end, and starts nothing until it has', async () => {
    writeFileSync(startedFile(), JSON.stringify({ loyal: { pid: 777, bin: BIN } }));
    const config = configWith(await freePort(), [BIN]);
    const { started, spawn } = heldSpawn();
    const stop = new AbortController();
    const kill = vi.fn(() => setTimeout(() => stop.abort(), 20));
    let isAlive = true;
    const o = { spawn, pollMs: 20, command: () => BIN, kill, isAlive: () => isAlive };
    const quokka = startableProvider(config, 'quokka/quokka')!;
    await ensureProviderServer(config, quokka, { ...o, signal: stop.signal });
    expect([kill.mock.calls.length, started]).toEqual([1, []]);

    // The next message: that server is told once, and has the memory still.
    const next = ensureProviderServer(config, quokka, o);
    await new Promise((r) => setTimeout(r, 100));
    expect(started).toEqual([]);
    isAlive = false;
    await vi.waitFor(() => expect(started).toHaveLength(1));
    await fakeServer(quokka.port);
    await next;
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('starts nothing when it comes while the GPU is being freed', async () => {
    const [port, localPort] = [await freePort(), await freePort()];
    let unloading = false;
    const router = createServer((req, res) => {
      if (req.url === '/models/unload')
        unloading = true; // never answered
      else res.writeHead(200).end(JSON.stringify({ data: [{ id: 'ornith', status: { value: 'loaded' } }] }));
    });
    servers.push(router);
    await new Promise<void>((r) => router.listen(localPort, '127.0.0.1', r));
    const config = configWith(port, [BIN], localPort);
    const { started, spawn } = heldSpawn();
    const stop = new AbortController();
    const start = ensureProviderServer(config, startableProvider(config, 'quokka/quokka')!, {
      spawn,
      pollMs: 20,
      signal: stop.signal,
    });
    await vi.waitFor(() => expect(unloading).toBe(true));
    stop.abort();
    await start;
    expect(started).toHaveLength(0);
    router.closeAllConnections();
  });

  it('ends the turn as any stopped one, and the next message is answered once the server is ready', async () => {
    const llama = new FakeOpenAI('llama');
    llama.loading = true;
    await llama.start();
    const config = configWith(Number(new URL(llama.base).port), [BIN]);
    Object.assign(config, { grounding: 'off', checkpoints: false });
    config.local = { ...config.local, start: false };
    config.models = { ...config.models, chat: 'quokka/quokka', fast: 'quokka/quokka', heavy: '', embed: '' };
    setProviders(config.providers);
    const s = createSession({
      config,
      mode: 'chat',
      cwd: tempDir('stop-start'),
      model: 'quokka/quokka',
      skills: false,
    });
    const notices: string[] = [];
    const send = async (text: string, signal: AbortSignal) => {
      for await (const e of s.run(text, { signal, approve: async () => 'yes' }))
        if (e.type === 'notice') notices.push(e.text);
    };
    const stop = new AbortController();
    const turn = expect(send('hello', stop.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(notices).toEqual([expect.stringMatching(/^Starting the server for quokka/)]));
    stop.abort();
    await turn;
    expect(llama.requests).toHaveLength(0);
    expect(s.conversation.view.messages).toMatchObject([
      { role: 'user', content: expect.stringMatching(/hello$/) },
      { role: 'assistant', content: INTERRUPTED_NOTE },
    ]);

    llama.loading = false;
    llama.script = [{ content: 'good morning' }];
    await send('go on', new AbortController().signal);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'good morning' });
    await llama.close();
    setProviders(DEFAULTS.providers);
  });
});

describe('stopping the servers quail started', () => {
  it('stops one only while its pid still runs the program quail started, and forgets each either way', () => {
    writeFileSync(
      startedFile(),
      JSON.stringify({ quokka: { pid: 10, bin: '/b/llama-server' }, loyal: { pid: 11, bin: '/b/llama-server' } }),
    );
    const killed: number[] = [];
    const stopped = stopStartedServers(undefined, {
      command: (pid) => (pid === 10 ? '/b/llama-server' : '/usr/bin/vim'), // pid 11 was reused
      kill: (pid) => killed.push(pid),
    });
    expect(stopped).toEqual(['quokka']);
    expect(killed).toEqual([10]);
    expect(JSON.parse(readFileSync(startedFile(), 'utf8'))).toEqual({});
  });

  it('stops nothing when there is no record', () => {
    expect(stopStartedServers()).toEqual([]);
  });
});

describe('before a turn', () => {
  const collect = async (g: AsyncGenerator<string>) => {
    const out: string[] = [];
    for await (const s of g) out.push(s);
    return out;
  };

  it('announces a start before waiting for it', async () => {
    const port = await freePort();
    const { calls, spawn } = fakeSpawn(port);
    const lines = await collect(prepareModelServer(configWith(port, [BIN]), 'quokka/quokka', { spawn, pollMs: 20 }));
    expect(lines).toEqual([`Starting the server for quokka (log: ${providerLogPath('quokka')})…`]);
    expect(calls).toHaveLength(1);
  });

  it('a local/… model stops the servers quail started, to make room for it', async () => {
    writeFileSync(startedFile(), JSON.stringify({ quokka: { pid: 10, bin: '/b/llama-server' } }));
    const killed: number[] = [];
    const lines = await collect(
      prepareModelServer(configWith(8091, [BIN], await freePort()), 'local/ornith', {
        command: () => '/b/llama-server',
        kill: (pid) => killed.push(pid),
        isAlive: () => false,
      }),
    );
    expect(killed).toEqual([10]);
    expect(lines).toEqual(['Stopped the server for quokka to make room for local/ornith']);
  });

  it('a local/… model waits until those servers have ended, and says so before the wait', async () => {
    writeFileSync(startedFile(), JSON.stringify({ quokka: { pid: 10, bin: '/b/llama-server' } }));
    let isAlive = true;
    const noted = () => readFileSync(join(dataDir(), 'models-in-use', `${process.pid}.json`), 'utf8');
    const turn = prepareModelServer(configWith(8091, [BIN], await freePort()), 'local/ornith', {
      command: () => '/b/llama-server',
      kill: () => {},
      isAlive: () => isAlive,
      pollMs: 5,
    });
    expect((await turn.next()).value).toMatch(/^Stopped the server for quokka/);
    let ready = false;
    const rest = turn.next().then(() => (ready = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(ready).toBe(false);
    // Nothing is in memory now. A scheduled run that lost its server to this would start it again (schedule/room.ts).
    expect(JSON.parse(noted()).models).toContainEqual({ model: 'local/ornith', running: true, makesRoom: true });
    isAlive = false;
    await rest;
    expect(ready).toBe(true);
    expect(noted()).not.toContain('makesRoom');
  });

  it('a mid-turn loss restarts a provider server quail can start', () => {
    const restartable = (start: unknown) => {
      const config = configWith(8091, start);
      setProviders(config.providers); // as loadConfig does
      return restartableServer(config, 'quokka/quokka');
    };
    expect(restartable([BIN])?.name).toBe('the server for quokka');
    expect(restartable(undefined)).toBeUndefined();
    expect(restartable('bad')).toBeUndefined();
    setProviders(DEFAULTS.providers);
  });
});

describe('two models that want the memory at once', () => {
  /** Servers that run from their start until they are told to stop, and a router that takes a while to let go of one. */
  async function mac({ goneMs = 150 } = {}) {
    const [port, wombatPort, localPort] = [await freePort(), await freePort(), await freePort()];
    const router = { loaded: ['magpie'], unloaded: [] as string[], goneMs };
    await fakeServer(localPort, router);
    const config = configWith(port, [BIN], localPort);
    config.providers.wombat = {
      ...config.providers.quokka,
      baseUrl: `http://127.0.0.1:${wombatPort}/v1`,
      start: [BIN, 'wombat'],
    };
    const runs = new Map<number, { name: string; child: EventEmitter }>();
    const begun: string[] = [];
    /** What had the memory at each start, beside the one that starts. */
    const beside: string[][] = [];
    const o = {
      pollMs: 10,
      command: () => BIN,
      isAlive: (pid: number) => runs.has(pid),
      spawn: (_bin: string, args: string[]) => {
        const name = args[0] ?? 'quokka';
        const pid = 5000 + begun.length;
        beside.push([...router.loaded, ...[...runs.values()].map((run) => run.name)]);
        const child = Object.assign(new EventEmitter(), { pid, unref() {} });
        runs.set(pid, { name, child });
        begun.push(name);
        return child as unknown as ChildProcess;
      },
      kill: (pid: number) =>
        void setTimeout(() => {
          const run = runs.get(pid);
          runs.delete(pid);
          run?.child.emit('exit', null, 'SIGTERM');
        }, 50),
    };
    const running = () => [...runs.values()].map((run) => run.name);
    return { config, router, o, runs, begun, beside, running, ports: { quokka: port, wombat: wombatPort } };
  }
  const lines = async (g: AsyncGenerator<string>) => {
    const said: string[] = [];
    for await (const line of g) said.push(line);
    return said;
  };

  it('are never in it together: the later message gets it, once the one before has gone', async () => {
    const { config, router, o, begun, beside, running, ports } = await mac();
    const first = lines(prepareModelServer(config, 'quokka/quokka', o)).catch((e: Error) => e.message);
    await vi.waitFor(() => expect(router.unloaded).toEqual(['magpie']));
    const second = lines(prepareModelServer(config, 'wombat/wombat', o));
    await vi.waitFor(() => expect(begun).toEqual(['quokka', 'wombat']));
    expect(beside).toEqual([[], []]);
    expect(await first).toMatch(/The server for quokka stopped while starting/);
    await fakeServer(ports.wombat);
    await second;
    expect(running()).toEqual(['wombat']);
  });

  it('nor is one of quail’s router with a server that waits to be started', async () => {
    const { config, router, o, begun, running } = await mac();
    const first = lines(prepareModelServer(config, 'quokka/quokka', o)).catch((e: Error) => e.message);
    await vi.waitFor(() => expect(router.unloaded).toEqual(['magpie']));
    const second = await lines(prepareModelServer(config, 'local/ornith', o));
    expect([begun, running()]).toEqual([['quokka'], []]);
    expect(second).toEqual(['Stopped the server for quokka to make room for local/ornith']);
    expect(await first).toMatch(/stopped while starting/);
  });

  it('nor is a server with the model of quail’s router that the message before it waits to load', async () => {
    const { config, router, o, runs, begun, beside, ports } = await mac();
    router.loaded = [];
    runs.set(4999, { name: 'wombat', child: new EventEmitter() });
    writeFileSync(startedFile(), JSON.stringify({ wombat: { pid: 4999, bin: BIN } }));
    const first = lines(prepareModelServer(config, 'local/ornith', o));
    const second = lines(prepareModelServer(config, 'quokka/quokka', o));
    expect(await first).toEqual(['Stopped the server for wombat to make room for local/ornith']);
    expect(router.loaded).toEqual(['ornith']); // before its request asks for it, so the next one finds it there
    await vi.waitFor(() => expect(begun).toEqual(['quokka']));
    expect([router.unloaded, beside]).toEqual([['ornith'], [[]]]);
    await fakeServer(ports.quokka);
    await second;
    stopStartedServers(undefined, o);
  });

  it('nor is one server twice, when another quail starts it meanwhile', async () => {
    const { config, router, o, runs, begun, ports } = await mac();
    const quokka = startableProvider(config, 'quokka/quokka')!;
    const start = () => {
      runs.set(6000, { name: 'quokka', child: new EventEmitter() });
      writeFileSync(startedFile(), JSON.stringify({ quokka: { pid: 6000, bin: BIN, start: startId(quokka) } }));
    };
    const failing = lines(prepareModelServer(config, 'quokka/quokka', o)).catch((e: Error) => e.message);
    await vi.waitFor(() => expect(router.unloaded).toEqual(['magpie']));
    start();
    await new Promise((r) => setTimeout(r, 250));
    runs.delete(6000);
    expect(await failing).toMatch(/The server for quokka stopped while starting/);

    router.loaded = ['magpie'];
    const waiting = lines(prepareModelServer(config, 'quokka/quokka', o));
    await vi.waitFor(() => expect(router.unloaded).toEqual(['magpie', 'magpie']));
    start();
    await new Promise((r) => setTimeout(r, 250));
    await fakeServer(ports.quokka);
    await waiting;
    expect(begun).toEqual([]);
    stopStartedServers(undefined, o);
  });

  it('nor is one that was started with other settings, which would never answer: it is replaced', async () => {
    const { config, router, o, runs, begun, beside, ports } = await mac();
    router.loaded = [];
    const before = startableProvider(config, 'quokka/quokka')!;
    config.providers.quokka.start = [BIN, 'quokka', '--port', String(ports.quokka)];
    runs.set(6000, { name: 'old quokka', child: new EventEmitter() });
    writeFileSync(startedFile(), JSON.stringify({ quokka: { pid: 6000, bin: BIN, start: startId(before) } }));
    const start = lines(prepareModelServer(config, 'quokka/quokka', o));
    await vi.waitFor(() => expect(begun).toEqual(['quokka']));
    expect(beside).toEqual([[]]);
    await fakeServer(ports.quokka);
    await start;
    stopStartedServers(undefined, o);
  });

  it('a server of another quail’s that never answers is stopped, so the next message starts one', async () => {
    const { config, router, o, runs, begun, beside, ports } = await mac();
    router.loaded = [];
    runs.set(6000, { name: 'hanging', child: new EventEmitter() });
    const start = startId(startableProvider(config, 'quokka/quokka')!);
    writeFileSync(startedFile(), JSON.stringify({ quokka: { pid: 6000, bin: BIN, start } }));
    const turn = () => lines(prepareModelServer(config, 'quokka/quokka', { ...o, timeoutMs: 300 }));
    await expect(turn()).rejects.toThrow(/didn't become ready/);
    expect(begun).toEqual([]);
    const next = turn();
    await vi.waitFor(() => expect(begun).toEqual(['quokka']));
    expect(beside).toEqual([[]]);
    await fakeServer(ports.quokka);
    await next;
    stopStartedServers(undefined, o);
  });

  it('nor does a message that was stopped before it knew what is in memory unload that', async () => {
    const { config, router, o } = await mac();
    Object.assign(router, { listMs: 60 });
    const asked = vi.spyOn(globalThis, 'fetch');
    const stop = new AbortController();
    const start = lines(prepareModelServer(config, 'quokka/quokka', { ...o, signal: stop.signal }));
    await vi.waitFor(() => expect(asked.mock.calls.join()).toContain('/v1/models'));
    stop.abort();
    await start;
    await new Promise((r) => setTimeout(r, 120));
    asked.mockRestore();
    expect(router.unloaded).toEqual([]);
  });

  it('nor when another quail loads one meanwhile', async () => {
    const { config, router, o, begun, beside, ports } = await mac();
    const start = lines(prepareModelServer(config, 'quokka/quokka', o));
    await vi.waitFor(() => expect(router.unloaded).toEqual(['magpie']));
    router.loaded.push('wren');
    await vi.waitFor(() => expect(begun).toEqual(['quokka']));
    expect([router.unloaded, beside]).toEqual([['magpie', 'wren'], [[]]]);
    await fakeServer(ports.quokka);
    await start;
    stopStartedServers(undefined, o);
  });

  it('and a router that hangs has its model still: only one that isn’t there has none', async () => {
    const [hanging, other, nobody] = [await freePort(), await freePort(), await freePort()];
    const hangs = createServer(() => {}); // never answers
    servers.push(hangs);
    await new Promise<void>((r) => hangs.listen(hanging, '127.0.0.1', r));
    expect(await isGone(hanging, 50)).toBe(false);
    expect(await isGone(nobody, 50)).toBe(true);
    const noLlama = createServer((_, res) => res.writeHead(404).end());
    servers.push(noLlama);
    await new Promise<void>((r) => noLlama.listen(other, '127.0.0.1', r));
    expect(await isGone(other)).toBe(true);
    hangs.closeAllConnections();
  });

  it('a message that was stopped while it waited in line takes nothing', async () => {
    const { config, router, o, begun, running, ports } = await mac();
    const first = lines(prepareModelServer(config, 'quokka/quokka', o));
    await vi.waitFor(() => expect(router.unloaded).toEqual(['magpie']));
    const stop = new AbortController();
    const second = lines(prepareModelServer(config, 'wombat/wombat', { ...o, signal: stop.signal }));
    setTimeout(() => stop.abort(), 30);
    await second;
    expect(begun).toEqual([]); // it didn't wait for the first
    await vi.waitFor(() => expect(begun).toEqual(['quokka']));
    await fakeServer(ports.quokka);
    await first;
    expect([begun, running()]).toEqual([['quokka'], ['quokka']]);
    stopStartedServers(undefined, o);
  });

  it('leave no note that one makes room when that failed, or once it is done', async () => {
    const path = join(dataDir(), 'models-in-use', `${process.pid}.json`);
    const noted = () => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).models : []);
    const { config, o, ports, begun } = await mac();
    writeFileSync(startedFile(), JSON.stringify({ quokka: { pid: 10, bin: BIN } }));
    const command = () => {
      throw new Error('no ps');
    };
    await expect(lines(prepareModelServer(config, 'local/ornith', { ...o, command }))).rejects.toThrow('no ps');
    expect(JSON.stringify(noted())).not.toContain('makesRoom');

    rmSync(startedFile());
    forgetUses();
    const start = lines(prepareModelServer(config, 'quokka/tuned', o));
    await vi.waitFor(() => expect(begun).toEqual(['quokka']));
    await fakeServer(ports.quokka);
    await start;
    expect(noted().map(({ model }: { model: string }) => model)).toEqual(['quokka/tuned']);
    stopStartedServers(undefined, o);
  });
});

describe('background jobs while a provider server holds the GPU', () => {
  it('go to that server instead of loading the local fast model beside it', () => {
    const config = configWith(8091, [BIN], 8080);
    config.models.fast = 'local/ornith-35b-gguf';
    expect(fastModel(config)).toBe('local/ornith-35b-gguf');
    writeFileSync(startedFile(), JSON.stringify({ quokka: { pid: process.pid, bin: BIN } }));
    expect(fastModel(config)).toBe('quokka/quokka');
    // A hosted fast model doesn't touch the GPU, so it stays.
    expect(fastModel({ ...config, models: { ...config.models, fast: 'openrouter/x/y' } })).toBe('openrouter/x/y');
  });

  it('keep the local fast model when the server quail started has gone', () => {
    const config = configWith(8091, [BIN], 8080);
    config.models.fast = 'local/ornith-35b-gguf';
    writeFileSync(startedFile(), JSON.stringify({ quokka: { pid: 2 ** 22 + 12345, bin: BIN } }));
    expect(fastModel(config)).toBe('local/ornith-35b-gguf');
  });
});

describe("background jobs of a session on quail's own router", () => {
  const local = () => {
    const config = configWith(8091, [BIN], 8080);
    config.models.fast = 'local/qwen4';
    return config;
  };

  it("use the session's model: the router holds one, so loading the fast one would unload the conversation's", () => {
    expect(fastModel(local(), 'local/gemma')).toBe('local/gemma');
    expect(fastModel(local(), 'local/qwen4')).toBe('local/qwen4');
  });

  it('keep the fast model where it takes nothing from the session', () => {
    const config = local();
    expect(fastModel(config)).toBe('local/qwen4');
    expect(fastModel(config, 'openrouter/x/y')).toBe('local/qwen4');
    expect(fastModel(config, 'quokka/quokka')).toBe('local/qwen4');
    const hosted = { ...config, models: { ...config.models, fast: 'openrouter/x/y' } };
    expect(fastModel(hosted, 'local/gemma')).toBe('openrouter/x/y');
  });

  it('still go to a server quail started, which holds the GPU', () => {
    writeFileSync(startedFile(), JSON.stringify({ quokka: { pid: process.pid, bin: BIN } }));
    expect(fastModel(local(), 'local/gemma')).toBe('quokka/quokka');
  });
});
