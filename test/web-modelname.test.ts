import { describe, expect, it } from 'vitest';
import { nameFromId } from '../src/util/modelname';
import { catalogueName, modelName } from '../web/src/modelname';

describe("a model's readable name", () => {
  // The owner's cases, and the models in this Mac's llama-server folder.
  it.each([
    ['smoke/Ornith-1.5-35B-A3B', 'Ornith 1.5 35B-A3B'],
    ['local/ornith-35b-gguf', 'Ornith 35B'],
    ['local/ornith-9b-gguf', 'Ornith 9B'],
    [
      'local/qwen3.8-27b-turbo-fable-cold-fusion-735-882-heretic-uncensored-neo-coder-max-mtp-q6_k-qwen3.8-27b-turbofcfusion-735-882-here-uncen-neo-coder-max-mtp-q6_k',
      'Qwen 3.8 27B Turbo',
    ],
    ['local/flint-v1.1-ud-q4_k_xl', 'Flint 1.1'],
    ['local/inkling-2-mini-ud-q4_k_xl', 'Inkling 2 Mini'],
    ['local/nanbeige4.3-3b-q4_k_m', 'Nanbeige 4.3 3B'],
    ['local/Qwen4-35B-A3B', 'Qwen 4 35B-A3B'],
    ['local/qwen4-35b-a3b-ud-iq4_xs', 'Qwen 4 35B-A3B'],
    ['local/qwen4-35b-a3b-gsq-rco-iq3_xxs', 'Qwen 4 35B-A3B GSQ'],
    ['local/tiel-coder-35b-a3b-gguf-mtp-ud-q4_k_s', 'Tiel Coder 35B-A3B'],
  ])('reads %s as %s', (id, name) => {
    expect(nameFromId(id)).toBe(name);
  });

  it('reads hosted and Ollama ids by the same rules', () => {
    expect(nameFromId('openrouter/anthropic/claude-sonnet-4.5')).toBe('Claude Sonnet 4.5');
    expect(nameFromId('openrouter/qwen/qwen3-coder:free')).toBe('Qwen 3 Coder');
    expect(nameFromId('nvidia/meta/llama-3.1-70b-instruct')).toBe('Llama 3.1 70B Instruct');
    expect(nameFromId('openrouter/deepseek/deepseek-r1-distill-qwen-32b')).toBe('DeepSeek R1 Distill Qwen 32B');
    expect(nameFromId('qwen3:8b')).toBe('Qwen 3 8B');
    expect(nameFromId('llama3.2:latest')).toBe('Llama 3.2');
    expect(nameFromId('hf.co/unsloth/Qwen3-30B-A3B-GGUF:Q4_K_M')).toBe('Qwen 3 30B-A3B');
    expect(nameFromId('Meta-Llama-3.1-8B-Instruct.Q4_K_M.gguf')).toBe('Meta Llama 3.1 8B Instruct');
  });

  it('falls back to the id without its provider when the rules cannot read it', () => {
    expect(nameFromId('local/735-882')).toBe('735-882');
    expect(nameFromId('openrouter/q4_k_m')).toBe('q4_k_m');
    expect(nameFromId('local/')).toBe('');
  });

  it("prefers the catalogue's own name, without the maker it starts with, which shows beside it", () => {
    const models = [
      { id: 'openrouter/anthropic/claude-sonnet-4.5', name: 'Anthropic: Claude Sonnet 4.5' },
      { id: 'local/ornith-35b-gguf' },
    ];
    expect(modelName('openrouter/anthropic/claude-sonnet-4.5', models)).toBe('Claude Sonnet 4.5');
    expect(modelName('local/ornith-35b-gguf', models)).toBe('Ornith 35B');
    // A model the list does not hold, or no list at all (the turn stats), is read from its id.
    expect(modelName('smoke/Ornith-1.5-35B-A3B', models)).toBe('Ornith 1.5 35B-A3B');
    expect(modelName('smoke/Ornith-1.5-35B-A3B')).toBe('Ornith 1.5 35B-A3B');
    expect(catalogueName('Qwen: Qwen3 Coder 480B A35B (free)')).toBe('Qwen3 Coder 480B A35B (free)');
    expect(catalogueName('Auto Router')).toBe('Auto Router');
  });
});
