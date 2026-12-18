import type { Config } from '../config';
import type { Think } from './backend';
import { alwaysThinks, providerKind } from './client';
import { cachedOpenRouterModel } from './openrouter';

/** How much a model thinks: off, or a rising amount. Each backend turns a level into its own request field. */
export type ThinkLevel = 'off' | 'low' | 'medium' | 'high';

/**
 * llama-server's reasoning budget per level, in tokens (`thinking_budget_tokens`). `high` has none: the model
 * stops when it is done. Measured on llama-server 1.1.1: reasoning stops near the budget.
 */
export const LLAMA_THINK_BUDGET: Record<'low' | 'medium', number> = { low: 1024, medium: 4096 };

/** The level a `Think` value means. `true` is "on, the provider's default", which is `high`. */
export function levelOf(t: Think | undefined): ThinkLevel {
  if (!t) return 'off';
  return t === true ? 'high' : t;
}

/** The `Think` value to send for a level: off is `false`, any other level is its own name. */
export function thinkOf(l: ThinkLevel): Think {
  return l === 'off' ? false : l;
}

const SCALE: ThinkLevel[] = ['off', 'low', 'medium', 'high'];

/**
 * The levels `model` takes, in scale order. llama-server honours all four (a token budget); OpenRouter depends on
 * the catalogue (`reasoning`) and drops Off for a model that was seen to refuse it; Ollama's gpt-oss takes only
 * low/medium/high (it can't be turned off), other Ollama models and providers are off or on. Without a catalogue
 * entry quail doesn't guess narrower than "all four". Synchronous and cheap: it never fetches.
 */
export function offeredLevels(_config: Config, model: string): ThinkLevel[] {
  const kind = providerKind(model);
  if (kind === 'llama-server') return SCALE;
  if (kind === 'openrouter') {
    const id = model.slice(model.indexOf('/') + 1);
    if (cachedOpenRouterModel(id)?.reasoning === false) return ['off'];
    return alwaysThinks(model) ? SCALE.slice(1) : SCALE;
  }
  if (kind === 'ollama' && model.includes('gpt-oss')) return SCALE.slice(1);
  return ['off', 'high'];
}
