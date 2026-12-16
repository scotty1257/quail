import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyProfile, type Config, DEFAULTS, requestCtx, routeModel } from '../src/config';
import {
  checkProfile,
  failed,
  flagValue,
  hash12,
  keepAliveValue,
  modelfileParameters,
  type OllamaProfile,
  pinnedTag,
  saveProfile,
} from '../src/models/profile';
import { FakeOpenAI } from './fake-openai';

let server: Server;
let host = '';
const state = { template: 'TEMPLATE-A', numCtx: '32768', digest: 'abc123def4567890' };

beforeAll(async () => {
  process.env.QUAIL_PROFILES_DIR = mkdtempSync(join(tmpdir(), 'quail-prof-'));
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const j = (o: unknown) => res.end(JSON.stringify(o));
      if (req.url === '/api/version') return j({ version: '0.40.16' });
      if (req.url === '/api/tags') return j({ models: [{ name: 'quail/m:32k', digest: state.digest }] });
      if (req.url === '/api/show')
        return j({
          template: state.template,
          modelfile: `FROM m\nPARAMETER num_ctx ${state.numCtx}\nPARAMETER stop "<|im_end|>"\nPARAMETER draft_num_predict 4\n`,
        });
      if (req.url === '/api/ps')
        return j({ models: [{ name: 'm', size: 100, size_vram: 100, context_length: Number(state.numCtx) }] });
      if (req.url === '/api/generate') return j({ done: true });
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const profile = (): OllamaProfile => ({
  id: 't',
  backend: 'ollama',
  model: 'quail/m:32k',
  base: 'm',
  digest: 'abc123def4567890',
  templateHash: hash12('TEMPLATE-A'),
  templateSource: 'gguf',
  numCtx: 32768,
  keepAlive: '-1',
  draft: { draft_num_predict: '4' },
  env: {},
  ollamaVersion: '0.40.16',
  createdAt: '',
});

describe('profile helpers', () => {
  it('names pinned tags and parses Modelfiles and flags', () => {
    expect(pinnedTag('ornith-1.5:9b', 131072)).toBe('quail/ornith-1.5-9b:128k');
    expect(pinnedTag('hf.co/x/y:Q4', 5000)).toBe('quail/y-Q4:5000');
    expect(modelfileParameters('PARAMETER num_ctx 8192\nPARAMETER stop "<a>"\nPARAMETER stop "<b>"\n')).toEqual({
      num_ctx: ['8192'],
      stop: ['<a>', '<b>'],
    });
    expect(flagValue(['-c', '4096', '-ctk', 'q8_0'], '-ctk', '--cache-type-k')).toBe('q8_0');
    expect(keepAliveValue('-1')).toBe(-1);
    expect(keepAliveValue('30m')).toBe('30m');
  });
});

describe('checkProfile (Ollama)', () => {
  it('passes when the server matches', async () => {
    const checks = await checkProfile(profile(), host, { deep: true });
    expect(failed(checks)).toEqual([]);
    expect(checks.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        'chat template',
        'num_ctx in Modelfile',
        'loaded context',
        'on GPU',
        'speculative draft_num_predict',
      ]),
    );
  });

  it('fails on a changed template, num_ctx or digest', async () => {
    state.template = 'TEMPLATE-B';
    state.numCtx = '8192';
    state.digest = 'ffff';
    try {
      const names = failed(await checkProfile(profile(), host, { deep: true })).map((c) => c.name);
      expect(names).toEqual(
        expect.arrayContaining(['chat template', 'num_ctx in Modelfile', 'model digest', 'loaded context']),
      );
    } finally {
      Object.assign(state, { template: 'TEMPLATE-A', numCtx: '32768', digest: 'abc123def4567890' });
    }
  });

  it('reports an unreachable server', async () => {
    const checks = await checkProfile({ ...profile(), host: 'http://127.0.0.1:9' }, host);
    expect(failed(checks)[0].name).toBe('Ollama reachable');
  });
});

describe('checkProfile (llama-server)', () => {
  const f = new FakeOpenAI('llama');
  beforeAll(() => f.start());
  afterAll(() => f.close());
  it('compares n_ctx and template with /props', async () => {
    const p = {
      id: 'l',
      backend: 'llama-server' as const,
      provider: 'llama',
      url: `${f.base}/v1`,
      model: 'x',
      nCtx: 4096,
      templateHash: hash12('{{ messages }}'),
      args: [],
      createdAt: '',
    };
    const checks = await checkProfile(p, '');
    expect(checks.find((c) => c.name === 'n_ctx')).toMatchObject({ ok: false, actual: '8192' });
    expect(checks.find((c) => c.name === 'chat template')?.ok).toBe(true);
  });
});

describe('applyProfile', () => {
  it('routes the base model to the pinned build and stops sending num_ctx for it', () => {
    saveProfile(profile());
    const c: Config = {
      ...structuredClone(DEFAULTS),
      profile: 't',
      models: { ...DEFAULTS.models, code: 'm', fast: 'm', chat: 'other' },
    };
    applyProfile(c);
    expect(c.models.code).toBe('quail/m:32k');
    expect(c.models.fast).toBe('quail/m:32k');
    expect(c.models.chat).toBe('other');
    expect(routeModel(c, 'm')).toBe('quail/m:32k');
    expect(requestCtx(c, 'quail/m:32k')).toBeUndefined();
    expect(requestCtx(c, 'other')).toBe(131072);
    expect(c.keepAlive['quail/m:32k']).toBe('-1');
  });

  it('explains a missing profile without making the config unloadable', () => {
    const c: Config = { ...structuredClone(DEFAULTS), profile: 'nope' };
    expect(() => applyProfile(c)).not.toThrow();
    expect(c.profileError).toMatch(/quail profile list/);
  });
});
