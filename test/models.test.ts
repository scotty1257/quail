import { describe, expect, it } from 'vitest';
import {
  costLabel,
  costOf,
  filterModels,
  labOf,
  localChoice,
  type ModelChoice,
  modelHint,
  modelLabs,
} from '../src/interaction/models';

const model = (id: string, over: Partial<ModelChoice> = {}): ModelChoice => ({
  id,
  label: id,
  lab: labOf(id),
  location: 'remote',
  cost: 'unknown',
  ...over,
});

const MODELS: ModelChoice[] = [
  model('local/qwen3-coder-30b-gguf', { location: 'local', cost: 'free', detail: 'loaded' }),
  model('local/mystery-35b-gguf', { location: 'local', cost: 'free' }),
  model('openrouter/qwen/qwen3-coder:free', { cost: 'free', detail: '262k ctx' }),
  model('openrouter/anthropic/claude-sonnet-5', { cost: { prompt: 3, completion: 15 }, detail: '200k ctx · vision' }),
  model('openrouter/google/gemini-3-flash', { cost: { prompt: 0.3, completion: 2.5 } }),
  model('nous/Hermes-4-405B'),
];

const ids = (models: ModelChoice[]) => models.map((m) => m.id);

describe('labOf', () => {
  it('reads the maker from the vendor prefix of a hosted id, lowercased', () => {
    expect(labOf('openrouter/qwen/qwen3-coder')).toBe('qwen');
    expect(labOf('openrouter/Anthropic/claude-sonnet-5')).toBe('anthropic');
    expect(labOf('openrouter/x-ai/grok-5')).toBe('x-ai');
  });

  it('names a lab one way, however a provider spells its vendor prefix', () => {
    expect(labOf('nvidia/meta/llama-4-70b-instruct')).toBe('meta-llama');
    expect(labOf('openrouter/meta-llama/llama-4-70b')).toBe('meta-llama');
    expect(labOf('nvidia/deepseek-ai/deepseek-v4')).toBe('deepseek');
    expect(labOf('nvidia/ibm/granite-4')).toBe('ibm-granite');
    expect(labOf('hf.co/LiquidAI/LFM2-8B-A1B-GGUF')).toBe('liquid');
    expect(labOf('hf.co/RecursiveSI/flint')).toBe('recursive');
    expect(labOf('hf.co/ornith-ai/Ornith-1.5-35B-A3B-GGUF')).toBe('ornith');
    expect(labOf('hf.co/MiniMaxAI/MiniMax-M3.1-Flash')).toBe('minimax');
    expect(labOf('hf.co/XiaomiMiMo/MiMo-V2.6-Flash')).toBe('xiaomi');
    expect(labOf('hf.co/stepfun-ai/Step-5')).toBe('stepfun');
    expect(labOf('hf.co/PrimeIntellect/INTELLECT-4')).toBe('prime-intellect');
    expect(labOf('hf.co/SakanaAI/some-model')).toBe('sakana');
    expect(labOf('openrouter/~unbiased/some-model-latest')).toBe('unbiased');
  });

  it("reads the lab of OpenRouter's latest-version aliases, whose vendor starts with a tilde", () => {
    expect(labOf('openrouter/~anthropic/claude-opus-latest')).toBe('anthropic');
    expect(labOf('openrouter/~recursive/flint-latest:free')).toBe('recursive');
    expect(labOf('openrouter/~z-ai/glm-latest')).toBe('z-ai');
  });

  it('reads the maker from the name when the id has no vendor prefix', () => {
    expect(labOf('local/qwen3-coder-30b-gguf')).toBe('qwen');
    expect(labOf('nous/Hermes-4-405B')).toBe('nousresearch');
    expect(labOf('gemma4:12b')).toBe('google');
    expect(labOf('local/model-a', 'Devstral-Small-Q4_K_M.gguf')).toBe('mistralai');
    expect(labOf('local/ornith-35b-gguf')).toBe('ornith');
    expect(labOf('local/nanbeige4.3-3b-gguf')).toBe('nanbeige');
    expect(labOf('local/lfm2-24b-a2b')).toBe('liquid');
    expect(labOf('local/flint-40b-gguf')).toBe('recursive');
    expect(labOf('local/inkling-small')).toBe('thinkingmachines');
    expect(labOf('local/minimax-m2.7-gguf')).toBe('minimax');
    expect(labOf('local/mimo-v2.6-flash-gguf')).toBe('xiaomi');
    expect(labOf('local/step-3.7-flash-gguf')).toBe('stepfun');
    expect(labOf('local/dolphin-3.0-llama-3.1-8b')).toBe('cognitivecomputations');
    expect(labOf('local/ernie-4.5-21b-a3b')).toBe('baidu');
    expect(labOf('local/hunyuan-a13b-gguf')).toBe('tencent');
    expect(labOf('local/intellect-4-gguf')).toBe('prime-intellect');
    expect(labOf('local/reka-flash-3')).toBe('rekaai');
  });

  it('names the lab that made a model, not the one whose model it was built on', () => {
    expect(labOf('deepseek-r1-distill-qwen:32b')).toBe('deepseek');
    expect(labOf('local/deepseek-r1-distill-llama-70b')).toBe('deepseek');
    expect(labOf('local/hermes-3-llama-3.1-8b')).toBe('nousresearch');
    expect(labOf('local/hermes-4-qwen-gguf')).toBe('nousresearch');
  });

  it('looks past a repackager to the name', () => {
    expect(labOf('hf.co/unsloth/Qwen3-Coder-GGUF')).toBe('qwen');
    expect(labOf('hf.co/bartowski/mystery-GGUF')).toBe('unknown');
  });

  it('says unknown when it cannot tell', () => {
    expect(labOf('local/mystery-35b-gguf')).toBe('unknown');
    expect(labOf('small')).toBe('unknown');
    expect(labOf('')).toBe('unknown');
  });
});

describe('cost', () => {
  it('is free at zero for both prices, else the two prices per million', () => {
    expect(costOf(0, 0)).toBe('free');
    expect(costOf(0.2, 0.6)).toEqual({ prompt: 0.2, completion: 0.6 });
    expect(costOf(Number.NaN, 1)).toBe('unknown');
    // OpenRouter prices its router models (openrouter/auto) at -1 a token: the price depends on where it routes.
    expect(costOf(-1e6, -1e6)).toBe('unknown');
    expect(costOf(0.2, -1e6)).toBe('unknown');
    // Less than a millionth of a dollar is nothing.
    expect(costOf(1e-9, 0)).toBe('free');
    // A catalogue's per-token price times a million leaves float dust; a price is whole millionths of a dollar.
    expect(costOf(0.0000002 * 1e6, 0.0000006 * 1e6)).toEqual({ prompt: 0.2, completion: 0.6 });
  });

  it('reads as the picker shows it', () => {
    expect(costLabel('free')).toBe('free');
    expect(costLabel('unknown')).toBe('');
    expect(costLabel({ prompt: 0.2, completion: 0.6 })).toBe('$0.20/$0.60 per M');
    expect(costLabel({ prompt: 0.05, completion: 3 })).toBe('$0.050/$3.00 per M');
  });
});

describe('localChoice', () => {
  it('is local and free, with the lab from the folder or the file name', () => {
    expect(localChoice({ id: 'a', path: '/m/a/Qwen3-Coder-Q4_K_M.gguf' })).toEqual({
      id: 'local/a',
      label: 'local/a',
      lab: 'qwen',
      location: 'local',
      cost: 'free',
    });
    expect(localChoice({ id: 'gemma-4-12b' }).lab).toBe('google');
  });
});

describe('modelHint', () => {
  it('leads with lab, location and price, then the details and the current mark', () => {
    expect(modelHint(MODELS[3])).toBe('anthropic · remote · $3.00/$15.00 per M · 200k ctx · vision');
    expect(modelHint(MODELS[0], 'local/qwen3-coder-30b-gguf')).toBe('qwen · local · free · loaded · (current)');
  });

  it('never prints a negative price', () => {
    const auto = model('openrouter/openrouter/auto', { cost: costOf(-1e6, -1e6) });
    expect(modelHint(auto)).toBe('openrouter · remote');
  });

  it('leaves out a lab or a price it does not know', () => {
    expect(modelHint(MODELS[1])).toBe('local · free');
    expect(modelHint(MODELS[5])).toBe('nousresearch · remote');
  });
});

describe('filterModels', () => {
  it('returns everything for an empty filter', () => {
    expect(filterModels(MODELS, {})).toEqual(MODELS);
  });

  it('narrows by location', () => {
    expect(ids(filterModels(MODELS, { location: 'local' }))).toEqual([
      'local/qwen3-coder-30b-gguf',
      'local/mystery-35b-gguf',
    ]);
    expect(filterModels(MODELS, { location: 'remote' })).toHaveLength(4);
  });

  it('narrows by lab, whatever its case', () => {
    expect(ids(filterModels(MODELS, { lab: 'Qwen' }))).toEqual([
      'local/qwen3-coder-30b-gguf',
      'openrouter/qwen/qwen3-coder:free',
    ]);
  });

  it('keeps only free models at a ceiling of zero, whatever a price object says', () => {
    const zeroPrompt = model('openrouter/x/zero-in', { cost: { prompt: 0, completion: 2 } });
    expect(ids(filterModels([...MODELS, zeroPrompt], { maxCost: 0 }))).not.toContain('openrouter/x/zero-in');
    expect(ids(filterModels([...MODELS, zeroPrompt], { maxCost: 1 }))).toContain('openrouter/x/zero-in');
  });

  it('narrows by the price of a million input tokens: free always passes, an unknown price never does', () => {
    expect(ids(filterModels(MODELS, { maxCost: 0 }))).toEqual([
      'local/qwen3-coder-30b-gguf',
      'local/mystery-35b-gguf',
      'openrouter/qwen/qwen3-coder:free',
    ]);
    expect(ids(filterModels(MODELS, { maxCost: 1 }))).toContain('openrouter/google/gemini-3-flash');
    expect(ids(filterModels(MODELS, { maxCost: 1 }))).not.toContain('openrouter/anthropic/claude-sonnet-5');
    expect(ids(filterModels(MODELS, { maxCost: 5 }))).toContain('openrouter/anthropic/claude-sonnet-5');
    expect(ids(filterModels(MODELS, { maxCost: 5 }))).not.toContain('nous/Hermes-4-405B');
  });

  it('matches every word of the text against the id, the facts and the details', () => {
    expect(ids(filterModels(MODELS, { text: 'remote free' }))).toEqual(['openrouter/qwen/qwen3-coder:free']);
    expect(ids(filterModels(MODELS, { text: 'ANTHROPIC' }))).toEqual(['openrouter/anthropic/claude-sonnet-5']);
    expect(ids(filterModels(MODELS, { text: 'vision' }))).toEqual(['openrouter/anthropic/claude-sonnet-5']);
    expect(filterModels(MODELS, { text: '   ' })).toEqual(MODELS);
  });

  it.each([
    ['NFC', 'NFD'],
    ['NFD', 'NFC'],
  ])('finds a folder’s accented name stored as %s and typed as %s', (stored, typed) => {
    const own = model(`local/${'modèle'.normalize(stored)}`);
    expect(filterModels([...MODELS, own], { text: 'MODÈLE'.normalize(typed) })).toEqual([own]);
  });

  it('combines the filters', () => {
    expect(ids(filterModels(MODELS, { location: 'remote', lab: 'qwen', maxCost: 0, text: 'coder' }))).toEqual([
      'openrouter/qwen/qwen3-coder:free',
    ]);
  });
});

describe('modelLabs', () => {
  it('lists each lab once, in order, with unknown last', () => {
    expect(modelLabs(MODELS)).toEqual(['anthropic', 'google', 'nousresearch', 'qwen', 'unknown']);
  });
});
