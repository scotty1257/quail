import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS, type LocalServer, loadConfig, numCtx } from '../src/config';
import { localProvider } from '../src/llm/providers';
import {
  ensureLlamaServer,
  expandHome,
  findLlamaServer,
  llamaLogPath,
  llamaServerArgv,
  managedLocal,
  modelsPresetIni,
} from '../src/models/llamastart';
import { slotsDir } from '../src/paths';
import { gguf } from './gguf-builder';
import { closedFolder } from './helpers';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A port nothing listens on (taken from the OS, then released). */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

/** A stand-in llama-server on `port`: /health answers 503 (loading) `loading` times, then 200. */
async function healthServer(port: number, loading = 0) {
  let calls = 0;
  const s = createServer((req, res) => {
    if (req.url !== '/health') return res.writeHead(404).end();
    calls++;
    res.writeHead(calls <= loading ? 503 : 200).end(calls <= loading ? '{"error":{}}' : '{"status":"ok"}');
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(port, '127.0.0.1', r));
}

/** [local] with its models folder in a temp folder (created, with one GGUF, unless `missing`). */
function local(port: number, missing = false): LocalServer {
  const models = join(mkdtempSync(join(tmpdir(), 'quail-gguf-')), 'models');
  if (!missing) {
    mkdirSync(models);
    writeFileSync(join(models, 'model.gguf'), 'gguf');
  }
  return { ...DEFAULTS.local, models, port };
}

/** A spawn that records its call and, instead of running anything, brings up a fake server on the port. */
function fakeSpawn(port: number, loading = 2) {
  const calls: { bin: string; args: string[]; opts: SpawnOptions }[] = [];
  const spawn = (bin: string, args: string[], opts: SpawnOptions) => {
    calls.push({ bin, args, opts });
    void healthServer(port, loading);
    return Object.assign(new EventEmitter(), { unref() {} }) as unknown as ChildProcess;
  };
  return { calls, spawn };
}

describe('the [local] llama-server command line', () => {
  it('runs the router on the [local] folder, one model at a time, on this machine only, with [local] args', () => {
    expect(expandHome('~/models/m.gguf')).toBe(join(homedir(), 'models/m.gguf'));
    expect(expandHome('/abs/m.gguf')).toBe('/abs/m.gguf');
    expect(llamaServerArgv({ ...DEFAULTS.local, models: '~/models', port: 8090 })).toEqual([
      '--models-dir',
      join(homedir(), 'models'),
      '--models-max',
      '1',
      '--host',
      '127.0.0.1',
      '--port',
      '8090',
      '--slot-save-path',
      slotsDir(),
      ...['-np', '1', '--jinja', '-ngl', '99'],
    ]);
  });

  it('leaves flash attention and the window out of the default args, so the preset can set them per model', () => {
    expect(DEFAULTS.local.args).not.toContain('-fa');
    expect(DEFAULTS.local.args).not.toContain('--flash-attn');
    expect(DEFAULTS.local.args).not.toContain('-c');
    expect(DEFAULTS.local.args).not.toContain('--ctx-size');
  });

  it('passes a models preset before [local] args when given one', () => {
    const argv = llamaServerArgv({ ...DEFAULTS.local, models: '/m', port: 8090 }, '/data/llama-models.ini');
    expect(argv.slice(8, 10)).toEqual(['--models-preset', '/data/llama-models.ini']);
    expect(argv.slice(12)).toEqual(DEFAULTS.local.args);
  });

  it('writes an MTP section per model id, leaving out ids that could break the INI', () => {
    expect(
      modelsPresetIni({
        flashAttn: false,
        mtpIds: ['qwen3.8-27b-q6_k', 'ornith-35b-gguf'],
        noFlashAttnIds: [],
        qwen4Ids: [],
      }),
    ).toBe('[qwen3.8-27b-q6_k]\nspec-type = draft-mtp\n\n[ornith-35b-gguf]\nspec-type = draft-mtp\n');
    const unsafe = ['a]b', 'c=d', 'e;f', 'g#h', 'i\nj', 'k\rl', '[m', ' n', ''];
    expect(
      modelsPresetIni({ flashAttn: false, mtpIds: unsafe, noFlashAttnIds: unsafe, qwen4Ids: unsafe }),
    ).toBeUndefined();
    expect(modelsPresetIni({ flashAttn: false, mtpIds: [], noFlashAttnIds: [], qwen4Ids: [] })).toBeUndefined();
  });

  it('turns flash attention on for every model and off for the ones Metal cannot run it for', () => {
    expect(
      modelsPresetIni({
        flashAttn: true,
        mtpIds: ['ornith-35b-gguf', 'both'],
        noFlashAttnIds: ['inkling-2-mini-ud-q4_k_xl', 'both', 'x=y'],
        qwen4Ids: [],
      }),
    ).toBe(
      [
        '[*]\nflash-attn = on\n',
        '[ornith-35b-gguf]\nspec-type = draft-mtp\n',
        '[both]\nspec-type = draft-mtp\nflash-attn = off\n',
        '[inkling-2-mini-ud-q4_k_xl]\nflash-attn = off\n',
      ].join('\n'),
    );
    expect(modelsPresetIni({ flashAttn: true, mtpIds: [], noFlashAttnIds: [], qwen4Ids: [] })).toBe(
      '[*]\nflash-attn = on\n',
    );
  });

  it('gives every model the window and a model without flash attention a window that fits the GPU', () => {
    const ini = (ctxSize: number, flashAttn = true) =>
      modelsPresetIni({ flashAttn, ctxSize, mtpIds: [], noFlashAttnIds: ['inkling'], qwen4Ids: [] });
    expect(ini(131072)).toBe(
      '[*]\nflash-attn = on\nctx-size = 131072\n\n[inkling]\nflash-attn = off\nctx-size = 65536\n',
    );
    // A smaller window for everyone stays the smaller one.
    expect(ini(32768)).toBe(
      '[*]\nflash-attn = on\nctx-size = 32768\n\n[inkling]\nflash-attn = off\nctx-size = 32768\n',
    );
    // Flash attention chosen in [local] args: no model is turned off, so none needs the smaller window.
    expect(ini(131072, false)).toBe('[*]\nctx-size = 131072\n');
  });

  it('finds the binary on PATH', () => {
    const dir = closedFolder();
    writeFileSync(join(dir, 'llama-server'), '', { mode: 0o755 });
    const old = process.env.PATH;
    try {
      process.env.PATH = dir;
      expect(findLlamaServer([])).toBe(join(dir, 'llama-server'));
      process.env.PATH = tmpdir();
      expect(findLlamaServer([])).toBeUndefined();
    } finally {
      process.env.PATH = old;
    }
  });

  it('skips relative PATH entries, so a project cannot plant the binary', () => {
    const project = mkdtempSync(join(tmpdir(), 'quail-proj-'));
    mkdirSync(join(project, 'node_modules', '.bin'), { recursive: true });
    for (const p of [join(project, 'llama-server'), join(project, 'node_modules', '.bin', 'llama-server')]) {
      writeFileSync(p, '#!/bin/sh\n');
      chmodSync(p, 0o755);
    }
    const old = { path: process.env.PATH, cwd: process.cwd() };
    try {
      process.chdir(project);
      process.env.PATH = ['.', 'node_modules/.bin'].join(':');
      expect(findLlamaServer([])).toBeUndefined();
    } finally {
      process.chdir(old.cwd);
      process.env.PATH = old.path;
    }
  });
});

describe('which models quail starts llama-server for', () => {
  const config = () => structuredClone(DEFAULTS);

  it('local/… models on the built-in provider at [local] port', () => {
    expect(managedLocal(config(), 'local/ornith-35b-gguf')).toEqual(DEFAULTS.local);
    expect(managedLocal(config(), 'qwen3.5:4b')).toBeUndefined();
    expect(managedLocal(config(), 'openrouter/x/y')).toBeUndefined();
    const moved = config();
    moved.local.port = 8090;
    moved.providers.local = localProvider(8090);
    expect(managedLocal(moved, 'local/m')?.port).toBe(8090);
  });

  it("not the user's own [providers.local]", () => {
    const own = config();
    own.providers.local = { baseUrl: 'http://127.0.0.1:8081/v1' };
    expect(managedLocal(own, 'local/m')).toBeUndefined();
  });
});

describe('starting llama-server', () => {
  it('spawns it detached with the [local] argv, logs to the data folder, and waits for /health', async () => {
    const port = await freePort();
    const { calls, spawn } = fakeSpawn(port, 2);
    const lines: string[] = [];
    const l = local(port);
    await ensureLlamaServer(l, {
      findBin: () => '/opt/bin/llama-server',
      spawn,
      pollMs: 20,
      log: (s) => lines.push(s),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].bin).toBe('/opt/bin/llama-server');
    expect(calls[0].args).toEqual(llamaServerArgv(l, join(process.env.QUAIL_DATA_DIR!, 'llama-models.ini')));
    expect(calls[0].opts.detached).toBe(true);
    expect(calls[0].opts.cwd).toBe(homedir());
    // Output goes to the log (a file descriptor), not to quail's terminal.
    expect(calls[0].opts.stdio).toEqual(['ignore', expect.any(Number), expect.any(Number)]);
    expect(llamaLogPath().startsWith(process.env.QUAIL_DATA_DIR!)).toBe(true);
    expect(readFileSync(llamaLogPath(), 'utf8')).toContain('quail started llama-server');
    expect(lines[0]).toMatch(/^Starting llama-server for the models in .*models on port \d+/);
    expect(lines.at(-1)).toMatch(/llama-server is ready/);
  });

  it('leaves a running server alone, and waits for one that is still loading', async () => {
    const port = await freePort();
    await healthServer(port, 2);
    const { calls, spawn } = fakeSpawn(port);
    await ensureLlamaServer(local(port), { findBin: () => '/opt/bin/llama-server', spawn, pollMs: 20 });
    await ensureLlamaServer(local(port), { findBin: () => '/opt/bin/llama-server', spawn, pollMs: 20 });
    expect(calls).toHaveLength(0);
  });

  it('says to install llama.cpp when llama-server is not on PATH', async () => {
    const port = await freePort();
    await expect(ensureLlamaServer(local(port), { findBin: () => undefined })).rejects.toThrow(
      /brew install llama\.cpp/,
    );
  });

  it('names [local] models when the models folder is missing', async () => {
    const port = await freePort();
    const { calls, spawn } = fakeSpawn(port);
    await expect(
      ensureLlamaServer(local(port, true), { findBin: () => '/opt/bin/llama-server', spawn }),
    ).rejects.toThrow(/models doesn't exist.*\[local\] models/);
    expect(calls).toHaveLength(0);
  });

  it('shows the end of the log when the server stops while starting', async () => {
    const port = await freePort();
    const dir = mkdtempSync(join(tmpdir(), 'quail-fake-llama-'));
    const script = join(dir, 'llama-server');
    writeFileSync(script, '#!/bin/sh\necho "loading model"\necho "main: error: failed to load model" >&2\nexit 1\n');
    chmodSync(script, 0o755);
    const err = await ensureLlamaServer(local(port), { findBin: () => script, pollMs: 50, timeoutMs: 10_000 }).catch(
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain('stopped while starting (exit code 1)');
    expect(message).toContain(llamaLogPath());
    expect(message).toContain('failed to load model');
    expect(message).not.toContain('quail started llama-server');
  });

  describe('after Stop ended the wait for one that is starting', () => {
    /** A stopped start of a server that never answers, and two more messages, which have found it not answering. */
    async function nextStart() {
      const port = await freePort();
      const started: EventEmitter[] = [];
      const spawn = () => {
        const child = Object.assign(new EventEmitter(), { unref() {} });
        started.push(child);
        return child as unknown as ChildProcess;
      };
      const o = { findBin: () => '/opt/bin/llama-server', spawn, pollMs: 20 };
      const stop = new AbortController();
      const first = ensureLlamaServer(local(port), { ...o, signal: stop.signal });
      await vi.waitFor(() => expect(started).toHaveLength(1));
      stop.abort();
      await first;

      const next = Promise.all([ensureLlamaServer(local(port), o), ensureLlamaServer(local(port), o)]);
      const asked = vi.spyOn(globalThis, 'fetch');
      await vi.waitFor(() => expect(asked.mock.calls.length).toBeGreaterThanOrEqual(4));
      asked.mockRestore();
      return { port, started, next };
    }

    it('the next message waits for the same server', async () => {
      const { port, started, next } = await nextStart();
      await healthServer(port);
      await next;
      expect(started).toHaveLength(1);
    });

    it('the next messages start one of their own between them when that one was on its way out', async () => {
      const { port, started, next } = await nextStart();
      started[0].emit('exit', null, 'SIGTERM');
      await vi.waitFor(() => expect(started.length).toBeGreaterThanOrEqual(2));
      await healthServer(port);
      await next;
      expect(started).toHaveLength(2);
    });
  });

  it('gives up after the timeout, pointing at the log', async () => {
    const port = await freePort();
    const spawn = () => Object.assign(new EventEmitter(), { unref() {} }) as unknown as ChildProcess;
    mkdirSync(process.env.QUAIL_DATA_DIR!, { recursive: true });
    await expect(
      ensureLlamaServer(local(port), { findBin: () => '/opt/bin/llama-server', spawn, pollMs: 20, timeoutMs: 200 }),
    ).rejects.toThrow(/didn't become ready within 0 s.*still be loading.*llama-server\.log/);
  });

  describe('with MTP and no-flash-attention models in the folder', () => {
    /** [local] whose folder has an MTP model in a folder, a top-level MTP model, an inkling2_loop one and a plain one. */
    function mtpLocal(port: number, args = DEFAULTS.local.args): LocalServer {
      const l = { ...local(port), args };
      const mtp = gguf([['qwen35.nextn_predict_layers', { u32: 1 }]]);
      mkdirSync(join(l.models, 'qwen-mtp'));
      writeFileSync(join(l.models, 'qwen-mtp', 'Qwen-Q6_K.gguf'), mtp);
      writeFileSync(join(l.models, 'Ornith-Q4.gguf'), mtp);
      writeFileSync(join(l.models, 'inkling.gguf'), gguf([['general.architecture', { str: 'inkling2_loop' }]]));
      writeFileSync(join(l.models, 'flint.gguf'), gguf([['general.architecture', { str: 'llama' }]]));
      return l;
    }
    const start = async (l: LocalServer) => {
      const { calls, spawn } = fakeSpawn(l.port, 0);
      await ensureLlamaServer(l, { findBin: () => '/opt/bin/llama-server', spawn, pollMs: 20 });
      return calls[0].args;
    };
    const presetOf = (args: string[]) => readFileSync(args[args.indexOf('--models-preset') + 1], 'utf8');

    it('turns on draft-mtp and flash attention per model, through a private preset in the data folder', async () => {
      const args = await start(mtpLocal(await freePort()));
      const path = args[args.indexOf('--models-preset') + 1];
      expect(path.startsWith(process.env.QUAIL_DATA_DIR!)).toBe(true);
      expect(presetOf(args)).toBe(
        [
          '[*]\nflash-attn = on\nctx-size = 131072\n',
          '[Ornith-Q4]\nspec-type = draft-mtp\n',
          '[qwen-mtp]\nspec-type = draft-mtp\n',
          '[inkling]\nflash-attn = off\nctx-size = 65536\n',
        ].join('\n'),
      );
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(args).not.toContain('--spec-type');
    });

    it('leaves the MTP sections out when [local] args choose --spec-type themselves', async () => {
      const args = await start(mtpLocal(await freePort(), [...DEFAULTS.local.args, '--spec-type', 'ngram-simple']));
      expect(presetOf(args)).toBe(
        '[*]\nflash-attn = on\nctx-size = 131072\n\n[inkling]\nflash-attn = off\nctx-size = 65536\n',
      );
    });

    it('leaves the window keys out when [local] args choose it themselves', async () => {
      for (const c of [['-c', '32768'], ['--ctx-size', '32768'], ['-c=32768'], ['--ctx-size=32768']]) {
        const args = await start(mtpLocal(await freePort(), [...DEFAULTS.local.args, ...c]));
        expect(presetOf(args)).not.toContain('ctx-size');
      }
    });

    it('leaves the flash attention keys out when [local] args choose it themselves', async () => {
      for (const fa of [['-fa', 'off'], ['--flash-attn', 'on'], ['-fa=on'], ['--flash-attn=auto']]) {
        const args = await start(mtpLocal(await freePort(), [...DEFAULTS.local.args, ...fa]));
        expect(presetOf(args)).toBe(
          '[*]\nctx-size = 131072\n\n[Ornith-Q4]\nspec-type = draft-mtp\n\n[qwen-mtp]\nspec-type = draft-mtp\n',
        );
      }
    });

    it('passes no preset when the args choose both and so leave quail nothing to write', async () => {
      const args = await start(
        mtpLocal(await freePort(), [...DEFAULTS.local.args, '-fa', 'on', '--spec-type', 'none', '-c', '65536']),
      );
      expect(args).not.toContain('--models-preset');
    });

    it('still turns flash attention on when no model has MTP layers', async () => {
      const args = await start(local(await freePort()));
      expect(presetOf(args)).toBe('[*]\nflash-attn = on\nctx-size = 131072\n');
    });

    it("budgets a model without flash attention to the server's smaller window", () => {
      const l = mtpLocal(8080);
      const config = { ...loadConfig(), local: l };
      expect(numCtx(config, 'local/inkling')).toBe(65536);
      expect(numCtx(config, 'local/flint')).toBe(131072);
      expect(numCtx(config, 'local/qwen-mtp')).toBe(131072);
      expect(numCtx({ ...config, context: { ...config.context, 'local/inkling': 40000 } }, 'local/inkling')).toBe(
        40000,
      );
      expect(numCtx({ ...config, local: { ...l, args: [...l.args, '-c', '131072'] } }, 'local/inkling')).toBe(131072);
      expect(numCtx({ ...config, local: { ...l, args: [...l.args, '-fa', 'on'] } }, 'local/inkling')).toBe(131072);
    });
  });
});
