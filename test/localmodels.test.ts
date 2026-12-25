import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { modelCapabilities } from '../src/llm/client';
import { isRouterList } from '../src/llm/llamalog';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { ensureLlamaServer, llamaLogPath, llamaServerArgv, modelsFolderPath } from '../src/models/llamastart';
import { hasLocalProjector, listLocalModels, loadLocalModel, scanModelsDir, warmLocalModel } from '../src/models/local';
import { FakeOpenAI } from './fake-openai';

const fakes: FakeOpenAI[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.close();
});

/**
 * A models folder laid out as llama-server's router reads one: a GGUF at the top, a model in its own folder, a split
 * model, a vision projector, an MLX folder (no GGUF) and a hidden cache folder.
 */
function modelsFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
  const file = (path: string, bytes: number) => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), 'x'.repeat(bytes));
  };
  file('Top-Q4.gguf', 10);
  file('mmproj-Top.gguf', 3);
  file('ornith-35b-gguf/Ornith-1.5-35B-Q4_K_M.gguf', 30);
  file('ornith-35b-gguf/mmproj-F16.gguf', 5);
  file('Big-00001-of-00002.gguf', 7);
  file('Big-00002-of-00002.gguf', 8);
  // A different model whose name starts like the split one: not one of its parts.
  file('Bigger-00002-of-00002.gguf', 100);
  // A projector named after its model, not starting with mmproj.
  file('Top-mmproj-F16.gguf', 2);
  file('ornith-9b-mlx/model-00001-of-00002.safetensors', 4);
  file('ornith-9b-mlx/config.json', 1);
  file('.cache/stray.gguf', 1);
  return dir;
}

/** The defaults with [local] on `port` and its folder at `dir`. */
function config(port: number, dir: string): Config {
  const c = structuredClone(DEFAULTS);
  c.local = { ...c.local, port, models: dir };
  c.providers = { ...c.providers, local: localProvider(port) };
  return c;
}

/** A fake router serving `models` (id → status), each from a file in `dir`; the `vision` ids have a projector. */
async function router(dir: string, models: Record<string, string>, vision: string[] = []) {
  const f = new FakeOpenAI('llama');
  f.routerModels = Object.entries(models).map(([id, status]) => ({
    id,
    status,
    path: join(dir, `${id}.gguf`),
    vision: vision.includes(id),
  }));
  await f.start();
  fakes.push(f);
  return { f, port: Number(new URL(f.base).port) };
}

describe('the GGUF models in the [local] folder', () => {
  it('are named as the router names them: a top-level file by its name, a folder by the folder', () => {
    const dir = modelsFolder();
    expect(scanModelsDir(dir)).toEqual([
      { id: 'Big-00001-of-00002', status: 'unloaded', path: join(dir, 'Big-00001-of-00002.gguf'), size: 15 },
      {
        id: 'ornith-35b-gguf',
        status: 'unloaded',
        path: join(dir, 'ornith-35b-gguf/Ornith-1.5-35B-Q4_K_M.gguf'),
        size: 30,
        projector: join(dir, 'ornith-35b-gguf/mmproj-F16.gguf'),
        vision: true,
      },
      { id: 'Top-Q4', status: 'unloaded', path: join(dir, 'Top-Q4.gguf'), size: 10 },
    ]);
  });

  it('are none when the folder is missing', () => {
    expect(scanModelsDir(join(tmpdir(), 'quail-no-such-folder'))).toEqual([]);
  });
});

describe('listLocalModels', () => {
  it("reads the running router's list, with each model's load status, file and size", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    writeFileSync(join(dir, 'a.gguf'), 'x'.repeat(12));
    writeFileSync(join(dir, 'b.gguf'), 'x'.repeat(5));
    const { port } = await router(dir, { a: 'loaded', b: 'unloaded', c: 'loading' });
    expect(await listLocalModels(config(port, dir))).toEqual([
      { id: 'a', status: 'loaded', path: join(dir, 'a.gguf'), size: 12, vision: false },
      { id: 'b', status: 'unloaded', path: join(dir, 'b.gguf'), size: 5, vision: false },
      { id: 'c', status: 'loading', path: join(dir, 'c.gguf'), vision: false },
    ]);
  });

  it('says which models the router gave a vision projector, without loading any', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { a: 'unloaded', b: 'unloaded' }, ['a']);
    const models = await listLocalModels(config(port, dir));
    expect(models.map((m) => [m.id, m.vision])).toEqual([
      ['a', true],
      ['b', false],
    ]);
    expect(f.loads).toEqual([]);
    expect(f.propsAsked).toEqual([]);
  });

  it('notes a projector on disk that the running router started without', async () => {
    const dir = modelsFolder();
    const { port } = await router(dir, { 'ornith-35b-gguf': 'loaded' });
    const [m] = await listLocalModels(config(port, dir));
    expect(m).toMatchObject({
      id: 'ornith-35b-gguf',
      vision: false,
      projector: join(dir, 'ornith-35b-gguf/mmproj-F16.gguf'),
    });
  });

  it('scans the folder when no server answers', async () => {
    const dir = modelsFolder();
    const models = await listLocalModels(config(9, dir));
    expect(models.map((m) => [m.id, m.status, !!m.vision])).toEqual([
      ['Big-00001-of-00002', 'unloaded', false],
      // The router attaches the mmproj in a model's folder when it starts.
      ['ornith-35b-gguf', 'unloaded', true],
      ['Top-Q4', 'unloaded', false],
    ]);
  });
});

describe('hasLocalProjector', () => {
  it("says whether a local model's folder holds a vision projector", () => {
    const dir = modelsFolder();
    const c = config(8080, dir);
    expect(hasLocalProjector(c, 'local/ornith-35b-gguf')).toBe(true);
    expect(hasLocalProjector(c, 'local/Top-Q4')).toBe(false);
    expect(hasLocalProjector(c, 'small')).toBe(false);
  });
});

describe('isRouterList', () => {
  it('tells a router (every entry has a status) from a -m server and from an empty list', () => {
    expect(isRouterList([{ status: { value: 'loaded' } }, { status: { value: 'unloaded' } }])).toBe(true);
    expect(isRouterList([{}])).toBe(false);
    expect(isRouterList([])).toBe(false);
  });
});

describe('the router arguments', () => {
  it('pass no projector: the router finds the mmproj in each model folder itself', () => {
    const argv = llamaServerArgv(config(8080, '/m').local);
    expect(argv).not.toContain('--mmproj');
    expect(argv).not.toContain('--models-preset');
  });
});

describe('modelCapabilities for a model on llama-server', () => {
  afterEach(() => setProviders(DEFAULT_PROVIDERS));

  it("reports vision when the router lists the model's input as including images, and never loads it", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { seeing: 'unloaded', blind: 'unloaded' }, ['seeing']);
    setProviders({ ...DEFAULT_PROVIDERS, local: localProvider(port) });
    expect(await modelCapabilities('', 'local/seeing')).toContain('vision');
    expect(await modelCapabilities('', 'local/blind')).not.toContain('vision');
    expect(await modelCapabilities('', 'local/blind')).toContain('tools');
    expect(f.loads).toEqual([]);
    expect(f.propsAsked).toEqual([]);
  });

  it("asks a single-model server's /props whether it has a projector", async () => {
    const f = new FakeOpenAI('llama');
    await f.start();
    fakes.push(f);
    setProviders({ ...DEFAULT_PROVIDERS, mine: { kind: 'llama-server', baseUrl: `${f.base}/v1` } });
    f.vision = false;
    expect(await modelCapabilities('', 'mine/x')).not.toContain('vision');
    f.vision = true;
    expect(await modelCapabilities('', 'mine/x')).toContain('vision');
  });

  it("assumes vision when the server can't say, so the server's own answer reaches the user", async () => {
    setProviders({ ...DEFAULT_PROVIDERS, local: localProvider(9) });
    expect(await modelCapabilities('', 'local/anything')).toContain('vision');
  });

  it('waits for a server that hangs once, not once for each address it asks', async () => {
    let asked = () => {};
    const arrived = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const hangs = createServer(() => asked());
    await new Promise<void>((resolve) => hangs.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hangs.address() as AddressInfo).port}/v1`;
    setProviders({ ...DEFAULT_PROVIDERS, mine: { kind: 'llama-server', baseUrl } });
    const limits: { ms: number; runOut: () => void }[] = [];
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const limit = new AbortController();
      limits.push({ ms, runOut: () => limit.abort(new DOMException('timed out', 'TimeoutError')) });
      return limit.signal;
    });
    try {
      const capabilities = modelCapabilities('', 'mine/x');
      await arrived;
      limits[0]?.runOut();
      expect(await capabilities).toContain('vision');
      expect(limits.map((l) => l.ms)).toEqual([5000]);
    } finally {
      timeout.mockRestore();
      hangs.closeAllConnections();
      hangs.close();
    }
  });
});

describe('loadLocalModel', () => {
  it('asks the router to load an unloaded model and waits until it is loaded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { a: 'loaded', b: 'unloaded' });
    f.loadDelayMs = 60;
    await loadLocalModel(config(port, dir).local, 'b', { pollMs: 10 });
    expect(f.loads).toEqual(['b']);
    expect(f.routerModels?.map((m) => m.status)).toEqual(['unloaded', 'loaded']);
  });

  it('does nothing for a model that is already loaded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { a: 'loaded' });
    await loadLocalModel(config(port, dir).local, 'a', { pollMs: 10 });
    expect(f.loads).toEqual([]);
  });

  it('names the folder and the models in it when the model is not there', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { port } = await router(dir, { a: 'loaded', b: 'unloaded' });
    await expect(loadLocalModel(config(port, dir).local, 'nope', { pollMs: 10 })).rejects.toThrow(
      /nope isn't in .*quail-models-.*: a, b/,
    );
  });

  it('says so when the model is unloaded while it loads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { b: 'unloaded' });
    f.loadOutcome = 'unloaded';
    f.loadPolls = 1; // one poll sees it loading, the next sees it unloaded
    await expect(loadLocalModel(config(port, dir).local, 'b', { pollMs: 10 })).rejects.toThrow(
      /b was unloaded while loading \(another quail may have switched models\)/,
    );
  });

  it('says so when the model is unloaded before any poll saw it loading (#190)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { b: 'unloaded' });
    f.loadOutcome = 'unloaded';
    f.loadPolls = 0; // the router took the load and dropped it again before the first poll
    await expect(loadLocalModel(config(port, dir).local, 'b', { pollMs: 10 })).rejects.toThrow(
      /b was unloaded while loading \(another quail may have switched models\)/,
    );
  });

  it('asks again when the router refused the load because another model was still loading', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { b: 'unloaded' });
    f.refuseLoads = 2;
    await loadLocalModel(config(port, dir).local, 'b', { pollMs: 10 });
    expect(f.loads).toEqual(['b']);
    expect(f.routerModels?.find((m) => m.id === 'b')?.status).toBe('loaded');
  });

  it('says another model was loading when the router refused the load until the timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { b: 'unloaded' });
    f.refuseLoads = Number.POSITIVE_INFINITY;
    await expect(loadLocalModel(config(port, dir).local, 'b', { pollMs: 10, timeoutMs: 100 })).rejects.toThrow(
      /b didn't finish loading within 0 s: llama-server kept answering that another model was still loading/,
    );
  });

  it('fails at once, with the reason, when the router refuses the load for any other reason', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { b: 'unloaded' });
    f.refuseLoads = 1;
    f.refusal = 'server is shutting down';
    const started = Date.now();
    await expect(loadLocalModel(config(port, dir).local, 'b', { pollMs: 10, timeoutMs: 5000 })).rejects.toThrow(
      /llama-server refused to load b: server is shutting down/,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("names the cause from llama-server.log when the model's server exits while loading", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { b: 'unloaded' });
    f.loadOutcome = 'failed';
    mkdirSync(dirname(llamaLogPath()), { recursive: true });
    writeFileSync(
      llamaLogPath(),
      [
        '0.06.047.804 I srv          load: spawning server instance with name=b on port 54734',
        "[54734] 0.00.052.338 E gguf_init_from_reader: invalid magic characters: 'nbj?', expected 'GGUF'",
        '[54734] 0.00.052.523 E srv    load_model: failed to load model',
        '0.06.164.787 I srv           run: instance name=b exited with status 1',
        '',
      ].join('\n'),
    );
    await expect(loadLocalModel(config(port, dir).local, 'b', { pollMs: 10 })).rejects.toThrow(
      /couldn't load b: invalid magic characters: 'nbj\?', expected 'GGUF'\. The GGUF looks damaged or incomplete: download it again from \/model\. Its output is in .*llama-server\.log/,
    );
  });

  it('says where to look when the load takes too long', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { b: 'unloaded' });
    f.loadDelayMs = 10_000;
    await expect(loadLocalModel(config(port, dir).local, 'b', { pollMs: 10, timeoutMs: 100 })).rejects.toThrow(
      /b didn't finish loading within 0 s\. Check .*llama-server\.log/,
    );
  });

  it('gives up when the load fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { b: 'unloaded' });
    f.loadOutcome = 'failed';
    await expect(loadLocalModel(config(port, dir).local, 'b', { pollMs: 10 })).rejects.toThrow(
      /couldn't load b.*llama-server\.log/,
    );
  });
});

describe('the startup warmup', () => {
  it('loads a local/… model on the router, and leaves other models to their own warmup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { a: 'loaded', b: 'unloaded' });
    const c = config(port, dir);
    expect(warmLocalModel(c, 'qwen3.5:4b')).toBeUndefined();
    expect(warmLocalModel(c, 'openrouter/x/y')).toBeUndefined();
    await warmLocalModel(c, 'local/b');
    expect(f.loads).toEqual(['b']);
  });

  it('does not reject when the model is not there (the first request says so)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { port } = await router(dir, { a: 'loaded' });
    await expect(warmLocalModel(config(port, dir), 'local/nope')).resolves.toBeUndefined();
  });
});

describe('a single-model llama-server on the port (started with -m)', () => {
  /** A server answering like `llama-server -m <file>`: one model, no load status. */
  async function single() {
    const f = new FakeOpenAI('llama');
    f.singleModel = '/models/Ornith-1.5-35B-Q4_K_M.gguf';
    await f.start();
    fakes.push(f);
    return Number(new URL(f.base).port);
  }
  const message =
    /llama-server on port \d+ serves one model \(\/models\/Ornith-1\.5-35B-Q4_K_M\.gguf\), not the folder in \[local\] models: stop it \(pkill llama-server\) so quail starts one that serves every model/;

  it('is reported by listLocalModels, not hidden by reading the folder', async () => {
    const port = await single();
    await expect(listLocalModels(config(port, modelsFolder()))).rejects.toThrow(message);
  });

  it('is reported by loadLocalModel', async () => {
    const port = await single();
    await expect(loadLocalModel(config(port, modelsFolder()).local, 'ornith-35b-gguf')).rejects.toThrow(message);
  });

  it("stops ensureLlamaServer, which would otherwise take it for quail's server", async () => {
    const port = await single();
    // findBin: no binary, so nothing real could be started if the check let it through.
    await expect(ensureLlamaServer(config(port, modelsFolder()).local, { findBin: () => undefined })).rejects.toThrow(
      message,
    );
  });
});

describe('a relative [local] models', () => {
  it('is read from the home folder, as the server started from there reads it', async () => {
    const dir = mkdtempSync(join(homedir(), 'quail-rel-models-'));
    writeFileSync(join(dir, 'A.gguf'), 'x');
    const rel = basename(dir);
    expect(modelsFolderPath({ ...DEFAULTS.local, models: rel })).toBe(dir);
    expect(llamaServerArgv({ ...DEFAULTS.local, models: rel }).slice(0, 2)).toEqual(['--models-dir', dir]);
    expect((await listLocalModels(config(9, rel))).map((m) => m.id)).toEqual(['A']);
  });
});
