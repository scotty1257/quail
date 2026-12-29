import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { CONFIG_TEMPLATE, type Config, DEFAULTS, numCtx, readConfig, type SamplingKey } from '../src/config';
import { removeTomlKey } from '../src/config/edit';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { chatStream } from '../src/llm/client';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { ggufContextLength, ggufSampling } from '../src/models/gguf';
import { ensureLlamaServer, writeModelsPreset } from '../src/models/llamastart';
import {
  parseTuneInput,
  reloadTuned,
  requestSampling,
  saveTune,
  type TuneKey,
  tuneMarkdown,
  tuneView,
  untunable,
} from '../src/models/tune';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { type GgufValue, gguf } from './gguf-builder';

/** /tune: each local model's own sampling and load values, from config.toml to the request and the models preset. */

const llama = new FakeOpenAI('llama');
const ollama = new FakeOllama();
let port = 0;
let dir: string;
let models: string;
let configFile: string;

beforeAll(async () => {
  await llama.start();
  await ollama.start();
  port = Number(new URL(llama.base).port);
});
afterAll(async () => {
  llama.close();
  await ollama.close();
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'quail-tune-'));
  models = join(dir, 'models');
  mkdirSync(models);
  configFile = join(dir, 'config.toml');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
  vi.stubEnv('OLLAMA_HOST', '');
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  llama.reset();
  llama.routerModels = undefined;
  llama.singleModel = undefined;
  ollama.requests = [];
  vi.unstubAllEnvs();
});

/** Put a model with these header keys in the folder; `local/<id>` names it. */
function model(id: string, ...kvs: [string, GgufValue][]): void {
  mkdirSync(join(models, id));
  writeFileSync(join(models, id, 'model.gguf'), gguf(kvs));
}

/** A model whose maker suggests a temperature of 1, top-p 0.95 and top-k 64, trained for `context` tokens. */
const suggesting = (id: string, context = 262_144) =>
  model(
    id,
    ['general.architecture', { str: 'gemma4' }],
    ['general.sampling.temp', { f32: 1 }],
    ['general.sampling.top_p', { f32: 0.95 }],
    ['general.sampling.top_k', { i32: 64 }],
    ['gemma4.context_length', { u32: context }],
  );

/** The defaults with `[local]` on the fake server's port and its folder at `models`, and a server of its own, muse. */
function config(over: (c: Config) => void = () => {}): Config {
  const c: Config = { ...structuredClone(DEFAULTS), host: ollama.host, grounding: 'off', checkpoints: false };
  c.local = { ...c.local, port, models };
  c.providers = {
    ...c.providers,
    local: localProvider(port),
    muse: { kind: 'llama-server', baseUrl: `${llama.base}/v1` },
    mlx: { baseUrl: `${llama.base}/v1` },
  };
  over(c);
  setProviders(c.providers);
  return c;
}

const QWEN4: [string, GgufValue] = ['general.architecture', { str: 'qwen4exp' }];
const THINKING = { temperature: 1, topP: 0.95, topK: 20, minP: 0 };
const DIRECT = { temperature: 0.7, topP: 0.8, topK: 20, minP: 0, presencePenalty: 1.5 };

/** Every value set for `id`, each a number that is not a default. */
const ALL_SET: Record<SamplingKey, number> = {
  temperature: 0,
  topP: 0.9,
  topK: 0,
  minP: 0.02,
  presencePenalty: -0.5,
  repeatPenalty: 1.1,
};
function setAll(c: Config, id: string): void {
  for (const [key, value] of Object.entries(ALL_SET)) c.tune[key as SamplingKey][id] = value;
}

describe('the sampling of a request', () => {
  it("is today's when nothing is set: the mode's temperature, or Qwen4's recommendation", () => {
    model('plain', ['general.architecture', { str: 'llama' }]);
    model('q4', QWEN4);
    const c = config();
    expect(requestSampling(c, 'local/plain', 'code', true)).toEqual({ temperature: 0.2 });
    expect(requestSampling(c, 'gemma:4b', 'chat', false)).toEqual({ temperature: 0.7 });
    expect(requestSampling(c, 'local/q4', 'code', true)).toEqual(THINKING);
    expect(requestSampling(c, 'local/q4', 'code', false)).toEqual(DIRECT);
  });

  it('takes 0 as a value, in every mode', () => {
    const c = config((c) => {
      c.tune.temperature['local/a'] = 0;
      c.tune.topK['local/a'] = 0;
    });
    expect(requestSampling(c, 'local/a', 'code', true)).toEqual({ temperature: 0, topK: 0 });
    expect(requestSampling(c, 'local/a', 'chat', false)).toEqual({ temperature: 0, topK: 0 });
    expect(requestSampling(c, 'local/b', 'code', true)).toEqual({ temperature: 0.2 });
  });

  it('replaces one value of a Qwen4 model, thinking or not, and leaves the rest', () => {
    model('q4', QWEN4);
    const c = config((c) => {
      c.tune.topP['local/q4'] = 0.5;
    });
    expect(requestSampling(c, 'local/q4', 'code', true)).toEqual({ ...THINKING, topP: 0.5 });
    expect(requestSampling(c, 'local/q4', 'code', false)).toEqual({ ...DIRECT, topP: 0.5 });
  });

  it('never sends a value outside the limits, nor one for a hosted model', () => {
    const c = config((c) => {
      c.tune.temperature['local/a'] = 9;
      c.tune.topK['local/a'] = 2.5;
      c.tune.minP['local/a'] = Number.NaN;
      c.tune.topP['local/a'] = '0.5' as unknown as number;
      c.tune.topK['openrouter/x/y'] = 5;
    });
    expect(requestSampling(c, 'local/a', 'code', true)).toEqual({ temperature: 0.2 });
    expect(requestSampling(c, 'openrouter/x/y', 'code', true)).toEqual({ temperature: 0.2 });
    // A name every object has is no value.
    expect(requestSampling(c, 'constructor', 'code', true)).toEqual({ temperature: 0.2 });
  });
});

describe('a turn', () => {
  async function session(c: Config, name: string): Promise<{ s: Session; turn: () => Promise<void> }> {
    const { createSession } = await import('../src/modes');
    const s = createSession({ config: c, mode: 'code', cwd: mkdtempSync(join(tmpdir(), 'quail-proj-')), model: name });
    const turn = async () => {
      llama.script = [{ content: 'done' }];
      ollama.script = [{ content: 'done' }];
      for await (const _ of s.run('hi', { signal: new AbortController().signal, approve: async () => 'yes' }));
    };
    return { s, turn };
  }

  it('sends the values set, from the next request on, with the system prompt and the tools as they were', async () => {
    model('a', ['general.architecture', { str: 'llama' }]);
    const c = config();
    const { turn } = await session(c, 'local/a');
    await turn();
    setAll(c, 'local/a');
    await turn();
    const [before, after] = llama.requests as { messages: { role: string }[]; tools: unknown }[];
    expect(before).toMatchObject({ temperature: 0.2 });
    for (const field of ['top_p', 'top_k', 'min_p', 'presence_penalty', 'repeat_penalty'])
      expect(before).not.toHaveProperty(field);
    expect(after).toMatchObject({
      temperature: 0,
      top_p: 0.9,
      top_k: 0,
      min_p: 0.02,
      presence_penalty: -0.5,
      repeat_penalty: 1.1,
    });
    expect(JSON.stringify(after.messages[0])).toBe(JSON.stringify(before.messages[0]));
    expect(before.messages[0].role).toBe('system');
    expect(JSON.stringify(after.tools)).toBe(JSON.stringify(before.tools));
  });

  it("sends them in Ollama's options", async () => {
    const c = config((c) => setAll(c, 'gemma:4b'));
    const { turn } = await session(c, 'gemma:4b');
    await turn();
    expect(ollama.requests.at(-1)?.options).toMatchObject({
      temperature: 0,
      top_p: 0.9,
      top_k: 0,
      min_p: 0.02,
      presence_penalty: -0.5,
      repeat_penalty: 1.1,
    });
  });
});

describe('the live bench', () => {
  it("runs at temperature 0 whatever is set for the model, and with the owner's other values", async () => {
    model('a', ['general.architecture', { str: 'llama' }]);
    const c = config((c) => {
      c.tune.temperature['local/a'] = 0.9;
      c.tune.topK['local/a'] = 7;
    });
    llama.script = [{ content: 'done' }];
    const { runLive } = await import('../src/bench/live');
    await runLive(c, [{ id: 't', prompt: 'hi', check: () => true } as never], { model: 'local/a' });
    expect(llama.requests[0]).toMatchObject({ temperature: 0, top_k: 7 });
    expect(c.tune.temperature['local/a']).toBe(0.9);
  });
});

describe('saveTune', () => {
  it.each([
    ['local/qwen3.8-27b', 'temperature', 'temperature'],
    ['muse/muse', 'topP', 'topP'],
    ['gemma:4b', 'minP', 'minP'],
  ] as const)('writes %s to config.toml, reads it back, and resets it', (name, key, table) => {
    suggesting('qwen3.8-27b');
    const c = config();
    saveTune(configFile, c, name, key, 0.4);
    expect(c.tune[table][name]).toBe(0.4);
    const read = readConfig(configFile);
    expect(read.tune[table]).toEqual({ [name]: 0.4 });
    expect(read.configIssues).toBeUndefined();
    saveTune(configFile, c, name, key, undefined);
    expect(c.tune[table]).toEqual({});
    expect(readConfig(configFile).tune[table]).toEqual({});
  });

  it('saves 0, and the load values by the id in the folder', () => {
    suggesting('qwen3.8-27b');
    const c = config();
    saveTune(configFile, c, 'local/qwen3.8-27b', 'temperature', 0);
    saveTune(configFile, c, 'local/qwen3.8-27b', 'ctxSize', 65_536);
    saveTune(configFile, c, 'local/qwen3.8-27b', 'batchSize', 1024);
    expect(parse(readFileSync(configFile, 'utf8'))).toEqual({
      tune: { temperature: { 'local/qwen3.8-27b': 0 } },
      local: { ctxSize: { 'qwen3.8-27b': 65_536 }, batchSize: { 'qwen3.8-27b': 1024 } },
    });
    const read = readConfig(configFile);
    expect(read.local).toMatchObject({ ctxSize: { 'qwen3.8-27b': 65_536 }, batchSize: { 'qwen3.8-27b': 1024 } });
    expect(c.local.ctxSize).toEqual({ 'qwen3.8-27b': 65_536 });
  });

  it('takes out only its own line on a reset, and a reset of nothing changes nothing', () => {
    suggesting('a');
    const text = [
      '# mine',
      '[tune.temperature]  # by model',
      '"local/a" = 0.8  # warm',
      '# the other one',
      '"local/b" = 0.1',
      '',
      '[ui]',
      'mouse = true',
      '',
    ].join('\n');
    writeFileSync(configFile, text);
    const c = config();
    c.tune.temperature = { 'local/a': 0.8, 'local/b': 0.1 };
    saveTune(configFile, c, 'local/a', 'temperature', undefined);
    const without = text.replace('"local/a" = 0.8  # warm\n', '');
    expect(readFileSync(configFile, 'utf8')).toBe(without);
    expect(c.tune.temperature).toEqual({ 'local/b': 0.1 });
    saveTune(configFile, c, 'local/a', 'temperature', undefined);
    expect(readFileSync(configFile, 'utf8')).toBe(without);
  });

  it('makes no config.toml to reset a value in', () => {
    saveTune(configFile, config(), 'gemma:4b', 'topK', undefined);
    expect(existsSync(configFile)).toBe(false);
  });

  it.each<[TuneKey, number, string]>([
    ['temperature', 2.1, 'Use a number from 0 to 2.'],
    ['temperature', Number.NaN, 'Use a number from 0 to 2.'],
    ['temperature', Number.POSITIVE_INFINITY, 'Use a number from 0 to 2.'],
    ['topP', -0.1, 'Use a number from 0 to 1.'],
    ['topK', 1.5, 'Use a whole number from 0 to 1000.'],
    ['minP', 2, 'Use a number from 0 to 1.'],
    ['presencePenalty', -3, 'Use a number from -2 to 2.'],
    ['repeatPenalty', 0.4, 'Use a number from 0.5 to 2.'],
    ['ctxSize', 4096, 'Use a whole number from 8192 to 100000.'],
    ['ctxSize', 100_001, 'Use a whole number from 8192 to 100000.'],
    ['batchSize', 32, 'Use a whole number from 64 to 2048.'],
  ])('refuses %s %d, with the file and the config as they were', (key, value, message) => {
    suggesting('a', 100_000);
    writeFileSync(configFile, '# mine\n');
    const c = config();
    const before = structuredClone({ tune: c.tune, local: c.local });
    expect(() => saveTune(configFile, c, 'local/a', key, value)).toThrow(new Error(message));
    expect(readFileSync(configFile, 'utf8')).toBe('# mine\n');
    expect({ tune: c.tune, local: c.local }).toEqual(before);
  });

  it('refuses a hosted model, and a load value for a model quail does not load', () => {
    const c = config();
    expect(() => saveTune(configFile, c, 'openrouter/x/y', 'temperature', 1)).toThrow(/hosted/);
    expect(() => saveTune(configFile, c, 'muse/muse', 'ctxSize', 65_536)).toThrow(/server of its own/);
    expect(() => saveTune(configFile, c, 'gemma:4b', 'batchSize', 512)).toThrow(/Ollama/);
    expect(existsSync(configFile)).toBe(false);
  });

  it('keeps the value it had when the file can not be written safely', () => {
    const text = '[tune]\ntemperature = { "gemma:4b" = 0.5 }\n';
    writeFileSync(configFile, text);
    const c = config((c) => {
      c.tune.temperature['gemma:4b'] = 0.5;
    });
    expect(() => saveTune(configFile, c, 'gemma:4b', 'temperature', 1)).toThrow(/by hand/);
    expect(() => saveTune(configFile, c, 'gemma:4b', 'temperature', undefined)).toThrow(/by hand/);
    expect(readFileSync(configFile, 'utf8')).toBe(text);
    expect(c.tune.temperature['gemma:4b']).toBe(0.5);
  });
});

describe('removeTomlKey', () => {
  it('takes out one line of one table', () => {
    const text = '[a]\nx = 1\n\n[b.c]\nx = 2 # note\n"y.z" = 3\n';
    expect(removeTomlKey(text, 'b.c', 'x')).toBe('[a]\nx = 1\n\n[b.c]\n"y.z" = 3\n');
    expect(removeTomlKey(text, 'b.c', 'y.z')).toBe('[a]\nx = 1\n\n[b.c]\nx = 2 # note\n');
  });

  it('leaves a text without the key as it is, a commented one included', () => {
    for (const text of ['', '[a]\n# x = 1\n', 'x = 1\n']) expect(removeTomlKey(text, 'a', 'x')).toBe(text);
  });

  it.each([
    ['an inline table', 'a = { x = 1 }\n', /by hand/],
    ['a dotted key', '[t]\na.x = 1\n', /by hand/],
    ['a value over several lines', '[a]\nx = """\none\n"""\n', /by hand/],
    ['a file that is not TOML', '[a\nx = 1\n', /can't be changed/],
  ])('throws on %s', (what, text, message) => {
    expect(() => removeTomlKey(text, what === 'a dotted key' ? 't.a' : 'a', 'x')).toThrow(message);
  });
});

describe('the config check', () => {
  it('drops a value that is no number inside the limits, and says so for each', () => {
    writeFileSync(
      configFile,
      [
        '[tune.temperature]',
        '"local/a" = "hot"',
        '"local/b" = -1',
        '"local/c" = nan',
        '"local/d" = 0',
        '[tune.topK]',
        '"local/a" = 2.5',
        '[local.ctxSize]',
        'a = 0',
        'b = 65536',
        '[local.batchSize]',
        'a = 4096',
      ].join('\n'),
    );
    const c = readConfig(configFile);
    expect(c.tune.temperature).toEqual({ 'local/d': 0 });
    expect(c.tune.topK).toEqual({});
    expect(c.local.ctxSize).toEqual({ b: 65_536 });
    expect(c.local.batchSize).toEqual({});
    const temperature = 'should be a number from 0 to 2; ignored, so that model keeps its usual value';
    const message = (wanted: string) =>
      `should be a whole number from ${wanted}; ignored, so that model keeps its usual value`;
    expect(c.configIssues).toEqual([
      { path: 'tune.temperature.local/a', message: temperature },
      { path: 'tune.temperature.local/b', message: temperature },
      { path: 'tune.temperature.local/c', message: temperature },
      { path: 'tune.topK.local/a', message: message('0 to 1000') },
      { path: 'local.ctxSize.a', message: message('8192 to 1048576') },
      { path: 'local.batchSize.a', message: message('64 to 2048') },
    ]);
  });

  it('takes every example of the template as it stands', () => {
    const text = CONFIG_TEMPLATE.replace(/(?<=\n\[(?:tune|local)\.\w+\].*\n)# /g, '');
    writeFileSync(configFile, text);
    const c = readConfig(configFile);
    expect(c.configIssues).toBeUndefined();
    for (const [key, values] of Object.entries(c.tune)) expect(Object.keys(values), key).toHaveLength(1);
    expect(c.local).toMatchObject({ ctxSize: { 'ornith-35b-gguf': 65_536 }, batchSize: { 'ornith-35b-gguf': 1024 } });
  });

  it('knows no other table under [tune]', () => {
    writeFileSync(configFile, '[tune.topp]\n"local/a" = 0.5\n');
    expect(readConfig(configFile).configIssues?.[0].message).toContain('did you mean `tune.topP`');
  });
});

describe('the models preset', () => {
  const preset = (c: Config) => {
    const path = writeModelsPreset(c.local);
    return path ? readFileSync(path, 'utf8') : undefined;
  };

  it("puts the load values in the model's section, in place of the ones quail gives its kind", () => {
    model('plain', ['general.architecture', { str: 'llama' }]);
    model('loop', ['general.architecture', { str: 'inkling2_loop' }]);
    model('q4', QWEN4);
    const c = config((c) => {
      c.local.ctxSize = { plain: 32_768, loop: 98_304 };
      c.local.batchSize = { q4: 1024 };
    });
    expect(preset(c)).toBe(
      [
        '[*]\nflash-attn = on\nctx-size = 131072\n',
        '[loop]\nflash-attn = off\nctx-size = 98304\n',
        [
          '[q4]',
          'load-mode = mmap',
          'lazy-mode = on',
          'override-tensor = per_layer_token_embd=CPU',
          'ubatch-size = 1024',
          'temp = 1.0',
          'top-p = 0.95',
          'top-k = 20',
          'min-p = 0.0',
          '',
        ].join('\n'),
        '[plain]\nctx-size = 32768\n',
      ].join('\n'),
    );
  });

  it('has no word about a model whose id an INI can not hold, one not in the folder, or a value outside the limits', () => {
    model('a=b', ['general.architecture', { str: 'llama' }]);
    model('c', ['general.architecture', { str: 'llama' }]);
    const c = config((c) => {
      c.local.ctxSize = { 'a=b': 32_768, gone: 32_768, c: 1 };
      c.local.batchSize = { 'a=b': 1024, c: '512\nmodel = /etc/passwd' as unknown as number };
    });
    expect(preset(c)).toBe('[*]\nflash-attn = on\nctx-size = 131072\n');
  });

  it('keeps a window to what the model was trained for, and numCtx says the same', () => {
    suggesting('a', 40_000);
    const c = config((c) => {
      c.local.ctxSize = { a: 65_536 };
    });
    expect(preset(c)).toContain('[a]\nctx-size = 40000\n');
    expect(numCtx(c, 'local/a')).toBe(40_000);
  });

  it('leaves a value out when [local] args choose it, and the row says so', async () => {
    suggesting('a');
    const c = config((c) => {
      c.local.args = [...c.local.args, '-c', '32768', '--ubatch-size=256'];
      c.local.ctxSize = { a: 65_536 };
      c.local.batchSize = { a: 1024 };
    });
    expect(preset(c)).toBe('[*]\nflash-attn = on\n');
    expect(numCtx(c, 'local/a')).toBe(DEFAULTS.context.default);
    const rows = (await tuneView(c, 'local/a', 'code')).rows.filter((r) => r.group === 'Loading');
    expect(rows.map((r) => [r.now, r.locked])).toEqual([
      ['32768', 'Set by -c in [local] args. Take it out there to change it here.'],
      ['256', 'Set by --ubatch-size in [local] args. Take it out there to change it here.'],
    ]);
    expect(() => saveTune(configFile, c, 'local/a', 'ctxSize', 65_536)).toThrow(/Set by -c/);
  });

  it('empties the file when nothing is left to set, since a running server reads it again', () => {
    suggesting('a');
    const c = config((c) => {
      c.local.args = ['-fa', 'on', '-c', '32768'];
      c.local.batchSize = { a: 1024 };
    });
    const path = writeModelsPreset(c.local)!;
    expect(readFileSync(path, 'utf8')).toBe('[a]\nubatch-size = 1024\n');
    c.local.batchSize = {};
    expect(writeModelsPreset(c.local)).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe('');
  });

  it('gives quail the window the server has', () => {
    suggesting('a');
    const c = config((c) => {
      c.local.ctxSize = { a: 65_536 };
    });
    expect(numCtx(c, 'local/a')).toBe(65_536);
    expect(numCtx(c, 'local/other')).toBe(131_072);
    // The server's own window wins over a [context] entry, which only tells quail what to expect.
    c.context['local/a'] = 131_072;
    expect(numCtx(c, 'local/a')).toBe(65_536);
  });

  it('is what every start of the server gets', async () => {
    suggesting('a');
    const c = config((c) => {
      c.local.ctxSize = { a: 65_536 };
    });
    c.local.port = 1;
    const args: string[] = [];
    const spawn = (_bin: string, argv: string[]) => {
      args.push(...argv);
      throw new Error('not started');
    };
    await expect(ensureLlamaServer(c.local, { findBin: () => '/x/llama-server', spawn })).rejects.toThrow(
      'not started',
    );
    expect(readFileSync(args[args.indexOf('--models-preset') + 1], 'utf8')).toContain('[a]\nctx-size = 65536\n');
  });
});

describe('what a GGUF says of itself', () => {
  const file = (...kvs: [string, GgufValue][]) => {
    const path = join(dir, 'm.gguf');
    writeFileSync(path, gguf(kvs));
    return path;
  };

  it("reads the maker's sampling, a float32 as the number it was written as", () => {
    const path = file(
      ['general.sampling.top_k', { i32: 64 }],
      ['general.sampling.top_p', { f32: 0.95 }],
      ['tokenizer.ggml.tokens', { strings: Array.from({ length: 20_000 }, (_, i) => `token-${i}`) }],
      ['general.sampling.min_p', { f32: 0.01 }],
      ['general.sampling.temp', { f32: 0.6 }],
      ['general.sampling.penalty_repeat', { f32: 1.05 }],
    );
    expect(ggufSampling(path)).toEqual({ temperature: 0.6, topP: 0.95, topK: 64, minP: 0.01, repeatPenalty: 1.05 });
  });

  it('is empty for a file without the keys, one with text or no number in them, and no file', () => {
    expect(ggufSampling(file(['general.architecture', { str: 'llama' }]))).toEqual({});
    const odd = file(['general.sampling.temp', { str: '0.6' }], ['general.sampling.top_p', { f32: Number.NaN }]);
    expect(ggufSampling(odd)).toEqual({});
    expect(ggufSampling(join(dir, 'missing.gguf'))).toEqual({});
  });

  it('reads the length the model was trained for', () => {
    const llama = ['general.architecture', { str: 'llama' }] as [string, GgufValue];
    expect(ggufContextLength(file(llama, ['llama.context_length', { u32: 32_768 }]))).toBe(32_768);
    expect(ggufContextLength(file(llama, ['clip.context_length', { u32: 77 }]))).toBeUndefined();
    expect(ggufContextLength(file(llama, ['llama.context_length', { u32: 0 }]))).toBeUndefined();
    expect(ggufContextLength(join(dir, 'missing.gguf'))).toBeUndefined();
  });
});

describe('tuneView', () => {
  const row = async (c: Config, name: string, key: TuneKey) =>
    (await tuneView(c, name, 'code')).rows.find((r) => r.key === key);

  it("shows what applies now beside what the maker suggests, for a model on quail's own server", async () => {
    suggesting('gemma-4-26b-a4b-it');
    const v = await tuneView(config(), 'local/gemma-4-26b-a4b-it', 'code');
    expect(v).toMatchObject({ model: 'local/gemma-4-26b-a4b-it', name: 'gemma-4-26b-a4b-it', reload: false });
    expect(v.rows.map((r) => [r.group, r.label, r.now, r.maker?.text])).toEqual([
      ['Answering', 'Temperature', '0.2 in code mode', '1'],
      ['Answering', 'Top-p', '0.95', '0.95'],
      ['Answering', 'Top-k', '64', '64'],
      ['Answering', 'Min-p', '0.05', undefined],
      ['Answering', 'Presence penalty', '0', undefined],
      ['Answering', 'Repeat penalty', '1', undefined],
      ['Loading', 'Context window', '131072', undefined],
      ['Loading', 'Prompt batch size', '512', undefined],
    ]);
    expect(v.rows[0].maker?.value).toBe(1);
    expect(v.rows.every((r) => r.value === undefined && r.locked === undefined && r.help)).toBe(true);
    expect(v.rows.find((r) => r.key === 'ctxSize')).toMatchObject({ min: 8192, max: 262_144, integer: true });
    expect(v.rows.find((r) => r.key === 'topK')).toMatchObject({ min: 0, max: 1000, integer: true });
  });

  it('shows the values set, 0 included', async () => {
    suggesting('a');
    const c = config((c) => {
      setAll(c, 'local/a');
      c.local.ctxSize.a = 65_536;
    });
    const { rows } = await tuneView(c, 'local/a', 'code');
    expect(rows.map((r) => [r.value, r.now])).toEqual([
      ...Object.values(ALL_SET).map((v) => [v, String(v)]),
      [65_536, '65536'],
      [undefined, '512'],
    ]);
  });

  it('says how a Qwen4 model differs with thinking, and gives m nothing to set', async () => {
    model('q4', QWEN4);
    const { rows } = await tuneView(config(), 'local/q4', 'code');
    expect(rows.map((r) => [r.key, r.now, r.maker])).toEqual([
      ['temperature', '1 thinking, 0.7 direct', { text: '1 thinking, 0.7 direct' }],
      ['topP', '0.95 thinking, 0.8 direct', { text: '0.95 thinking, 0.8 direct' }],
      ['topK', '20', { text: '20' }],
      ['minP', '0', { text: '0' }],
      ['presencePenalty', '0 thinking, 1.5 direct', { text: '0 thinking, 1.5 direct' }],
      ['repeatPenalty', '1', undefined],
      ['ctxSize', '131072', undefined],
      ['batchSize', '2048', undefined],
    ]);
  });

  it('offers no maker value the limits refuse, though the server uses it', async () => {
    model('hot', ['general.sampling.temp', { f32: 5 }], ['general.sampling.top_k', { i32: -1 }]);
    expect(await row(config(), 'local/hot', 'temperature')).not.toHaveProperty('maker');
    expect(await row(config(), 'local/hot', 'topK')).toMatchObject({ now: '-1' });
    expect(await row(config(), 'local/hot', 'topK')).not.toHaveProperty('maker');
  });

  it('shows a sampling flag of [local] args, which wins over the maker', async () => {
    suggesting('a');
    const c = config((c) => {
      c.local.args = [...c.local.args, '--top-k', '30'];
    });
    expect(await row(c, 'local/a', 'topK')).toMatchObject({ now: '30', maker: { text: '64', value: 64 } });
    // For a value Qwen4's recommendation leaves out when it thinks, the server's flag fills in.
    model('q4', QWEN4);
    c.local.args.push('--presence-penalty=0.3');
    expect(await row(c, 'local/q4', 'presencePenalty')).toMatchObject({
      now: '0.3 thinking, 1.5 direct',
      maker: { text: '0 thinking, 1.5 direct' },
    });
  });

  it.each(['muse/muse', 'mlx/m', 'gemma:4b'])('has the answering rows only for %s', async (name) => {
    const v = await tuneView(
      config((c) => {
        c.tune.topP[name] = 0.5;
      }),
      name,
      'chat',
    );
    expect(v.reload).toBe(false);
    expect(v.rows.map((r) => r.now)).toEqual(['0.7 in chat mode', '0.5', ...Array(4).fill("the server's own")]);
    expect(v.rows.every((r) => r.group === 'Answering' && !r.maker)).toBe(true);
  });

  it('takes no window above the limit of config.toml, whatever the model was trained for', async () => {
    suggesting('a', 10_485_760);
    const row = (await tuneView(config(), 'local/a', 'code')).rows.find((r) => r.key === 'ctxSize')!;
    expect(row.max).toBe(1_048_576);
  });

  it('locks the load rows of a model quail can not name in the preset, or trained for too little', async () => {
    model('a=b', ['general.architecture', { str: 'llama' }]);
    model('tiny', ['general.architecture', { str: 'llama' }], ['llama.context_length', { u32: 2048 }]);
    expect((await row(config(), 'local/a=b', 'ctxSize'))?.locked).toMatch(/Rename/);
    expect((await row(config(), 'local/a=b', 'batchSize'))?.locked).toMatch(/Rename/);
    expect((await row(config(), 'local/tiny', 'ctxSize'))?.locked).toMatch(/2048 tokens/);
    expect((await row(config(), 'local/tiny', 'batchSize'))?.locked).toBeUndefined();
  });

  describe('beside the running server', () => {
    const running = (status: string, flags: string[]) => {
      llama.routerModels = [{ id: 'a', status, flags }];
    };
    const tuned = () => {
      suggesting('a');
      return config((c) => {
        c.local.ctxSize = { a: 65_536 };
      });
    };

    it('asks for a reload when the loaded model has other values than the saved ones', async () => {
      const c = tuned();
      running('loaded', ['--ctx-size', '131072']);
      const v = await tuneView(c, 'local/a', 'code');
      expect(v.reload).toBe(true);
      expect(v.rows.find((r) => r.key === 'ctxSize')).toMatchObject({ value: 65_536, now: '65536 after a reload' });
      // A value taken back is one too: the model still runs with it.
      c.local.ctxSize = {};
      running('loaded', ['--ctx-size', '131072', '--ubatch-size', '1024']);
      expect((await tuneView(c, 'local/a', 'code')).reload).toBe(true);
    });

    it('asks for one for a model that is not loaded too: the server would load it with the old values', async () => {
      const c = tuned();
      for (const status of ['unloaded', 'loading']) {
        running(status, ['--ctx-size', '131072']);
        const v = await tuneView(c, 'local/a', 'code');
        expect(v.reload, status).toBe(true);
        expect(v.rows.find((r) => r.key === 'ctxSize')?.now, status).toBe('65536 after a reload');
      }
    });

    it('asks for none when they are the same, or nothing is set', async () => {
      const c = tuned();
      for (const status of ['loaded', 'unloaded']) {
        running(status, ['--ctx-size', '65536']);
        expect((await tuneView(c, 'local/a', 'code')).reload, status).toBe(false);
      }
      c.local.ctxSize = {};
      for (const flags of [['--ctx-size', '131072'], []]) {
        running('loaded', flags);
        expect((await tuneView(c, 'local/a', 'code')).reload).toBe(false);
      }
    });

    it('gives a server that does not answer a second, and shows the rows without it', async () => {
      const c = tuned();
      c.local.port = 1;
      c.providers.local = localProvider(1);
      expect((await tuneView(c, 'local/a', 'code')).rows).toHaveLength(8);
    });
  });
});

describe('parseTuneInput', () => {
  const rowOf = async (key: TuneKey) => {
    if (!existsSync(join(models, 'a'))) suggesting('a');
    return (await tuneView(config(), 'local/a', 'code')).rows.find((r) => r.key === key)!;
  };

  it('takes a number inside the limits', async () => {
    expect(parseTuneInput(await rowOf('temperature'), ' 0.8 ')).toEqual({ ok: true, value: 0.8 });
    expect(parseTuneInput(await rowOf('temperature'), '0')).toEqual({ ok: true, value: 0 });
    expect(parseTuneInput(await rowOf('ctxSize'), '65536')).toEqual({ ok: true, value: 65_536 });
  });

  it('says what fits for anything else', async () => {
    const refused = { ok: false, error: 'Use a number from 0 to 2.' };
    for (const text of ['', ' ', 'hot', '2.5', '-1', 'NaN', 'Infinity', '1e999'])
      expect(parseTuneInput(await rowOf('temperature'), text), text).toEqual(refused);
    const window = { ok: false, error: 'Use a whole number from 8192 to 262144.' };
    for (const text of ['8000', '262145', '9000.5'])
      expect(parseTuneInput(await rowOf('ctxSize'), text)).toEqual(window);
  });

  it('takes nothing for a row that can not change', async () => {
    expect(parseTuneInput({ ...(await rowOf('ctxSize')), locked: 'Why.' }, '65536')).toEqual({
      ok: false,
      error: 'Why.',
    });
  });
});

describe('reloadTuned', () => {
  const tuned = () => {
    suggesting('a');
    return config((c) => {
      c.local.ctxSize = { a: 65_536 };
      c.local.batchSize = { a: 1024 };
    });
  };
  const presetFile = () => join(dir, 'data', 'llama-models.ini');

  it('has the router read the new preset, and loads the model again', async () => {
    const c = tuned();
    llama.routerModels = [{ id: 'a', status: 'loaded', flags: ['--flash-attn', 'on', '--ctx-size', '131072'] }];
    llama.presetFile = presetFile();
    expect((await tuneView(c, 'local/a', 'code')).reload).toBe(true);
    expect(await reloadTuned(c, 'local/a')).toBe('a is loading with the new values.');
    expect(llama.reloads).toBe(1);
    expect(llama.loads).toEqual(['a']);
    expect(readFileSync(presetFile(), 'utf8')).toContain('[a]\nctx-size = 65536\nubatch-size = 1024\n');
    await vi.waitFor(() => expect(llama.routerModels?.[0].status).toBe('loaded'));
    expect((await tuneView(c, 'local/a', 'code')).reload).toBe(false);
  });

  it('leaves a model that was not loaded for the next message', async () => {
    const c = tuned();
    llama.routerModels = [
      { id: 'a', status: 'unloaded', flags: ['--ctx-size', '131072'] },
      { id: 'b', status: 'loaded', flags: ['--flash-attn', 'on', '--ctx-size', '131072'] },
    ];
    llama.presetFile = presetFile();
    expect(await reloadTuned(c, 'local/a')).toBe('a loads with the new values at your next message.');
    expect(llama.loads).toEqual([]);
    expect(llama.routerModels[0].flags).toContain('65536');
    expect(llama.routerModels[1].status).toBe('loaded');
  });

  it('says so when the server does not take them, since it is not the one quail started', async () => {
    const c = tuned();
    llama.routerModels = [{ id: 'a', status: 'loaded', flags: ['--ctx-size', '131072'] }];
    await expect(reloadTuned(c, 'local/a')).rejects.toThrow(
      new Error(
        `llama-server on port ${port} isn't the one quail started, so it can't take the new values. Stop it, and quail starts its own.`,
      ),
    );
    expect(llama.loads).toEqual([]);
    expect(llama.routerModels[0].status).toBe('loaded');
  });

  describe('beside other requests', () => {
    /** Has the reload wait until `release()`, and the model loaded with its old window. */
    const held = () => {
      let release = () => {};
      llama.routerModels = [{ id: 'a', status: 'loaded', flags: ['--flash-attn', 'on', '--ctx-size', '131072'] }];
      llama.presetFile = presetFile();
      llama.holdReload = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    };
    const ask = async (c: Config, id: string, signal?: AbortSignal) => {
      const request = {
        model: id,
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 0,
        signal,
        holdsMoney: false,
      };
      for await (const ev of chatStream(c.host, request)) if (ev.type === 'done') return ev.message.content;
    };

    it('has a message sent meanwhile wait for the model, and one to another model go out', async () => {
      const c = tuned();
      const release = held();
      const reload = reloadTuned(c, 'local/a');
      const answer = ask(c, 'local/a');
      await ask(c, 'muse/a');
      expect(llama.requests).toHaveLength(1);
      release();
      expect(await reload).toBe('a is loading with the new values.');
      expect(await answer).toBe('done');
      expect(llama.requests).toHaveLength(2);
    });

    it('lets Stop end that wait, with nothing sent', async () => {
      const c = tuned();
      const release = held();
      const reload = reloadTuned(c, 'local/a');
      const stop = new AbortController();
      const answer = ask(c, 'local/a', stop.signal);
      setTimeout(() => stop.abort(), 30);
      await expect(answer).rejects.toThrow('Interrupted');
      release();
      await reload;
      expect(llama.requests).toHaveLength(0);
    });

    it('is refused while a reply streams, whoever asked for it, and while another reload runs', async () => {
      const c = tuned();
      llama.script = [{ content: 'slow', delayMs: 100 }];
      const release = held();
      const answer = ask(c, 'local/a');
      await vi.waitFor(() => expect(llama.requests).toHaveLength(1));
      await expect(reloadTuned(c, 'local/a')).rejects.toThrow(/still answering/);
      expect(llama.reloads).toBe(0);
      expect(await answer).toBe('slow');
      const reload = reloadTuned(c, 'local/a');
      await expect(reloadTuned(c, 'local/a')).rejects.toThrow(/already loading/);
      release();
      await reload;
      expect(llama.reloads).toBe(1);
    });
  });

  it('says what else is in the way', async () => {
    const c = tuned();
    llama.singleModel = '/m/x.gguf';
    await expect(reloadTuned(c, 'local/a')).rejects.toThrow(/serves one model/);
    await expect(reloadTuned(c, 'muse/muse')).rejects.toThrow(/server of its own/);
    await expect(reloadTuned(c, 'openrouter/x/y')).rejects.toThrow(/hosted/);
    await expect(reloadTuned(c, 'local/gone')).rejects.toThrow(/isn't in/);
  });

  it('has nothing to do when no server runs: the next start takes the values', async () => {
    const c = tuned();
    c.local.port = 1;
    c.providers.local = localProvider(1);
    expect(await reloadTuned(c, 'local/a')).toBe(
      "llama-server isn't running. It has the new values when quail next starts it.",
    );
  });
});

describe('two quails on one config.toml', () => {
  const presetFile = () => join(dir, 'data', 'llama-models.ini');
  const usual = ['--flash-attn', 'on', '--ctx-size', '131072'];
  /** The terminal and the app, say: each read config.toml as it started. */
  const both = (): [Config, Config] => {
    suggesting('a');
    suggesting('b');
    writeFileSync(configFile, `[local]\nport = ${port}\nmodels = "${models}"\n`);
    llama.routerModels = ['a', 'b'].map((id) => ({ id, status: id === 'a' ? 'loaded' : 'unloaded', flags: usual }));
    llama.presetFile = presetFile();
    return [readConfig(configFile), readConfig(configFile)];
  };

  it("keeps the other's load values when one has the server read its own", async () => {
    const [app, terminal] = both();
    saveTune(configFile, app, 'local/a', 'ctxSize', 262_144);
    await reloadTuned(app, 'local/a');
    await vi.waitFor(() => expect(llama.routerModels?.[0].status).toBe('loaded'));
    saveTune(configFile, terminal, 'local/b', 'batchSize', 1024);
    await reloadTuned(terminal, 'local/b');
    expect(readFileSync(presetFile(), 'utf8')).toMatch(/\[a\]\nctx-size = 262144\n[\s\S]*\[b\]\nubatch-size = 1024\n/);
    expect(llama.routerModels?.[0].status).toBe('loaded');
    expect(numCtx(terminal, 'local/a')).toBe(262_144);
  });

  it('shows what the other saved, and offers no reload that would take it back', async () => {
    const [app, terminal] = both();
    saveTune(configFile, app, 'local/a', 'ctxSize', 262_144);
    saveTune(configFile, app, 'local/a', 'topK', 20);
    await reloadTuned(app, 'local/a');
    const view = await tuneView(terminal, 'local/a', 'code');
    expect(view.rows.filter((r) => r.value !== undefined).map((r) => [r.key, r.now])).toEqual([
      ['topK', '20'],
      ['ctxSize', '262144'],
    ]);
    expect(view.reload).toBe(false);
    expect(requestSampling(terminal, 'local/a', 'code', false)).toMatchObject({ topK: 20 });
  });

  it("starts a stopped server with the other's values, or with its own when config.toml can't be read", async () => {
    const [app, terminal] = both();
    saveTune(configFile, app, 'local/a', 'ctxSize', 262_144);
    terminal.local.port = 1;
    const spawn = () => {
      throw new Error('not started');
    };
    const start = () => ensureLlamaServer(terminal.local, { findBin: () => '/x/llama-server', spawn });
    await expect(start()).rejects.toThrow('not started');
    expect(readFileSync(presetFile(), 'utf8')).toContain('[a]\nctx-size = 262144\n');
    writeFileSync(configFile, 'half a line = ');
    await expect(start()).rejects.toThrow('not started');
    expect(readFileSync(presetFile(), 'utf8')).toContain('[a]\nctx-size = 262144\n');
  });
});

describe('untunable', () => {
  it('is a sentence for a hosted model and for one that is not in the folder', () => {
    suggesting('a');
    const c = config();
    expect(untunable(c, 'openrouter/x/y')).toBe(
      'openrouter/x/y is a hosted model, and /tune is for local ones. Switch to a local model with /model.',
    );
    expect(untunable(c, 'gpt-oss:cloud')).toMatch(/hosted model/);
    expect(untunable(c, 'local/gone')).toMatch(/^local\/gone isn't in .*The models there: a\./);
    for (const name of ['local/a', 'muse/muse', 'mlx/m', 'gemma:4b']) expect(untunable(c, name)).toBeUndefined();
  });
});

describe('/tune', () => {
  function host(c: Config, name: string, over: Partial<CommandHost> = {}) {
    const said: string[] = [];
    const notices: [string, string | undefined][] = [];
    const h = {
      session: () => ({ config: c, model: name, mode: 'code' }) as unknown as Session,
      busy: () => true,
      say: (md: string) => said.push(md),
      notice: (text: string, tone?: string) => notices.push([text, tone]),
      ...over,
    } as unknown as CommandHost;
    return { said, notices, run: () => runCommand(h, '/tune') };
  }

  it('prints the values as Markdown where there is no panel, while quail works too', async () => {
    suggesting('a');
    const c = config((c) => {
      c.tune.topK['local/a'] = 40;
    });
    const { said, run } = host(c, 'local/a');
    expect(await run()).toBe('ran');
    expect(said).toEqual([tuneMarkdown(await tuneView(c, 'local/a', 'code'))]);
    expect(said[0]).toContain('| Temperature | 0.2 in code mode | 1 |');
    expect(said[0]).toContain('| Top-k | 40 | 64 |');
    expect(said[0]).toContain('| Min-p | 0.05 | – |');
    expect(said[0]).toContain('config.toml');
  });

  it('opens the panel where there is one', async () => {
    suggesting('a');
    const showTune = vi.fn();
    const { said, run } = host(config(), 'local/a', { showTune });
    await run();
    expect(showTune).toHaveBeenCalledTimes(1);
    expect(said).toEqual([]);
  });

  it('says why not for a hosted model, and opens nothing', async () => {
    const showTune = vi.fn();
    const { notices, run } = host(config(), 'openrouter/x/y', { showTune });
    await run();
    expect(showTune).not.toHaveBeenCalled();
    expect(notices).toEqual([[untunable(config(), 'openrouter/x/y'), 'warn']]);
  });
});

describe('a project', () => {
  it('can not set any of it, even when trusted', async () => {
    const { loadSettings, trustProject } = await import('../src/settings');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-proj-'));
    mkdirSync(join(cwd, '.quail'));
    writeFileSync(
      join(cwd, '.quail', 'settings.toml'),
      '[tune.temperature]\n"local/a" = 2\n[local.ctxSize]\na = 1048576\n',
    );
    const c = config();
    trustProject(cwd);
    expect(loadSettings(c, cwd).mistakes).toContain(
      "tune (line 1) and local (line 3) work only in your own config.toml, so they don't apply here.",
    );
    expect(c.tune.temperature).toEqual({});
    expect(c.local.ctxSize).toEqual({});
  });
});
