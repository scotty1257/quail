import type { Think } from '../llm/backend';
import type { StepType } from '../telemetry';

/**
 * Thinking router: reasoning is worth its decode time where a step needs judgment — right after the user speaks,
 * after something failed, when a subagent's result comes back — and mostly wasted when the model is just carrying
 * on after a successful read or search. The user's think toggle stays the master switch.
 */
export type ThinkPolicy = 'router' | 'fixed';

export function routeThinking(o: {
  enabled: Think | undefined;
  step: StepType;
  policy: ThinkPolicy;
  toggleUnsafe: boolean;
}): Think | undefined {
  if (!o.enabled) return o.enabled;
  if (o.policy === 'fixed' || o.toggleUnsafe) return o.enabled;
  switch (o.step) {
    case 'user':
    case 'tool_error':
    case 'check':
    case 'resume':
    case 'retry':
      return o.enabled;
    case 'tool':
    case 'subagent':
      return false;
    case 'compaction':
    case 'report':
    case 'replay':
      return false;
  }
}

/**
 * Some templates render the conversation differently depending on the think flag (a reasoning-effort line in the
 * system prompt, say). Toggling it per step would then re-process everything. If a request right after a toggle
 * evaluated far more than its new content, stop routing for that model.
 */
export function toggleBrokeCache(o: { evaluated: number; promptTokens: number; prevPromptTokens: number }): boolean {
  const added = Math.max(0, o.promptTokens - o.prevPromptTokens);
  // Hybrid models restore from a checkpoint up to ~512 tokens back on every step; that is not a broken cache.
  return o.evaluated > Math.max(2048, added * 3 + 1024);
}

/** Runaway generation: the same chunk of text keeps coming back. */
export function isLooping(text: string, window = 5000, probe = 200, repeats = 5): boolean {
  if (text.length < probe * repeats) return false;
  const tail = text.slice(-probe);
  const hay = text.slice(-window);
  let n = 0;
  for (let i = hay.indexOf(tail); i >= 0; i = hay.indexOf(tail, i + 1)) if (++n >= repeats) return true;
  return false;
}
