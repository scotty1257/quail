import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { restartableServer } from '../src/agent/restart';
import { type Config, DEFAULTS } from '../src/config';
import { INTERRUPTED_NOTE } from '../src/interaction/strip';
import { localProvider, setProviders } from '../src/llm/providers';
import {
  ensureProviderServer,
  fastModel,
  ProviderStartError,
  prepareModelServer,
  providerLogPath,
  startableProvider,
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

/** A stand-in on `port`: /health answers 200, and a router's /v1/models and /models/unload when `router` is given. */
async function fakeServer(port: number, router?: { loaded: string[]; unloaded: string[] }) {
  const s = createServer((req, res) => {
    if (req.url === '/health') return res.writeHead(200).end('{"status":"ok"}');
    if (router && req.url === '/v1/models') {
      const data = ['ornith', ...router.loaded].map((id) => ({
        id,
        status: { value: router.loaded.includes(id) ? 'loaded' : 'unloaded' },
      }));
      return res.writeHead(200).end(JSON.stringify({ data }));
    }
    if (router && req.url === '/models/unload') {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        router.unloaded.push((JSON.parse(body) as { model: string }).model);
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
    expect(JSON.parse(readFileSync(startedFile(), 'utf8'))).toEqual({ quokka: { pid: 4242, bin: BIN } });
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
    });
    expect(router.unloaded).toEqual(['inkling']);
    expect(killed).toEqual([777]);
    expect(Object.keys(JSON.parse(readFileSync(startedFile(), 'utf8')))).toEqual(['quokka']);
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
    const next = ensureProviderServer(config, wombat, { spawn, pollMs: 20, command: () => BIN, kill });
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
      prepareModelServer(configWith(8091, [BIN], 8080), 'local/ornith', {
        command: () => '/b/llama-server',
        kill: (pid) => killed.push(pid),
      }),
    );
    expect(killed).toEqual([10]);
    expect(lines).toEqual(['Stopped the server for quokka to make room for local/ornith']);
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
