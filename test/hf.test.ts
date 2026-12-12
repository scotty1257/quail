import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  cardSummary,
  groupQuants,
  isProjector,
  licenseFromTags,
  modelDetails,
  parseQuantName,
  searchModels,
} from '../src/hf';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/hf/${name}`, import.meta.url), 'utf8');
const GB = 1e9;
/** A 48 GB Mac, so fit verdicts don't depend on the machine running the tests. */
const RAM = 48 * 2 ** 30;

let server: Server;
let base: string;
let lastHeaders: IncomingHttpHeaders = {};
let lastUrl = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    lastHeaders = req.headers;
    lastUrl = req.url ?? '';
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (status: number, body: string, type = 'application/json') => {
      res.writeHead(status, { 'Content-Type': type });
      res.end(body);
    };
    const routes: Record<string, () => void> = {
      '/api/models': () => send(200, fixture('search.json')),
      '/api/models/ornith-ai/Ornith-1.5-35B-A3B-GGUF': () => send(200, fixture('ornith-35b.json')),
      '/ornith-ai/Ornith-1.5-35B-A3B-GGUF/raw/main/README.md': () =>
        send(200, fixture('ornith-35b-README.md'), 'text/plain'),
      '/api/models/ornith-ai/Ornith-1.5-9B-GGUF': () => send(200, fixture('ornith-9b.json')),
      '/api/models/unsloth/Ornith-1.5-122B-GGUF': () => send(200, fixture('unsloth-122b.json')),
      '/unsloth/Ornith-1.5-122B-GGUF/raw/main/README.md': () =>
        send(200, fixture('unsloth-122b-README.md'), 'text/plain'),
      // Hugging Face answers 401 for a repo that is private, gated behind a login, or doesn't exist.
      '/api/models/secret/hidden-GGUF': () => send(401, '{"error":"Invalid username or password."}'),
      '/api/models/broken/server-GGUF': () => send(500, 'oops', 'text/plain'),
      '/api/models/slow/model-GGUF': () => setTimeout(() => send(200, '{}'), 2000).unref(),
    };
    (routes[url.pathname] ?? (() => send(404, '{"error":"Repository not found"}')))();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
afterEach(() => vi.unstubAllEnvs());

describe('parseQuantName', () => {
  it.each([
    ['Ornith-1.5-35B-Q4_K_M.gguf', 'Q4_K_M'],
    ['Ornith-1.5-35B-BF16.gguf', 'BF16'],
    ['Q8_0/Ornith-1.5-122B-Q8_0-00001-of-00004.gguf', 'Q8_0'],
    ['Ornith-1.5-122B-UD-IQ1_M.gguf', 'UD-IQ1_M'],
    ['UD-Q4_K_XL/Ornith-1.5-122B-UD-Q4_K_XL-00002-of-00003.gguf', 'UD-Q4_K_XL'],
    ['Qwen3-8B.Q5_K_S.gguf', 'Q5_K_S'],
    ['Meta-Llama-3.1-8B-Instruct-IQ4_XS.gguf', 'IQ4_XS'],
    ['tinyllama-1.1b-chat.q4_0.gguf', 'Q4_0'],
    ['model-f16.gguf', 'F16'],
  ])('%s is %s', (path, name) => {
    expect(parseQuantName(path)).toBe(name);
  });

  it('returns undefined when the file name has no quantisation in it', () => {
    expect(parseQuantName('ggml-model.gguf')).toBeUndefined();
  });
});

describe('isProjector', () => {
  it('spots vision projector files', () => {
    expect(isProjector('mmproj-BF16.gguf')).toBe(true);
    expect(isProjector('mmproj-Ornith-1.5-35B-BF16.gguf')).toBe(true);
    expect(isProjector('Ornith-1.5-35B-Q4_K_M.gguf')).toBe(false);
  });
});

describe('groupQuants', () => {
  it('adds up the shards of a split model, even in a subfolder', () => {
    const quants = groupQuants(
      [
        { path: 'Q8_0/M-Q8_0-00002-of-00002.gguf', size: 30 * GB },
        { path: 'Q8_0/M-Q8_0-00001-of-00002.gguf', size: 10 * GB, sha256: 'a' },
        { path: 'M-Q4_K_M.gguf', size: 20 * GB },
      ],
      RAM,
    );
    expect(quants.map((q) => q.name)).toEqual(['Q4_K_M', 'Q8_0']);
    const q8 = quants[1];
    expect(q8.size).toBe(40 * GB);
    expect(q8.files.map((f) => f.path)).toEqual(['Q8_0/M-Q8_0-00001-of-00002.gguf', 'Q8_0/M-Q8_0-00002-of-00002.gguf']);
    expect(q8.fit).toBe('too-big');
    expect(quants[0].fit).toBe('ok');
  });

  it('leaves out projectors and files that are not GGUF', () => {
    const quants = groupQuants(
      [
        { path: 'mmproj-F16.gguf', size: GB },
        { path: 'README.md', size: 1 },
        { path: 'imatrix_unsloth.gguf_file', size: 1 },
        { path: 'M-Q6_K.gguf', size: 5 * GB },
      ],
      RAM,
    );
    expect(quants.map((q) => q.name)).toEqual(['Q6_K']);
  });

  it('names a file with no quantisation in it after the file', () => {
    expect(groupQuants([{ path: 'ggml-model.gguf', size: GB }], RAM)[0].name).toBe('ggml-model');
  });
});

describe('cardSummary', () => {
  it('skips the frontmatter, images, badges and headings and returns the first paragraph', () => {
    const s = cardSummary(fixture('ornith-35b-README.md'));
    expect(s.startsWith('Chirp Chirp!')).toBe(true);
    expect(s).not.toContain('<');
    expect(s).not.toContain('](');
  });

  it('skips HTML blocks', () => {
    expect(cardSummary(fixture('unsloth-122b-README.md')).startsWith('Chirp Chirp!')).toBe(true);
  });

  it('keeps link text and drops markup', () => {
    expect(cardSummary('# Title\n\nUses **[llama.cpp](https://x)** release `b1` and <a href="y">more</a>.\n')).toBe(
      'Uses llama.cpp release b1 and more.',
    );
  });

  it('joins a paragraph that spans lines and caps it at 400 characters', () => {
    const s = cardSummary(`---\nlicense: mit\n---\n${'word '.repeat(50)}\n${'more '.repeat(100)}\n\nNext.`);
    expect(s.length).toBeLessThanOrEqual(400);
    expect(s.endsWith('…')).toBe(true);
    expect(s).not.toContain('Next');
    expect(s).not.toContain('\n');
  });

  it('returns an empty string when the card has no prose', () => {
    expect(cardSummary('---\nlicense: mit\n---\n# Title\n\n![img](a.png)\n')).toBe('');
  });
});

describe('licenseFromTags', () => {
  it('reads the license tag', () => {
    expect(licenseFromTags(['gguf', 'license:apache-2.0'])).toBe('apache-2.0');
    expect(licenseFromTags(['gguf'])).toBeUndefined();
  });
});

describe('searchModels', () => {
  it('asks for GGUF repos sorted by downloads and returns them', async () => {
    const models = await searchModels('ornith', { baseUrl: base, limit: 5 });
    const url = new URL(lastUrl, 'http://x');
    expect(url.pathname).toBe('/api/models');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      search: 'ornith',
      filter: 'gguf',
      sort: 'downloads',
      direction: '-1',
      limit: '5',
    });
    expect(models).toHaveLength(5);
    expect(models[0]).toEqual({
      id: 'ornith-ai/Ornith-1.5-9B-GGUF',
      author: 'ornith-ai',
      downloads: 4914842,
      likes: 2921,
      createdAt: '2026-08-19T00:02:44.000Z',
      lastModified: undefined,
      pipelineTag: 'text-generation',
      license: 'mit',
    });
    expect(models[2].license).toBe('apache-2.0');
  });

  it('sends HF_TOKEN only when it is set', async () => {
    vi.stubEnv('HF_TOKEN', '');
    await searchModels('x', { baseUrl: base });
    expect(lastHeaders.authorization).toBeUndefined();
    expect(lastHeaders['user-agent']).toMatch(/^quail\//);
    vi.stubEnv('HF_TOKEN', 'hf_test');
    await searchModels('x', { baseUrl: base });
    expect(lastHeaders.authorization).toBe('Bearer hf_test');
  });

  it('says plainly when Hugging Face is unreachable', async () => {
    await expect(searchModels('x', { baseUrl: 'http://127.0.0.1:1' })).rejects.toThrow(/^Couldn't reach Hugging Face/);
  });
});

describe('modelDetails', () => {
  it('reads the GGUF metadata, card summary, quants and projector', async () => {
    vi.stubEnv('HF_TOKEN', '');
    const d = await modelDetails('ornith-ai/Ornith-1.5-35B-A3B-GGUF', { baseUrl: base, ram: RAM });
    expect(new URL(lastUrl, 'http://x').pathname).toBe('/ornith-ai/Ornith-1.5-35B-A3B-GGUF/raw/main/README.md');
    expect(d).toMatchObject({
      id: 'ornith-ai/Ornith-1.5-35B-A3B-GGUF',
      author: 'ornith-ai',
      license: 'mit',
      parameters: 35505251456,
      contextLength: 262144,
      architecture: 'qwen35moe',
      gated: false,
    });
    expect(d.baseModel).toBeUndefined();
    expect(d.summary.startsWith('Chirp Chirp!')).toBe(true);
    expect(d.quants.map((q) => q.name)).toEqual(['Q4_K_M', 'Q5_K_M', 'Q6_K', 'Q8_0', 'BF16']);
    const q4 = d.quants[0];
    expect(q4.size).toBe(21713463040);
    expect(q4.fit).toBe('ok');
    expect(q4.files[0].path).toBe('Ornith-1.5-35B-Q4_K_M.gguf');
    expect(q4.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(d.quants.at(-1)?.fit).toBe('too-big');
    expect(d.projectors.map((p) => p.path)).toEqual(['mmproj-Ornith-1.5-35B-BF16.gguf']);
  });

  it('groups a multi-shard repo and reads its base model', async () => {
    const d = await modelDetails('unsloth/Ornith-1.5-122B-GGUF', { baseUrl: base, ram: RAM });
    expect(d.baseModel).toBe('ornith-ai/Ornith-1.5-122B');
    const q4 = d.quants.find((q) => q.name === 'UD-Q4_K_XL');
    expect(q4?.files).toHaveLength(3);
    expect(q4?.size).toBe(10942929 + 49971099680 + 29731729056);
    expect(d.quants.find((q) => q.name === 'BF16')?.files).toHaveLength(7);
    expect(d.quants.map((q) => q.name)).toContain('UD-IQ1_M');
    expect(d.projectors.map((p) => p.path)).toEqual(['mmproj-BF16.gguf', 'mmproj-F16.gguf']);
    expect(d.summary.startsWith('Chirp Chirp!')).toBe(true);
  });

  it('still returns the details when the README is missing', async () => {
    const d = await modelDetails('ornith-ai/Ornith-1.5-9B-GGUF', { baseUrl: base, ram: RAM });
    expect(d.summary).toBe('');
    expect(d.quants).toHaveLength(5);
  });

  it('says a repo that answers 401 needs HF_TOKEN', async () => {
    vi.stubEnv('HF_TOKEN', '');
    await expect(modelDetails('secret/hidden-GGUF', { baseUrl: base })).rejects.toThrow(
      'Hugging Face says secret/hidden-GGUF needs a token: set HF_TOKEN',
    );
  });

  it('says HF_TOKEN was refused when it is set', async () => {
    vi.stubEnv('HF_TOKEN', 'hf_test');
    await expect(modelDetails('secret/hidden-GGUF', { baseUrl: base })).rejects.toThrow(/refused HF_TOKEN/);
  });

  it('says a 404 is no such model', async () => {
    await expect(modelDetails('nobody/nothing-GGUF', { baseUrl: base })).rejects.toThrow(
      'No model nobody/nothing-GGUF on Hugging Face',
    );
  });

  it('reports other HTTP errors with their status', async () => {
    await expect(modelDetails('broken/server-GGUF', { baseUrl: base })).rejects.toThrow(/HTTP 500/);
  });

  it('gives up after the timeout', async () => {
    await expect(modelDetails('slow/model-GGUF', { baseUrl: base, timeoutMs: 100 })).rejects.toThrow(
      /^Couldn't reach Hugging Face: no answer within/,
    );
  });

  it('refuses a name that is not owner/name', async () => {
    await expect(modelDetails('../etc/passwd', { baseUrl: base })).rejects.toThrow(/isn't a Hugging Face model name/);
  });
});
