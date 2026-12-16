import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cardSummary,
  groupQuants,
  isProjector,
  isSafeRepoPath,
  licenseFromTags,
  modelDetails,
  parseQuantName,
  searchModels,
} from '../src/models/hf';
import { displayText } from '../src/util/text';

/** A repo whose strings carry terminal escapes and whose file list tries to climb out of the download folder. */
const EVIL = {
  id: 'evil/escape-GGUF\x1b[2J',
  author: 'evil\x1b]0;pwned\x07',
  pipeline_tag: 'text-generation\n',
  tags: ['gguf', 'license:mit\x1b[31m'],
  cardData: { license: ['mit', 'apache-2.0'], base_model: { name: 'x' } },
  gguf: { architecture: 'llama\x9b31m', total: '7B', context_length: 4096 },
  siblings: [
    { rfilename: 'ok-Q4_K_M.gguf', size: 4e9 },
    { rfilename: 'bad\x1b[2J-Q4_K_M.gguf', size: 1 },
    { rfilename: '../up-Q4_K_M.gguf', size: 1 },
    { rfilename: '/abs-Q4_K_M.gguf', size: 1 },
    { rfilename: 'win\\path-Q4_K_M.gguf', size: 1 },
    { rfilename: 'a//b-Q4_K_M.gguf', size: 1 },
    { rfilename: './dot-Q5_K_M.gguf', size: 1 },
    { rfilename: 'sub/../x-Q6_K.gguf', size: 1 },
    { rfilename: 'C1\x85-Q8_0.gguf', size: 1 },
    { rfilename: 7, size: 1 },
  ],
};

const fixture = (name: string) => readFileSync(new URL(`./fixtures/hf/${name}`, import.meta.url), 'utf8');
const GB = 1e9;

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
    const odd: Record<string, string> = {
      html: '<html><body>Proxy login</body></html>',
      object: '{"error":"nope"}',
      noid: '[{"downloads":1}]',
    };
    const routes: Record<string, () => void> = {
      '/api/models': () => send(200, odd[url.searchParams.get('search') ?? ''] ?? fixture('search.json')),
      '/api/models/odd/shape-GGUF': () => send(200, '{"downloads":1}'),
      '/api/models/proxy/page-GGUF': () => send(200, '<html>Sign in to the proxy</html>', 'text/html'),
      '/api/models/stall/body-GGUF': () => {
        // Headers and half the JSON, then nothing: the timeout has to cover reading the body too.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"id":"stall/body-GGUF","sibl');
      },
      '/api/models/evil/escape-GGUF': () => send(200, JSON.stringify(EVIL)),
      '/evil/escape-GGUF/raw/main/README.md': () =>
        send(
          200,
          '# T\n\nGood \x1b[31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07 and\x9b2J line\x07.\n',
          'text/plain',
        ),
      '/api/models/endless/readme-GGUF': () => send(200, JSON.stringify({ id: 'endless/readme-GGUF', siblings: [] })),
      '/endless/readme-GGUF/raw/main/README.md': () => {
        // A README that never ends: the reader must stop at its cap rather than wait for the timeout.
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('Short summary here.\n\n');
        const chunk = 'x'.repeat(64 * 1024);
        const timer = setInterval(() => res.write(chunk), 1);
        res.on('close', () => clearInterval(timer));
      },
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
// Every test starts with no token, so a key exported in the developer's shell can't change a result.
beforeEach(() => vi.stubEnv('HF_TOKEN', ''));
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
    const quants = groupQuants([
      { path: 'Q8_0/M-Q8_0-00002-of-00002.gguf', size: 30 * GB },
      { path: 'Q8_0/M-Q8_0-00001-of-00002.gguf', size: 10 * GB, sha256: 'a' },
      { path: 'M-Q4_K_M.gguf', size: 20 * GB },
    ]);
    expect(quants.map((q) => q.name)).toEqual(['Q4_K_M', 'Q8_0']);
    const q8 = quants[1];
    expect(q8.size).toBe(40 * GB);
    expect(q8.files.map((f) => f.path)).toEqual(['Q8_0/M-Q8_0-00001-of-00002.gguf', 'Q8_0/M-Q8_0-00002-of-00002.gguf']);
  });

  it('leaves out projectors and files that are not GGUF', () => {
    const quants = groupQuants([
      { path: 'mmproj-F16.gguf', size: GB },
      { path: 'README.md', size: 1 },
      { path: 'imatrix_unsloth.gguf_file', size: 1 },
      { path: 'M-Q6_K.gguf', size: 5 * GB },
    ]);
    expect(quants.map((q) => q.name)).toEqual(['Q6_K']);
  });

  it('gives two groups with the same quant different names', () => {
    const names = groupQuants([
      { path: 'M-Q4_K_M.gguf', size: GB },
      { path: 'imatrix/M-Q4_K_M.gguf', size: 2 * GB },
    ]).map((q) => q.name);
    expect(names).toEqual(['Q4_K_M (M-Q4_K_M)', 'Q4_K_M (imatrix/M-Q4_K_M)']);
  });

  it('treats a missing or zero size as unknown', () => {
    const quants = groupQuants([
      { path: 'M-Q4_K_M.gguf', size: 0 },
      { path: 'M-Q5_K_M.gguf' },
      { path: 'M-Q6_K.gguf', size: GB },
    ]);
    expect(quants.map((q) => [q.name, q.size])).toEqual([
      ['Q6_K', GB],
      ['Q4_K_M', undefined],
      ['Q5_K_M', undefined],
    ]);
  });

  it('marks a split model with missing shards incomplete', () => {
    const quants = groupQuants([
      { path: 'Q8_0/M-Q8_0-00001-of-00003.gguf', size: GB },
      { path: 'Q8_0/M-Q8_0-00003-of-00003.gguf', size: GB },
      { path: 'M-Q4_K_M-00001-of-00002.gguf', size: GB },
      { path: 'M-Q4_K_M-00002-of-00002.gguf', size: GB },
      { path: 'M-Q6_K.gguf', size: GB },
    ]);
    expect(Object.fromEntries(quants.map((q) => [q.name, q.complete]))).toEqual({
      Q6_K: true,
      Q4_K_M: true,
      Q8_0: false,
    });
  });

  it('keeps n-gram tables out of the quants and lends the smallest to each build missing only its last part', () => {
    // ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF: each build is part 1 of 2, and part 2 is one n-gram table they share.
    const quants = groupQuants([
      { path: 'M-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf', size: 15 * GB },
      { path: 'M-GSQ-RCO-IQ2_S-00001-of-00002.gguf', size: 13 * GB },
      { path: 'ngram/M-ngram-BF16.gguf', size: 41 * GB, sha256: 'b' },
      { path: 'ngram/M-ngram-Q8_0.gguf', size: 22 * GB, sha256: 'c' },
    ]);
    expect(quants.map((q) => q.name)).toEqual(['IQ2_S', 'IQ3_XXS']);
    const iq3 = quants[1];
    expect(iq3.complete).toBe(true);
    expect(iq3.size).toBe(37 * GB);
    expect(iq3.files).toEqual([
      { path: 'M-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf', size: 15 * GB },
      { path: 'ngram/M-ngram-Q8_0.gguf', size: 22 * GB, sha256: 'c', saveAs: 'M-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf' },
    ]);
  });

  it('lends no n-gram table to a build missing a middle part, or to a repo without one', () => {
    const quants = groupQuants([
      { path: 'M-IQ3_S-00001-of-00003.gguf', size: GB },
      { path: 'M-IQ3_S-00003-of-00003.gguf', size: GB },
      { path: 'ngram/M-ngram-Q8_0.gguf', size: GB },
    ]);
    expect(quants).toMatchObject([{ name: 'IQ3_S', complete: false }]);
    expect(groupQuants([{ path: 'M-IQ3_S-00001-of-00002.gguf', size: GB }])).toMatchObject([{ complete: false }]);
  });

  it('names a file with no quantisation in it after the file', () => {
    expect(groupQuants([{ path: 'ggml-model.gguf', size: GB }])[0].name).toBe('ggml-model');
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

describe('isSafeRepoPath', () => {
  it.each(['a.gguf', 'Q8_0/a-00001-of-00002.gguf'])('accepts %s', (p) => expect(isSafeRepoPath(p)).toBe(true));
  it.each(['', '/a', 'a/../b', './a', 'a//b', 'a\\b', 'a\x1bb', 'a\x85b', 'a/', 7])('refuses %s', (p) =>
    expect(isSafeRepoPath(p)).toBe(false),
  );
});

describe('displayText', () => {
  it('strips terminal escapes, C0 and C1 controls and newlines', () => {
    expect(displayText('a\x1b[31mb\x1b]8;;http://x\x07c\x1b]8;;\x07\x9b2Jd\x85e\nf\tg\x00h')).toBe('abcde f gh');
  });

  // A right-to-left override makes `evil` U+202E `txt.sh` show as `evilhs.txt`: a name that reads as another file.
  it('strips the bidirectional controls that reorder what follows them', () => {
    const bidi = ['\u061C', '\u200E', '\u200F', '\u202A', '\u202B', '\u202C', '\u202D', '\u202E'];
    const isolates = ['\u2066', '\u2067', '\u2068', '\u2069'];
    expect(displayText(`a${[...bidi, ...isolates].join('b')}c`)).toBe('abbbbbbbbbbbc');
    expect(displayText('evil\u202Etxt.sh')).toBe('eviltxt.sh');
    // Right-to-left letters themselves stay.
    expect(displayText('שלום.txt')).toBe('שלום.txt');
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

  it.each([
    ['html', /^Hugging Face sent an unexpected reply/],
    ['object', /^Hugging Face sent an unexpected reply/],
    ['noid', /^Hugging Face sent an unexpected reply/],
  ])('says a %s reply is unexpected', async (query, message) => {
    await expect(searchModels(query, { baseUrl: base })).rejects.toThrow(message);
  });

  it('says plainly when Hugging Face is unreachable', async () => {
    await expect(searchModels('x', { baseUrl: 'http://127.0.0.1:1' })).rejects.toThrow(/^Couldn't reach Hugging Face/);
  });
});

describe('modelDetails', () => {
  it('reads the GGUF metadata, card summary, quants and projector', async () => {
    const d = await modelDetails('ornith-ai/Ornith-1.5-35B-A3B-GGUF', { baseUrl: base });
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
    expect(q4.files[0].path).toBe('Ornith-1.5-35B-Q4_K_M.gguf');
    expect(q4.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(d.projectors.map((p) => p.path)).toEqual(['mmproj-Ornith-1.5-35B-BF16.gguf']);
  });

  it('groups a multi-shard repo and reads its base model', async () => {
    const d = await modelDetails('unsloth/Ornith-1.5-122B-GGUF', { baseUrl: base });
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
    const d = await modelDetails('ornith-ai/Ornith-1.5-9B-GGUF', { baseUrl: base });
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

  it('gives up when the body stalls after the headers', async () => {
    await expect(modelDetails('stall/body-GGUF', { baseUrl: base, timeoutMs: 200 })).rejects.toThrow(
      /^Couldn't reach Hugging Face: no answer within/,
    );
  });

  it('says a page that is not JSON, or JSON without an id, is unexpected', async () => {
    await expect(modelDetails('proxy/page-GGUF', { baseUrl: base })).rejects.toThrow(
      /^Hugging Face sent an unexpected reply/,
    );
    await expect(modelDetails('odd/shape-GGUF', { baseUrl: base })).rejects.toThrow(
      /^Hugging Face sent an unexpected reply/,
    );
  });

  it('stops reading a README that never ends', async () => {
    const d = await modelDetails('endless/readme-GGUF', { baseUrl: base, timeoutMs: 5000 });
    expect(d.summary).toBe('Short summary here.');
  });

  it('strips escapes from every string and drops unsafe file paths', async () => {
    const d = await modelDetails('evil/escape-GGUF', { baseUrl: base });
    expect(d.id).toBe('evil/escape-GGUF');
    expect(d.author).toBe('evil');
    expect(d.pipelineTag).toBe('text-generation');
    expect(d.license).toBe('mit');
    expect(d.baseModel).toBeUndefined();
    expect(d.architecture).toBe('llama');
    expect(d.parameters).toBeUndefined();
    expect(d.contextLength).toBe(4096);
    expect(d.summary).toBe('Good red link and line.');
    expect(d.quants.flatMap((q) => q.files.map((f) => f.path))).toEqual(['ok-Q4_K_M.gguf']);
  });

  it.each(['../etc/passwd', 'a/b/c', 'owner/', '/name', 'owner/..', './name', 'own er/name'])(
    'refuses %s as a model name',
    async (repo) => {
      await expect(modelDetails(repo, { baseUrl: base })).rejects.toThrow(/isn't a Hugging Face model name/);
    },
  );
});

describe('a connection closed under a request', () => {
  it('retries a GET once on a fresh connection', async () => {
    vi.stubEnv('HF_TOKEN', '');
    let calls = 0;
    const server = createServer((req, res) => {
      calls++;
      if (calls === 1) {
        req.socket.destroy();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end('[{"id":"acme/Tiny-GGUF","downloads":1,"likes":0}]');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const models = await searchModels('tiny', { baseUrl: base });
      expect(models.map((m) => m.id)).toEqual(['acme/Tiny-GGUF']);
      expect(calls).toBe(2);
    } finally {
      server.close();
    }
  });

  it('gives up with a plain message when it closes twice', async () => {
    vi.stubEnv('HF_TOKEN', '');
    const server = createServer((req) => req.socket.destroy());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await expect(searchModels('tiny', { baseUrl: base })).rejects.toThrow(/Couldn't reach Hugging Face/);
    } finally {
      server.close();
    }
  });
});
