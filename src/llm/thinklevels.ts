import type { Config, Mode } from '../config';
import { displayText, nameInOneLine } from '../util/text';
import type { Think } from './backend';
import { alwaysThinks, providerKind } from './client';
import { cachedOpenRouterModel } from './openrouter';
import { isHosted } from './providers';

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

/**
 * True for an Ollama model that takes low/medium/high for `think` (gpt-oss). Any other Ollama model takes only a
 * boolean, and an older server rejects a string for it.
 */
export function takesThinkLevels(model: string): boolean {
  return model.includes('gpt-oss');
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
  if (kind === 'ollama' && takesThinkLevels(model)) return SCALE.slice(1);
  return ['off', 'high'];
}

/**
 * The offered level nearest `level` on the scale; a tie goes to the lower one (less thinking is the cheaper
 * mistake). An empty `offered` leaves the level as it is.
 */
export function clampLevel(level: ThinkLevel, offered: ThinkLevel[]): ThinkLevel {
  const at = SCALE.indexOf(level);
  let best = level;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const o of offered) {
    const gap = Math.abs(SCALE.indexOf(o) - at);
    if (gap < bestGap || (gap === bestGap && SCALE.indexOf(o) < SCALE.indexOf(best))) {
      best = o;
      bestGap = gap;
    }
  }
  return best;
}

/** What a level is called to the user: `on` for the high level of a model that only takes off or on. */
export function levelName(level: ThinkLevel, offered: ThinkLevel[]): string {
  return level === 'high' && offered.length === 2 && offered[0] === 'off' ? 'on' : level;
}

/** The words for a list of levels: `low, medium or high`. */
function orList(words: string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

/** Why `model` can't be set to `level`, with the levels it takes; undefined when it takes it. */
export function levelRefusal(model: string, level: ThinkLevel, offered: ThinkLevel[]): string | undefined {
  if (offered.includes(level)) return undefined;
  if (level === 'off' && offered.length > 1) return `${model} always thinks: choose ${orList(offered)}`;
  return `${model} takes ${offered.map((l) => levelName(l, offered)).join(', ')}`;
}

export const isLevel = (v: unknown): v is ThinkLevel => SCALE.includes(v as ThinkLevel);

/** The level saved for `model` under `[thinking.models]`, as near as the model offers it; undefined for none. */
export function savedLevel(config: Config, model: string): ThinkLevel | undefined {
  const saved = Object.hasOwn(config.thinking.models, model) ? config.thinking.models[model] : undefined;
  return isLevel(saved) ? clampLevel(saved, offeredLevels(config, model)) : undefined;
}

/**
 * The level a model starts at: the one saved for it under `[thinking.models]`, else the mode's `[think]` switch
 * (off, or on, which is high for a local model and medium for a hosted one, where high reasoning is slow and dear),
 * then clamped to what the model offers so a stale save or a model that always reasons never sends a refused level.
 */
export function startingLevel(config: Config, model: string, mode: Mode): ThinkLevel {
  const fallback: ThinkLevel = config.think[mode] ? (isHosted(model) ? 'medium' : 'high') : 'off';
  return savedLevel(config, model) ?? clampLevel(fallback, offeredLevels(config, model));
}

/**
 * The level `/think on` and the `--think` flag turn thinking to: the level the model would start at in this mode,
 * or `high` when that is off, then clamped to what the model offers. Always a level, never `true`, so OpenRouter
 * gets an effort rather than `{enabled: true}`.
 */
export function onLevel(config: Config, model: string, mode: Mode): ThinkLevel {
  const start = startingLevel(config, model, mode);
  return clampLevel(start === 'off' ? 'high' : start, offeredLevels(config, model));
}

/** What a `think:` line in a command's or an agent's file may say: the levels, and YAML's words for on and off. */
const ASKED: Record<string, Think> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  ...Object.fromEntries(['true', 'yes', 'on'].map((word) => [word, true])),
  ...Object.fromEntries(['false', 'no', 'off'].map((word) => [word, false])),
};

/**
 * What a file's `think:` line asks for, for thinkAsAsked. A word quail doesn't know asks for nothing and comes back in
 * `badThink`, for ignoredThink: read as off, `think: maximum` turned thinking off without a word.
 */
export function readAskedThink(word: string): { think?: Think; badThink?: string } {
  if (!word) return {};
  const asked = word.toLowerCase();
  return Object.hasOwn(ASKED, asked) ? { think: ASKED[asked] } : { badThink: word };
}

/** What to say about a `think:` word that readAskedThink refused; `where` is the file to change. */
export function ignoredThink(word: string, where: string): string {
  const shown = displayText(word.slice(0, 40)).replaceAll('`', "'");
  return `\`think: ${shown}\` in ${nameInOneLine(where)} is ignored: write off, low, medium, high, true or false.`;
}

/**
 * The `Think` value a file's `think:` line gives on `model`: `true` is what `/think on` gives, and a level the model
 * doesn't take becomes the nearest one it does, as for a level saved in config.toml.
 */
export function thinkAsAsked(config: Config, model: string, mode: Mode, asked: Think): Think {
  if (asked === true) return thinkOf(onLevel(config, model, mode));
  return thinkOf(clampLevel(levelOf(asked), offeredLevels(config, model)));
}
