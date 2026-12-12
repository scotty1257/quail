import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { localProvider } from '../src/llm/providers';
import { listLocalModels, loadLocalModel, scanModelsDir, warmLocalModel } from '../src/localmodels';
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

/** A fake router serving `models` (id → status), each from a file in `dir`. */
async function router(dir: string, models: Record<string, string>) {
  const f = new FakeOpenAI('llama');
  f.routerModels = Object.entries(models).map(([id, status]) => ({ id, status, path: join(dir, `${id}.gguf`) }));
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
      { id: 'a', status: 'loaded', path: join(dir, 'a.gguf'), size: 12 },
      { id: 'b', status: 'unloaded', path: join(dir, 'b.gguf'), size: 5 },
      { id: 'c', status: 'loading', path: join(dir, 'c.gguf') },
    ]);
  });

  it('scans the folder when no server answers', async () => {
    const dir = modelsFolder();
    const models = await listLocalModels(config(9, dir));
    expect(models.map((m) => [m.id, m.status])).toEqual([
      ['Big-00001-of-00002', 'unloaded'],
      ['ornith-35b-gguf', 'unloaded'],
      ['Top-Q4', 'unloaded'],
    ]);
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

  it('gives up when the load fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const { f, port } = await router(dir, { b: 'unloaded' });
    f.loadFails = true;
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

describe('a single-model llama-server on the port', () => {
  it('counts as no router: the folder is read, and there is nothing to load', async () => {
    const dir = modelsFolder();
    const f = new FakeOpenAI('llama');
    await f.start();
    fakes.push(f);
    const port = Number(new URL(f.base).port);
    // The fake without routerModels answers /v1/models with 404; a real one lists its file without a status.
    expect((await listLocalModels(config(port, dir))).map((m) => m.id)).toContain('ornith-35b-gguf');
    await loadLocalModel(config(port, dir).local, 'ornith-35b-gguf', { pollMs: 10 });
  });
});
