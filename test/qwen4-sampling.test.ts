import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { modelsPresetIni } from '../src/models/llamastart';
import { localSampling, qwen4ModelIds } from '../src/models/local';
import { FakeOpenAI } from './fake-openai';
import { gguf } from './gguf-builder';

const llama = new FakeOpenAI('llama');
let port = 0;
beforeAll(async () => {
  await llama.start();
  port = Number(new URL(llama.base).port);
});
afterAll(() => llama.close());
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  llama.reset();
});

/** A models folder with a Qwen4 GGUF (by its header, not its name), another model that is only named after it. */
function modelsFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'quail-models-'));
  const model = (id: string, arch: string) => {
    mkdirSync(join(dir, id));
    writeFileSync(join(dir, id, 'model.gguf'), gguf([['general.architecture', { str: arch }]]));
  };
  model('thirty-five', 'qwen4exp');
  model('qwen4-in-name-only', 'qwen35');
  return dir;
}

/** The defaults with [local] on the fake server's port and its folder at `dir`. */
function config(dir: string): Config {
  const c: Config = { ...structuredClone(DEFAULTS), grounding: 'off', checkpoints: false };
  c.local = { ...c.local, port, models: dir };
  c.providers = { ...c.providers, local: localProvider(port) };
  return c;
}

const THINKING = { temperature: 1, topP: 0.95, topK: 20, minP: 0 };
const DIRECT = { temperature: 0.7, topP: 0.8, topK: 20, minP: 0, presencePenalty: 1.5 };

describe('the recommended sampling for a Qwen4 model', () => {
  it('is found by the architecture in the GGUF header', () => {
    expect(qwen4ModelIds(modelsFolder())).toEqual(['thirty-five']);
  });

  it('differs with thinking, and is absent for every other model', () => {
    const c = config(modelsFolder());
    expect(localSampling(c, 'local/thirty-five', true)).toEqual(THINKING);
    expect(localSampling(c, 'local/thirty-five', false)).toEqual(DIRECT);
    expect(localSampling(c, 'local/qwen4-in-name-only', true)).toBeUndefined();
    expect(localSampling(c, 'local/not-there', true)).toBeUndefined();
    expect(localSampling(c, 'openrouter/qwen/qwen4-35b-a3b', true)).toBeUndefined();
  });

  it("is not applied to a llama-server that is the user's own, not quail's", () => {
    const c = config(modelsFolder());
    c.providers.local = { kind: 'llama-server', baseUrl: 'http://127.0.0.1:9999/v1' };
    expect(localSampling(c, 'local/thirty-five', true)).toBeUndefined();
  });
});

describe('the models preset for a Qwen4 model', () => {
  it('reads the per-layer embeddings from disk on demand and defaults to the thinking-mode sampling', () => {
    expect(modelsPresetIni({ flashAttn: false, mtpIds: ['q4'], noFlashAttnIds: [], qwen4Ids: ['q4', 'a=b'] })).toBe(
      [
        '[q4]',
        'spec-type = draft-mtp',
        'load-mode = mmap',
        'lazy-mode = on',
        'override-tensor = per_layer_token_embd=CPU',
        'ubatch-size = 2048',
        'temp = 1.0',
        'top-p = 0.95',
        'top-k = 20',
        'min-p = 0.0',
        '',
      ].join('\n'),
    );
  });
});

describe('a turn on a Qwen4 model', () => {
  /** The sampler fields of the last chat request the fake server saw. */
  const sent = () => {
    const b = llama.requests.at(-1) as Record<string, unknown>;
    return {
      temperature: b.temperature,
      top_p: b.top_p,
      top_k: b.top_k,
      min_p: b.min_p,
      presence_penalty: b.presence_penalty,
    };
  };

  async function turn(model: string, think: boolean) {
    const { createSession } = await import('../src/modes');
    const c = config(modelsFolder());
    setProviders(c.providers);
    const s = createSession({ config: c, mode: 'code', cwd: mkdtempSync(join(tmpdir(), 'quail-proj-')), model });
    s.think = think;
    llama.script = [{ content: 'done' }];
    for await (const _ of s.run('hi', { signal: new AbortController().signal, approve: async () => 'yes' }));
    return sent();
  }

  it('sends the thinking-mode sampling when it thinks, not the temperature of the mode', async () => {
    expect(await turn('local/thirty-five', true)).toEqual({
      temperature: 1,
      top_p: 0.95,
      top_k: 20,
      min_p: 0,
      presence_penalty: undefined,
    });
  });

  it('sends the non-thinking sampling, with its presence penalty, when it answers directly', async () => {
    expect(await turn('local/thirty-five', false)).toEqual({
      temperature: 0.7,
      top_p: 0.8,
      top_k: 20,
      min_p: 0,
      presence_penalty: 1.5,
    });
  });

  it('leaves another model on the temperature of its mode and the server defaults', async () => {
    expect(await turn('local/qwen4-in-name-only', true)).toEqual({
      temperature: DEFAULTS.temperature.code,
      top_p: undefined,
      top_k: undefined,
      min_p: undefined,
      presence_penalty: undefined,
    });
  });
});
