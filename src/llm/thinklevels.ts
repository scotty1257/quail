import type { Think } from './backend';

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
