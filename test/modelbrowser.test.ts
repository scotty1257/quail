import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { hfCachePath } from '../src/hfcache';
import { localProvider } from '../src/llm/providers';
import { listLocalModels, loadLocalModel } from '../src/localmodels';
import { type BrowserDeps, browserDeps, ModelBrowser, pickerError } from '../src/ui/modelbrowser';
import { listEntries, type PickerKey, pickerScreen } from '../src/ui/modelpicker';
import { FakeOpenAI } from './fake-openai';

/** A 48 GB Mac, so fit verdicts don't depend on the machine running the tests. */
const RAM = 48 * 2 ** 30;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** The one downloadable file: small, but several chunks long so a stall leaves a part behind. */
const WEIGHTS = randomBytes(300_000);
const REPO = {
  id: 'acme/Tiny-GGUF',
  author: 'acme',
  downloads: 1234,
  likes: 5,
  lastModified: '2026-12-01T00:00:00Z',
  cardData: { license: 'mit' },
  gguf: { total: 15_000_000, architecture: 'llama', context_length: 256 },
  siblings: [
    { rfilename: 'Tiny-Q4_K_M.gguf', size: WEIGHTS.length, lfs: { size: WEIGHTS.length, sha256: sha(WEIGHTS) } },
    // A split quant with a shard missing: never offered.
    { rfilename: 'Tiny-Q8_0-00001-of-00002.gguf', size: 10, lfs: { size: 10, sha256: 'a'.repeat(64) } },
  ],
};

const hub = { requests: [] as string[], stall: false };
let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    hub.requests.push(url.pathname);
    if (url.pathname === '/api/models')
      return void res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify([{ ...REPO, siblings: undefined }]));
    if (url.pathname === '/api/models/acme/Tiny-GGUF')
      return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(REPO));
    if (url.pathname === '/acme/Tiny-GGUF/raw/main/README.md')
      return void res.writeHead(200, { 'Content-Type': 'text/plain' }).end('# Tiny\n\nA tiny story model.\n');
    if (url.pathname === '/acme/Tiny-GGUF/resolve/main/Tiny-Q4_K_M.gguf') {
      res.writeHead(200, { 'Content-Length': WEIGHTS.length });
      if (hub.stall) return void res.write(WEIGHTS.subarray(0, 100_000));
      return void res.end(WEIGHTS);
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"Repository not found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const fakes: FakeOpenAI[] = [];
let folder: string;
beforeEach(() => {
  vi.stubEnv('HF_TOKEN', '');
  folder = mkdtempSync(join(tmpdir(), 'quail-browser-'));
  hub.requests.length = 0;
  hub.stall = false;
  rmSync(hfCachePath(), { force: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  for (const f of fakes.splice(0)) f.close();
});

/** The defaults with [local] on `port` (nothing listening unless a fake router is started there) and `folder`. */
function config(port = 1): Config {
  const c = structuredClone(DEFAULTS);
  c.local = { ...c.local, port, models: folder, start: false };
  c.providers = { ...c.providers, local: localProvider(port) };
  return c;
}

async function router(models: Record<string, string>) {
  const f = new FakeOpenAI('llama');
  f.routerModels = Object.entries(models).map(([id, status]) => ({ id, status }));
  await f.start();
  fakes.push(f);
  return { f, port: Number(new URL(f.base).port) };
}

/** A browser over the folder's models, with the real deps against the fake Hub; `over` replaces some. */
async function open(c: Config, over: Partial<BrowserDeps> = {}) {
  const select = vi.fn();
  const notice = vi.fn();
  const closed = vi.fn();
  const local = await listLocalModels(c);
  const b = new ModelBrowser(listEntries(local, [], '', RAM), {
    ...browserDeps(c, { select, notice, baseUrl: base, ram: RAM }),
    afterPull: async () => ({ note: 'Restarted llama-server so it lists the new model.', listed: true }),
    ...over,
  });
  b.onClose = closed;
  const keys = (...ks: (PickerKey | string)[]) => {
    for (const k of ks) b.key(typeof k === 'string' ? { input: k } : k);
  };
  const screen = () => {
    const s = pickerScreen(b.state, { ram: RAM });
    return [s.title, ...s.lines.map((l) => `${l.text}${l.hint ? ` ${l.hint}` : ''}`), s.footer].join('\n');
  };
  const view = () => b.state.stack[b.state.stack.length - 1].name;
  return { b, select, notice, closed, keys, screen, view };
}

const ENTER = { input: '', enter: true };
const ESC = { input: '', escape: true };
const UP = { input: '', up: true };
const RIGHT = { input: '', right: true };

/** Find → "tiny" → the repo's details. */
async function toDetails(t: Awaited<ReturnType<typeof open>>) {
  t.keys(UP, ENTER, ...'tiny', ENTER);
  await vi.waitFor(() => expect(t.view()).toBe('results'));
  t.keys(ENTER);
  await vi.waitFor(() => expect(t.view()).toBe('details'));
}

describe('the /model picker against Hugging Face', () => {
  it('touches the network only once Find is used', async () => {
    const t = await open(config());
    t.keys('x', { input: '', backspace: true }, UP, ENTER, ...'tin');
    expect(hub.requests).toEqual([]);
    t.keys('y', ENTER);
    await vi.waitFor(() => expect(t.view()).toBe('results'));
    expect(hub.requests).toEqual(['/api/models']);
    expect(t.screen()).toContain('acme/Tiny-GGUF ↓ 1.2k · ♥ 5');
  });

  it('shows a repo’s details, hiding the incomplete quant, and caches them for next time', async () => {
    const t = await open(config());
    await toDetails(t);
    expect(t.screen()).toContain('A tiny story model.');
    expect(t.screen()).toContain('15M parameters · 256 context · license mit · architecture llama');
    expect(t.screen()).toContain('Q4_K_M      1 MB fits');
    expect(t.screen()).not.toContain('Q8_0');
    t.keys(ESC, ENTER);
    await vi.waitFor(() => expect(t.view()).toBe('details'));
    expect(hub.requests.filter((r) => r === '/api/models/acme/Tiny-GGUF')).toHaveLength(1);
  });

  it('downloads a quant with progress, records where it came from, and switches to it after loading', async () => {
    const { f, port } = await router({ 'tiny-q4_k_m': 'unloaded' });
    const t = await open(config(port));
    await toDetails(t);
    t.keys(ENTER);
    await vi.waitFor(() => expect(t.view()).toBe('pulled'));
    expect(t.screen()).toContain(`✓ It is local/tiny-q4_k_m`);
    expect(t.screen()).toContain('Restarted llama-server so it lists the new model.');
    expect(readdirSync(join(folder, 'tiny-q4_k_m')).sort()).toEqual(['.quail-source.json', 'Tiny-Q4_K_M.gguf']);
    t.keys(ENTER);
    expect(t.screen()).toContain('Loading tiny-q4_k_m…');
    await vi.waitFor(() => expect(t.select).toHaveBeenCalledWith('local/tiny-q4_k_m'));
    expect(f.loads).toEqual(['tiny-q4_k_m']);
    expect(t.closed).toHaveBeenCalled();
  });

  it('stops a download on esc, keeping the part, and resumes it next time', async () => {
    hub.stall = true;
    const t = await open(config());
    await toDetails(t);
    t.keys(ENTER);
    const part = join(folder, 'tiny-q4_k_m', 'Tiny-Q4_K_M.gguf.part');
    await vi.waitFor(() => expect(existsSync(part)).toBe(true));
    t.keys(ESC);
    await vi.waitFor(() => expect(t.view()).toBe('details'));
    expect(t.screen()).toContain('Stopped. What was downloaded is kept as .part files');
    expect(existsSync(part)).toBe(true);
    hub.stall = false;
    server.closeAllConnections();
    t.keys(ENTER);
    // Resuming re-hashes the part and fetches the rest: slower than the default 1 s wait on a loaded CI runner.
    await vi.waitFor(() => expect(t.view(), t.screen()).toBe('pulled'), { timeout: 10_000 });
    expect(existsSync(join(folder, 'tiny-q4_k_m', 'Tiny-Q4_K_M.gguf'))).toBe(true);
  });

  it('says what became of a download when the picker closes under it', async () => {
    hub.stall = true;
    const t = await open(config());
    await toDetails(t);
    t.keys(ENTER);
    await vi.waitFor(() => expect(existsSync(join(folder, 'tiny-q4_k_m', 'Tiny-Q4_K_M.gguf.part'))).toBe(true));
    t.b.dispose();
    expect(t.notice).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('Stopped downloading acme/Tiny-GGUF Q4_K_M') }),
    );
  });

  it('shows an installed model’s details with its Hugging Face page when quail pulled it', async () => {
    mkdirSync(join(folder, 'tiny-q4_k_m'));
    writeFileSync(join(folder, 'tiny-q4_k_m', 'Tiny-Q4_K_M.gguf'), WEIGHTS);
    writeFileSync(join(folder, 'tiny-q4_k_m', '.quail-source.json'), '{"repo":"acme/Tiny-GGUF","quant":"Q4_K_M"}');
    mkdirSync(join(folder, 'mine'));
    writeFileSync(join(folder, 'mine', 'Mine-Q6_K.gguf'), 'x');
    const t = await open(config());
    expect(t.screen()).toContain('local/mine Q6_K');
    t.keys(RIGHT);
    expect(t.screen()).toContain("Not downloaded by quail, so its Hugging Face page isn't known.");
    expect(hub.requests).toEqual([]);
    t.keys(ESC, { input: '', down: true }, RIGHT);
    await vi.waitFor(() => expect(t.screen()).toContain('A tiny story model.'));
    expect(t.screen()).toContain('From     acme/Tiny-GGUF Q4_K_M');
  });

  it('switches without waiting when no llama-server is running, since the first reply starts it', async () => {
    mkdirSync(join(folder, 'mine'));
    writeFileSync(join(folder, 'mine', 'Mine-Q6_K.gguf'), 'x');
    const t = await open(config());
    t.keys(ENTER);
    await vi.waitFor(() => expect(t.select).toHaveBeenCalledWith('local/mine'));
  });

  it('offers to switch anyway when the router can’t load the model', async () => {
    const { f, port } = await router({ a: 'loaded', b: 'unloaded' });
    f.loadOutcome = 'failed';
    const t = await open(config(port));
    t.keys({ input: '', down: true }, ENTER);
    await vi.waitFor(() => expect(t.view()).toBe('loadFailed'));
    expect(t.screen()).toContain("llama-server couldn't load b");
    t.keys(ENTER);
    expect(t.select).toHaveBeenCalledWith('local/b');
  });

  it('stops waiting for a load on esc, saying the old model may be gone, and stops polling', async () => {
    const { f, port } = await router({ a: 'loaded', b: 'unloaded' });
    f.loadDelayMs = 60_000;
    const t = await open(config(port));
    t.keys({ input: '', down: true }, ENTER);
    await vi.waitFor(() => expect(f.loads).toEqual(['b']));
    t.keys(ESC);
    expect(t.view()).toBe('list');
    expect(t.screen()).toContain('may already have unloaded the model you were using');
    await new Promise((r) => setTimeout(r, 700));
    expect(t.select).not.toHaveBeenCalled();
  });

  it('does not switch when the picker closes while a model loads', async () => {
    const { f, port } = await router({ a: 'loaded', b: 'unloaded' });
    f.loadDelayMs = 300;
    const t = await open(config(port));
    t.keys({ input: '', down: true }, ENTER);
    await vi.waitFor(() => expect(f.loads).toEqual(['b']));
    t.b.dispose();
    await new Promise((r) => setTimeout(r, 900));
    expect(t.select).not.toHaveBeenCalled();
  });

  it('gives up polling a load once its signal is aborted', async () => {
    const { f, port } = await router({ a: 'loaded', b: 'unloaded' });
    f.loadDelayMs = 60_000;
    const ac = new AbortController();
    const c = config(port);
    const loading = loadLocalModel(c.local, 'b', { signal: ac.signal, pollMs: 50 });
    await vi.waitFor(() => expect(f.loads).toEqual(['b']));
    ac.abort();
    await expect(loading).rejects.toThrow();
  });

  it('says the download finished when the picker closes while llama-server is checked', async () => {
    let release = () => {};
    const t = await open(config(), {
      afterPull: () => new Promise((r) => (release = () => r({ listed: true }))),
    });
    await toDetails(t);
    t.keys(ENTER);
    await vi.waitFor(() => expect(pickerScreen(t.b.state).footer).toBe('esc close (the download is done)'));
    t.b.dispose();
    release();
    expect(t.notice).toHaveBeenCalledWith({
      text: 'Downloaded local/tiny-q4_k_m: /model local/tiny-q4_k_m switches to it',
      tone: 'ok',
    });
  });

  it('switches without loading when llama-server does not list the new model yet, keeping its note', async () => {
    const { f, port } = await router({ other: 'loaded' });
    const note = 'llama-server reads the models folder only when it starts: restart it.';
    const t = await open(config(port), { afterPull: async () => ({ note, listed: false }) });
    await toDetails(t);
    t.keys(ENTER);
    await vi.waitFor(() => expect(t.view()).toBe('pulled'));
    expect(t.screen()).toContain(note);
    t.keys(ENTER);
    expect(t.select).toHaveBeenCalledWith('local/tiny-q4_k_m');
    expect(t.notice).toHaveBeenCalledWith({ text: note, tone: 'info' });
    expect(f.loads).toEqual([]);
  });
});

describe('pull errors in the picker', () => {
  it('say to choose the quant again rather than to run quail pull', () => {
    expect(pickerError('The download stalled: nothing arrived for 60 s. Run quail pull again to resume')).toBe(
      'The download stalled: nothing arrived for 60 s. Choose it again to resume',
    );
    expect(pickerError('x.gguf came out 3 bytes instead of 4: it was deleted, run quail pull again')).toBe(
      'x.gguf came out 3 bytes instead of 4: it was deleted, choose it again',
    );
    expect(pickerError('Hugging Face answered HTTP 500 for x: run quail pull again later')).toBe(
      'Hugging Face answered HTTP 500 for x: choose it again later',
    );
    expect(pickerError('add --force to download it anyway')).toBe('add --force to download it anyway');
  });
});
