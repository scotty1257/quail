import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HfQuant } from '../src/models/hf';
import { scanModelsDir } from '../src/models/local';
import {
  localModelId,
  type PullProgress,
  pickQuant,
  pullLine,
  pullModel,
  type RouterDeps,
  readPullSource,
  routerAfterPull,
} from '../src/models/pull';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** The bytes each fake repo file holds, by path. Small, but several chunks long so progress and aborts have room. */
const BYTES: Record<string, Buffer> = {
  'Tiny-Q4_K_M.gguf': randomBytes(300_000),
  'Tiny-Q8_0.gguf': randomBytes(500_000),
  'mmproj-F32.gguf': randomBytes(40_000),
  'mmproj-F16.gguf': randomBytes(20_000),
  'Q4_K_M/Big-Q4_K_M-00001-of-00002.gguf': randomBytes(200_000),
  'Q4_K_M/Big-Q4_K_M-00002-of-00002.gguf': randomBytes(150_000),
  'Bad-Q4_K_M.gguf': randomBytes(100_000),
  'Qn-IQ3_XXS-00001-of-00002.gguf': randomBytes(120_000),
  'ngram/Qn-ngram-BF16.gguf': randomBytes(90_000),
  'ngram/Qn-ngram-Q8_0.gguf': randomBytes(60_000),
};

function sibling(path: string, opts: { sha?: string } = {}) {
  const b = BYTES[path];
  return { rfilename: path, size: b.length, lfs: { size: b.length, sha256: opts.sha ?? sha(b) } };
}

const REPOS: Record<string, unknown> = {
  'acme/Tiny-GGUF': {
    id: 'acme/Tiny-GGUF',
    siblings: ['Tiny-Q4_K_M.gguf', 'Tiny-Q8_0.gguf', 'mmproj-F32.gguf', 'mmproj-F16.gguf'].map((p) => sibling(p)),
  },
  'acme/Big-GGUF': {
    id: 'acme/Big-GGUF',
    siblings: ['Q4_K_M/Big-Q4_K_M-00001-of-00002.gguf', 'Q4_K_M/Big-Q4_K_M-00002-of-00002.gguf'].map((p) => sibling(p)),
  },
  'acme/Half-GGUF': { id: 'acme/Half-GGUF', siblings: [sibling('Q4_K_M/Big-Q4_K_M-00001-of-00002.gguf')] },
  'acme/Ngram-GGUF': {
    id: 'acme/Ngram-GGUF',
    siblings: ['Qn-IQ3_XXS-00001-of-00002.gguf', 'ngram/Qn-ngram-BF16.gguf', 'ngram/Qn-ngram-Q8_0.gguf'].map((p) =>
      sibling(p),
    ),
  },
  'acme/Bad-GGUF': { id: 'acme/Bad-GGUF', siblings: [sibling('Bad-Q4_K_M.gguf', { sha: 'a'.repeat(64) })] },
};

/** How the fake CDN misbehaves for the next requests. */
const cdn = {
  ignoreRange: false,
  /** 'refuse' answers 416 to a Range request; 'wrong-start' sends a 206 from byte 0 whatever was asked. */
  rangeMode: 'ok' as 'ok' | 'refuse' | 'wrong-start',
  stallAfter: 0,
  /** Only this file stalls, when set. */
  stallPath: '',
  requests: [] as { path: string; headers: IncomingHttpHeaders }[],
};
const hubRequests: { path: string; headers: IncomingHttpHeaders }[] = [];

let hub: Server;
let cdnServer: Server;
let hubBase: string;
let cdnBase: string;

beforeAll(async () => {
  cdnServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    cdn.requests.push({ path: url.pathname, headers: req.headers });
    const path = decodeURIComponent(url.pathname.replace(/^\/files\//, ''));
    const body = BYTES[path];
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    let start = 0;
    if (range && cdn.rangeMode === 'refuse') {
      res.writeHead(416, { 'Content-Range': `bytes */${body.length}` }).end();
      return;
    }
    if (range && cdn.rangeMode === 'wrong-start') {
      res.writeHead(206, {
        'Content-Length': body.length,
        'Content-Range': `bytes 0-${body.length - 1}/${body.length}`,
      });
      res.end(body);
      return;
    }
    if (range && !cdn.ignoreRange) {
      start = Number(range[1]);
      res.writeHead(206, {
        'Content-Length': body.length - start,
        'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}`,
      });
    } else {
      res.writeHead(200, { 'Content-Length': body.length });
    }
    const rest = body.subarray(start);
    if (cdn.stallAfter && (!cdn.stallPath || cdn.stallPath === path)) {
      // Send part of the file, then hang, like a dropped connection: the client aborts.
      res.write(rest.subarray(0, cdn.stallAfter));
      return;
    }
    res.end(rest);
  });
  await new Promise<void>((resolve) => cdnServer.listen(0, '127.0.0.1', resolve));
  // localhost, not 127.0.0.1: a different origin from the hub, as the real CDN is.
  cdnBase = `http://localhost:${(cdnServer.address() as AddressInfo).port}`;

  hub = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    hubRequests.push({ path: url.pathname, headers: req.headers });
    const api = /^\/api\/models\/(.+)$/.exec(url.pathname);
    if (api && REPOS[api[1]]) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(REPOS[api[1]]));
      return;
    }
    const resolve = /^\/([^/]+\/[^/]+)\/resolve\/main\/(.+)$/.exec(url.pathname);
    if (resolve) {
      res.writeHead(302, { Location: `${cdnBase}/files/${resolve[2]}` }).end();
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"Repository not found"}');
  });
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));
  hubBase = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
});

afterAll(() => {
  for (const s of [hub, cdnServer]) {
    s.closeAllConnections();
    s.close();
  }
});

let folder: string;
beforeEach(() => {
  vi.stubEnv('HF_TOKEN', '');
  folder = mkdtempSync(join(tmpdir(), 'quail-pull-'));
  cdn.ignoreRange = false;
  cdn.stallAfter = 0;
  cdn.stallPath = '';
  cdn.rangeMode = 'ok';
  cdn.requests.length = 0;
  hubRequests.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  cdnServer.closeAllConnections();
});

const plenty = async () => ({ bavail: 1e9, bsize: 4096 });
const opts = (extra: Partial<Parameters<typeof pullModel>[2]> = {}) => ({
  folder,
  baseUrl: hubBase,
  statfs: plenty,
  ...extra,
});

describe('pullModel', () => {
  it('downloads the Q4_K_M quant through the redirect into <models>/<repo name> and checks it', async () => {
    const seen: PullProgress[] = [];
    const result = await pullModel('acme/Tiny-GGUF', undefined, opts({ onProgress: (p) => seen.push(p) }));
    const dest = join(folder, 'tiny-q4_k_m', 'Tiny-Q4_K_M.gguf');
    expect(result).toMatchObject({ id: 'tiny-q4_k_m', quant: 'Q4_K_M', dir: join(folder, 'tiny-q4_k_m') });
    expect(result.files).toEqual([dest]);
    expect(readFileSync(dest).equals(BYTES['Tiny-Q4_K_M.gguf'])).toBe(true);
    expect(existsSync(`${dest}.part`)).toBe(false);
    expect(seen.at(-1)).toMatchObject({ done: 300_000, total: 300_000, fileIndex: 1, fileCount: 1, quant: 'Q4_K_M' });
  });

  it('records the repo and quant it came from beside the model, which the router does not list', async () => {
    const result = await pullModel('acme/Tiny-GGUF', 'q8_0', opts({ projector: true }));
    const file = join(result.dir, '.quail-source.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readPullSource(result.dir)).toEqual({ repo: 'acme/Tiny-GGUF', quant: 'Q8_0', projector: true });
    expect(scanModelsDir(folder).map((m) => m.id)).toEqual(['tiny-q8_0']);
  });

  it('reads no source for a folder pulled before it was recorded, or one with a damaged record', () => {
    const dir = join(folder, 'old');
    mkdirSync(dir);
    expect(readPullSource(dir)).toBeUndefined();
    writeFileSync(join(dir, '.quail-source.json'), '{"repo": 7}');
    expect(readPullSource(dir)).toBeUndefined();
    writeFileSync(join(dir, '.quail-source.json'), 'not json');
    expect(readPullSource(dir)).toBeUndefined();
    expect(readPullSource(join(folder, 'missing'))).toBeUndefined();
  });

  it('reads no source whose repo or quant is not a plain Hugging Face name', () => {
    const dir = join(folder, 'odd');
    mkdirSync(dir);
    const read = (v: unknown) => {
      writeFileSync(join(dir, '.quail-source.json'), JSON.stringify(v));
      return readPullSource(dir);
    };
    expect(read({ repo: 'acme/Tiny-GGUF', quant: 'Q4_K_M' })).toEqual({ repo: 'acme/Tiny-GGUF', quant: 'Q4_K_M' });
    expect(read({ repo: 'acme/Tiny\x1b]0;pwned\x07', quant: 'Q4_K_M' })).toBeUndefined();
    expect(read({ repo: 'acme/Tiny', quant: 'Q4\x1b[2J' })).toBeUndefined();
    for (const repo of ['acme', 'a/b/c', '../x', 'acme/..', './x', 'acme/a b', '/abs'])
      expect(read({ repo, quant: 'Q4_K_M' })).toBeUndefined();
    expect(read({ repo: 'acme/x', quant: 'UD-Q4_K_XL' })).toEqual({ repo: 'acme/x', quant: 'UD-Q4_K_XL' });
    expect(read({ repo: 'acme/x', quant: 'Q4 K' })).toBeUndefined();
  });

  it('still finishes the pull when the source record cannot be written', async () => {
    // A directory where the record would go: writing it fails, the model is still pulled.
    mkdirSync(join(folder, 'tiny-q4_k_m', '.quail-source.json'), { recursive: true });
    const result = await pullModel('acme/Tiny-GGUF', 'Q4_K_M', opts());
    expect(existsSync(join(result.dir, 'Tiny-Q4_K_M.gguf'))).toBe(true);
    expect(readPullSource(result.dir)).toBeUndefined();
  });

  it('sends HF_TOKEN to the Hub but not to the CDN it redirects to', async () => {
    vi.stubEnv('HF_TOKEN', 'hf_secret');
    await pullModel('acme/Tiny-GGUF', 'Q4_K_M', opts());
    const resolve = hubRequests.find((r) => r.path.includes('/resolve/main/'));
    expect(resolve?.headers.authorization).toBe('Bearer hf_secret');
    expect(cdn.requests.length).toBeGreaterThan(0);
    for (const r of cdn.requests) expect(r.headers.authorization).toBeUndefined();
  });

  it('downloads every shard of a split quant into one flat folder', async () => {
    const result = await pullModel('acme/Big-GGUF', undefined, opts());
    expect(result.files).toEqual([
      join(folder, 'big-q4_k_m', 'Big-Q4_K_M-00001-of-00002.gguf'),
      join(folder, 'big-q4_k_m', 'Big-Q4_K_M-00002-of-00002.gguf'),
    ]);
    expect(readFileSync(result.files[1]).equals(BYTES['Q4_K_M/Big-Q4_K_M-00002-of-00002.gguf'])).toBe(true);
  });

  it("saves a build's shared n-gram table as its last part, which is what llama.cpp loads", async () => {
    const result = await pullModel('acme/Ngram-GGUF', 'IQ3_XXS', opts());
    const dir = join(folder, 'ngram-iq3_xxs');
    expect(result.files).toEqual([
      join(dir, 'Qn-IQ3_XXS-00001-of-00002.gguf'),
      join(dir, 'Qn-IQ3_XXS-00002-of-00002.gguf'),
    ]);
    expect(readFileSync(result.files[1]).equals(BYTES['ngram/Qn-ngram-Q8_0.gguf'])).toBe(true);
    expect(readdirSync(dir).filter((f) => f.endsWith('.gguf'))).toHaveLength(2);
    expect(scanModelsDir(folder).map((m) => m.id)).toEqual(['ngram-iq3_xxs']);
  });

  it('does not offer an n-gram table as a quant of its own', async () => {
    await expect(pullModel('acme/Ngram-GGUF', 'Q8_0', opts())).rejects.toThrow(/No quant Q8_0/);
  });

  it('picks a quant by name, ignoring case, and downloads the F16 projector with --vision', async () => {
    const result = await pullModel('acme/Tiny-GGUF', 'q8_0', opts({ projector: true }));
    expect(result.quant).toBe('Q8_0');
    expect(result.projector).toBe(join(folder, 'tiny-q8_0', 'mmproj-F16.gguf'));
    expect(readFileSync(result.projector ?? '').equals(BYTES['mmproj-F16.gguf'])).toBe(true);
  });

  it('resumes from a .part file with a Range request', async () => {
    const dir = join(folder, 'tiny-q4_k_m');
    mkdirSync(dir, { recursive: true });
    const part = join(dir, 'Tiny-Q4_K_M.gguf.part');
    writeFileSync(part, BYTES['Tiny-Q4_K_M.gguf'].subarray(0, 120_000));
    await pullModel('acme/Tiny-GGUF', undefined, opts());
    expect(cdn.requests.at(-1)?.headers.range).toBe('bytes=120000-');
    expect(readFileSync(join(dir, 'Tiny-Q4_K_M.gguf')).equals(BYTES['Tiny-Q4_K_M.gguf'])).toBe(true);
  });

  it('starts over when the server answers 200 to a Range request', async () => {
    cdn.ignoreRange = true;
    const dir = join(folder, 'tiny-q4_k_m');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Tiny-Q4_K_M.gguf.part'), BYTES['Tiny-Q4_K_M.gguf'].subarray(0, 120_000));
    await pullModel('acme/Tiny-GGUF', undefined, opts());
    expect(readFileSync(join(dir, 'Tiny-Q4_K_M.gguf')).equals(BYTES['Tiny-Q4_K_M.gguf'])).toBe(true);
  });

  it('skips a file that is already complete without downloading it again', async () => {
    const dir = join(folder, 'tiny-q4_k_m');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Tiny-Q4_K_M.gguf'), BYTES['Tiny-Q4_K_M.gguf']);
    await pullModel('acme/Tiny-GGUF', undefined, opts());
    expect(cdn.requests).toEqual([]);
  });

  it('deletes the part and says so when the sha256 does not match', async () => {
    await expect(pullModel('acme/Bad-GGUF', undefined, opts())).rejects.toThrow(/Bad-Q4_K_M\.gguf.*checksum/);
    expect(existsSync(join(folder, 'bad-q4_k_m', 'Bad-Q4_K_M.gguf.part'))).toBe(false);
    expect(existsSync(join(folder, 'bad-q4_k_m', 'Bad-Q4_K_M.gguf'))).toBe(false);
  });

  it('keeps the .part file when stopped, and the next pull finishes it', async () => {
    cdn.stallAfter = 100_000;
    const ac = new AbortController();
    const onProgress = (p: PullProgress) => {
      if (p.done >= 100_000) ac.abort();
    };
    await expect(pullModel('acme/Tiny-GGUF', undefined, opts({ signal: ac.signal, onProgress }))).rejects.toThrow();
    const part = join(folder, 'tiny-q4_k_m', 'Tiny-Q4_K_M.gguf.part');
    expect(statSync(part).size).toBe(100_000);
    cdn.stallAfter = 0;
    await pullModel('acme/Tiny-GGUF', undefined, opts());
    expect(cdn.requests.at(-1)?.headers.range).toBe('bytes=100000-');
    expect(readFileSync(join(folder, 'tiny-q4_k_m', 'Tiny-Q4_K_M.gguf')).equals(BYTES['Tiny-Q4_K_M.gguf'])).toBe(true);
  });

  it("downloads the files without fetch, which reads Hugging Face's CDN at a fraction of the speed", async () => {
    // Measured on the Mac: Node's fetch read the CDN at ~5 MB/s where node:https and curl read 70-80 MB/s.
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes('/resolve/') ? Promise.reject(new Error('fetch used for a download')) : real(input, init),
    );
    try {
      const result = await pullModel('acme/Tiny-GGUF', 'Q8_0', opts());
      expect(readFileSync(result.files[0]).equals(BYTES['Tiny-Q8_0.gguf'])).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses a split quant with a shard missing', async () => {
    await expect(pullModel('acme/Half-GGUF', 'Q4_K_M', opts())).rejects.toThrow(/missing some of its parts/);
  });

  it('names a dropped connection as a stall and keeps the part', async () => {
    cdn.stallAfter = 50_000;
    await expect(pullModel('acme/Tiny-GGUF', undefined, opts({ stallMs: 150 }))).rejects.toThrow(
      /stalled: nothing arrived for 0\.15 s.*resume/,
    );
    expect(statSync(join(folder, 'tiny-q4_k_m', 'Tiny-Q4_K_M.gguf.part')).size).toBe(50_000);
  });

  it('starts the file over when the server refuses the resume with a 416', async () => {
    cdn.rangeMode = 'refuse';
    const dir = join(folder, 'tiny-q4_k_m');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Tiny-Q4_K_M.gguf.part'), BYTES['Tiny-Q4_K_M.gguf'].subarray(0, 120_000));
    await pullModel('acme/Tiny-GGUF', undefined, opts());
    expect(cdn.requests.map((r) => r.headers.range)).toEqual(['bytes=120000-', undefined]);
    expect(readFileSync(join(dir, 'Tiny-Q4_K_M.gguf')).equals(BYTES['Tiny-Q4_K_M.gguf'])).toBe(true);
  });

  it('starts the file over when a 206 starts somewhere other than the part ends', async () => {
    cdn.rangeMode = 'wrong-start';
    const dir = join(folder, 'tiny-q4_k_m');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Tiny-Q4_K_M.gguf.part'), BYTES['Tiny-Q4_K_M.gguf'].subarray(0, 120_000));
    await pullModel('acme/Tiny-GGUF', undefined, opts());
    expect(cdn.requests).toHaveLength(2);
    expect(readFileSync(join(dir, 'Tiny-Q4_K_M.gguf')).equals(BYTES['Tiny-Q4_K_M.gguf'])).toBe(true);
  });

  it('keeps every shard as .part until all of them check out, so an interrupted split pull lists nothing', async () => {
    cdn.stallAfter = 10_000;
    cdn.stallPath = 'Q4_K_M/Big-Q4_K_M-00002-of-00002.gguf';
    await expect(pullModel('acme/Big-GGUF', undefined, opts({ stallMs: 150 }))).rejects.toThrow(/stalled/);
    const dir = join(folder, 'big-q4_k_m');
    expect(readdirSync(dir).sort()).toEqual([
      'Big-Q4_K_M-00001-of-00002.gguf.part',
      'Big-Q4_K_M-00002-of-00002.gguf.part',
    ]);
    expect(scanModelsDir(folder)).toEqual([]);
    cdn.stallAfter = 0;
    const result = await pullModel('acme/Big-GGUF', undefined, opts());
    expect(readdirSync(dir).sort()).toEqual([
      '.quail-source.json',
      'Big-Q4_K_M-00001-of-00002.gguf',
      'Big-Q4_K_M-00002-of-00002.gguf',
    ]);
    expect(readFileSync(result.files[0]).equals(BYTES['Q4_K_M/Big-Q4_K_M-00001-of-00002.gguf'])).toBe(true);
  });

  it('refuses a folder that already holds a different model, naming the file', async () => {
    const dir = join(folder, 'tiny-q4_k_m');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Other-Q4_K_M.gguf'), 'x');
    await expect(pullModel('acme/Tiny-GGUF', undefined, opts())).rejects.toThrow(/already holds Other-Q4_K_M\.gguf/);
    expect(cdn.requests).toEqual([]);
  });

  it('does not write through a .part that is a symlink', async () => {
    const dir = join(folder, 'tiny-q4_k_m');
    mkdirSync(dir, { recursive: true });
    const outside = join(folder, 'outside.txt');
    writeFileSync(outside, 'keep me');
    symlinkSync(outside, join(dir, 'Tiny-Q4_K_M.gguf.part'));
    await pullModel('acme/Tiny-GGUF', undefined, opts());
    expect(readFileSync(outside, 'utf8')).toBe('keep me');
    expect(readFileSync(join(dir, 'Tiny-Q4_K_M.gguf')).equals(BYTES['Tiny-Q4_K_M.gguf'])).toBe(true);
  });

  it('checks for an abort while hashing files already on disk', async () => {
    const dir = join(folder, 'tiny-q4_k_m');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Tiny-Q4_K_M.gguf'), BYTES['Tiny-Q4_K_M.gguf']);
    const ac = new AbortController();
    // Aborted after the Hub lookup: the only work left is hashing the complete file, which has to notice.
    const statfs = async () => {
      ac.abort();
      return { bavail: 1e9, bsize: 4096 };
    };
    await expect(pullModel('acme/Tiny-GGUF', undefined, opts({ signal: ac.signal, statfs }))).rejects.toThrow();
  });

  it('refuses to start when the disk has too little free space', async () => {
    const statfs = vi.fn(async () => ({ bavail: 10, bsize: 4096 }));
    await expect(pullModel('acme/Tiny-GGUF', undefined, opts({ statfs }))).rejects.toThrow(/Not enough disk space/);
    expect(statfs).toHaveBeenCalled();
    expect(cdn.requests).toEqual([]);
  });

  it('counts a .part already on disk against the space it needs', async () => {
    const dir = join(folder, 'tiny-q4_k_m');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Tiny-Q4_K_M.gguf.part'), BYTES['Tiny-Q4_K_M.gguf'].subarray(0, 250_000));
    // 60 000 bytes free: enough for the 50 000 still to come.
    await pullModel('acme/Tiny-GGUF', undefined, opts({ statfs: async () => ({ bavail: 60, bsize: 1000 }) }));
    expect(existsSync(join(dir, 'Tiny-Q4_K_M.gguf'))).toBe(true);
  });

  it('says plainly when --vision is asked for a repo with no projector', async () => {
    await expect(pullModel('acme/Big-GGUF', undefined, opts({ projector: true }))).rejects.toThrow(
      /no vision projector/,
    );
  });
});

const q = (name: string, size: number, complete = true): HfQuant => ({
  name,
  files: [{ path: `M-${name}.gguf`, size }],
  size,
  complete,
});

describe('pickQuant', () => {
  const quants = [q('Q2_K', 1e9), q('Q4_K_M', 2e9), q('Q6_K', 3e9), q('Q8_0', 400e9)];

  it('defaults to Q4_K_M', () => {
    expect(pickQuant(quants).name).toBe('Q4_K_M');
  });

  it("takes Q4_K_M however big it is: whether it fits in memory is the user's call", () => {
    expect(pickQuant([q('Q2_K', 1e9), q('Q4_K_M', 500e9)]).name).toBe('Q4_K_M');
  });

  it('takes a named quant however big it is', () => {
    expect(pickQuant(quants, 'Q8_0').name).toBe('Q8_0');
  });

  it('matches a given name without regard to case', () => {
    expect(pickQuant(quants, 'q6_k').name).toBe('Q6_K');
  });

  it('lists the quants with only their sizes when the name is unknown', () => {
    expect(() => pickQuant(quants, 'Q5_K_M')).toThrow(/No quant Q5_K_M.*Q2_K 1\.0 GB.*Q8_0 400 GB$/s);
    expect(() => pickQuant(quants, 'Q5_K_M')).not.toThrow(/too big|fit/);
  });

  it('asks for a quant by name when the repo has no complete Q4_K_M', () => {
    expect(() => pickQuant([q('Q8_0', 4e9), q('Q4_K_M', 2e9, false)])).toThrow(
      /no Q4_K_M: name the quant.*Q8_0 4\.0 GB.*Q4_K_M 2\.0 GB \(incomplete\)/s,
    );
  });
});

describe('pullLine', () => {
  it('shows the bar, percent, sizes, speed and time left', () => {
    const line = pullLine({
      quant: 'Q4_K_M',
      file: 'M-Q4_K_M.gguf',
      fileIndex: 1,
      fileCount: 1,
      done: 13.2e9,
      total: 21.7e9,
      bytesPerSec: 48e6,
      etaSec: 177,
    });
    expect(line).toBe('Q4_K_M  ▕██████░░░░▏ 61% · 13.2/21.7 GB · 48 MB/s · 3 min left');
  });

  it('names the shard when a quant has several files, and handles an unknown speed', () => {
    const line = pullLine({
      quant: 'Q8_0',
      file: 'x',
      fileIndex: 2,
      fileCount: 3,
      done: 0,
      total: 30e9,
      bytesPerSec: 0,
    });
    expect(line).toBe('Q8_0  ▕░░░░░░░░░░▏ 0% · 0.0/30.0 GB · file 2 of 3');
  });

  it('says seconds and hours plainly', () => {
    const base = { quant: 'Q', file: 'x', fileIndex: 1, fileCount: 1, done: 1e9, total: 2e9, bytesPerSec: 1e6 };
    expect(pullLine({ ...base, etaSec: 42 })).toMatch(/42 s left$/);
    expect(pullLine({ ...base, etaSec: 2 * 3600 + 5 * 60 })).toMatch(/2 h 5 min left$/);
  });
});

describe('localModelId', () => {
  it('names a model after its repo and quant, lowercased, without -gguf', () => {
    expect(localModelId('ornith-ai/Ornith-1.5-35B-A3B-GGUF', 'Q4_K_M')).toBe('ornith-1.5-35b-a3b-q4_k_m');
    expect(localModelId('acme/Plain', 'UD-Q4_K_XL')).toBe('plain-ud-q4_k_xl');
    // A quant name made unique with its folder in parentheses still gives a safe id.
    expect(localModelId('acme/X-GGUF', 'Q4_K_M (sub/X Q4_K_M)')).toBe('x-q4_k_m-sub-x-q4_k_m');
  });

  it('is the id the router gives the pulled folder', async () => {
    await pullModel('acme/Big-GGUF', undefined, opts({ projector: false }));
    expect(scanModelsDir(folder).map((m) => m.id)).toEqual([localModelId('acme/Big-GGUF', 'Q4_K_M')]);
  });
});

describe('routerAfterPull', () => {
  const local = { models: '/m', port: 8080, args: [], start: true, slotCache: false, ctxSize: {}, batchSize: {} };
  const ours = { pid: 42, command: 'llama-server --models-dir /m --models-max 1 --host 127.0.0.1 --port 8080' };
  const deps = (list: Awaited<ReturnType<RouterDeps['readList']>>, extra: Partial<RouterDeps> = {}): RouterDeps => ({
    readList: async () => list,
    listener: () => ours,
    stop: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    ...extra,
  });

  it('leaves the router alone when it already lists the model', async () => {
    const d = deps({ router: [{ id: 'tiny-gguf', status: { value: 'unloaded' } }] });
    expect(await routerAfterPull(local, 'tiny-gguf', d)).toEqual({ kind: 'listed' });
    expect(d.stop).not.toHaveBeenCalled();
  });

  it('says nothing needs doing when no server is running', async () => {
    expect(await routerAfterPull(local, 'tiny-gguf', deps(undefined))).toEqual({ kind: 'down' });
  });

  it("restarts quail's own router when no model is loaded or loading, since it reads the folder only at start", async () => {
    const d = deps({ router: [{ id: 'other', status: { value: 'unloaded' } }] });
    expect(await routerAfterPull(local, 'tiny-gguf', d)).toEqual({ kind: 'restarted' });
    expect(d.stop).toHaveBeenCalledWith(42);
    expect(d.start).toHaveBeenCalled();
  });

  it('reads the list again just before stopping, and leaves a router that started loading meanwhile', async () => {
    const lists = [{ router: [] }, { router: [{ id: 'ornith-35b-gguf', status: { value: 'loading' } }] }];
    const d = deps(undefined, { readList: async () => lists.shift() });
    expect(await routerAfterPull(local, 'tiny-gguf', d)).toEqual({ kind: 'busy', loaded: 'ornith-35b-gguf' });
    expect(d.stop).not.toHaveBeenCalled();
  });

  it('matches the port as a whole word', async () => {
    const d = deps({ router: [] }, { listener: () => ({ pid: 9, command: `${ours.command}0` }) });
    expect(await routerAfterPull(local, 'tiny-gguf', d)).toEqual({ kind: 'foreign' });
    expect(d.stop).not.toHaveBeenCalled();
  });

  it('does not restart a router that has a model loaded or loading', async () => {
    for (const value of ['loaded', 'loading']) {
      const d = deps({ router: [{ id: 'ornith-35b-gguf', status: { value } }] });
      expect(await routerAfterPull(local, 'tiny-gguf', d)).toEqual({ kind: 'busy', loaded: 'ornith-35b-gguf' });
      expect(d.stop).not.toHaveBeenCalled();
    }
  });

  it("does not restart a server on the port that isn't quail's router for this folder", async () => {
    const d = deps(
      { router: [] },
      { listener: () => ({ pid: 7, command: 'llama-server --models-dir /elsewhere --port 8080' }) },
    );
    expect(await routerAfterPull(local, 'tiny-gguf', d)).toEqual({ kind: 'foreign' });
    expect(d.stop).not.toHaveBeenCalled();
    expect(await routerAfterPull(local, 'tiny-gguf', deps({ router: [] }, { listener: () => undefined }))).toEqual({
      kind: 'foreign',
    });
    expect(await routerAfterPull(local, 'tiny-gguf', deps({ single: 'x.gguf' }))).toEqual({ kind: 'foreign' });
  });
});
