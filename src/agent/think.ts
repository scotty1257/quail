import type { Think } from '../llm/backend';
import { calibration, type ThinkToggle, updateCalibration } from '../llm/calibration';
import { levelOf } from '../llm/thinklevels';
import type { StepType } from '../telemetry';
import type { NoticeTopic } from './events';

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
    case 'finish_check':
    case 'try_it':
    case 'continue':
    case 'resume':
    case 'retry':
      return o.enabled;
    case 'tool':
    case 'subagent':
      return false;
    case 'compaction':
    case 'report':
    case 'consult':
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

/**
 * Detections before a model is remembered as unsafe to toggle. One full re-read can have another cause (the server
 * evicted the slot between steps), so a single sighting only stops routing for the rest of that session.
 */
export const THINK_TOGGLE_HITS = 2;
/** A stored mark is trusted this long, then the model gets routing again and is re-measured (templates change). */
export const THINK_TOGGLE_TTL_MS = 30 * 86_400_000;

const expired = (t: ThinkToggle, now: Date) => now.getTime() - Date.parse(t.measuredAt) > THINK_TOGGLE_TTL_MS;

/** Whether a stored finding says to keep thinking fixed for the model: marked, and measured within 30 days. */
export function thinkToggleMarked(t: ThinkToggle | undefined, now = new Date()): boolean {
  return !!t?.breaksCache && !expired(t, now);
}

/**
 * The stored finding after one more toggle was observed. A re-read adds a hit and marks the model at two; a clean
 * toggle resets the count of a model not yet marked and leaves a marked one alone. An expired finding starts over.
 */
export function nextThinkToggle(prev: ThinkToggle | undefined, broke: boolean, now = new Date()): ThinkToggle {
  const live = prev && !expired(prev, now) ? prev : undefined;
  if (live?.breaksCache) return live;
  const measuredAt = now.toISOString();
  if (!broke) return { breaksCache: false, hits: 0, measuredAt };
  const hits = (live?.hits ?? 0) + 1;
  return { breaksCache: hits >= THINK_TOGGLE_HITS, hits, measuredAt };
}

/** Whether calibration.json says this model's template can't switch thinking per step. */
export function storedToggleUnsafe(model: string, now = new Date()): boolean {
  return thinkToggleMarked(calibration(model).thinkToggle, now);
}

/** The notice for a switch of thinking that made the model re-read everything (observeThinkToggle). */
export interface ThinkToggleNotice {
  text: string;
  topic: NoticeTopic;
  /** Set when quail made the switch: the reader only needs a chip, with `text` behind it. */
  chip?: string;
}

/** The chip shown when quail's own switch of thinking made the model re-read the conversation. */
export const THINK_CHANGED_CHIP = 'Thinking changed';

/**
 * Judge a request that came right after the think flag flipped, remember the outcome for the model, and return the
 * notice to show when it re-read the prompt (the caller then stops routing for the session). A clean toggle on a
 * model with nothing counted writes nothing, so the common case costs no file write. `byUser` says the owner changed
 * the thinking level: they get the whole explanation, since it was their switch that cost the re-read. When quail's
 * router switched it per step, the explanation hides behind a small chip; a sentence about a model id every time
 * quail adjusted itself read like a problem the owner had to act on.
 */
export function observeThinkToggle(
  model: string,
  o: { evaluated: number; promptTokens: number; prevPromptTokens: number; byUser?: boolean },
  now = new Date(),
): ThinkToggleNotice | undefined {
  const broke = toggleBrokeCache(o);
  const prev = calibration(model).thinkToggle;
  if (broke || prev?.hits) updateCalibration(model, (c) => ({ ...c, thinkToggle: nextThinkToggle(prev, broke, now) }));
  if (!broke) return undefined;
  // Opens with what happened, not the model id, so the notice reads as a sentence whatever the id's case.
  const lead = o.byUser
    ? `Switching thinking made ${model} re-read the whole conversation`
    : `Switching thinking for one step made ${model} re-read the whole conversation`;
  const text = storedToggleUnsafe(model, now)
    ? `${lead}. Thinking stays fixed for this model from now on: quail remembers this for ${model} and checks again in 30 days.`
    : `${lead}, so thinking stays fixed for the rest of this session. If it happens in another session too, quail keeps thinking fixed for this model.`;
  return o.byUser ? { text, topic: 'thinking' } : { text, topic: 'thinking', chip: THINK_CHANGED_CHIP };
}

/**
 * The notice when a server refused the thinking a step asked for (`sent`) and quail got the answer another way, with
 * thinking `off` or as the model does by itself: what happened, the server's reason, and what to change. It happens
 * again at every such step, since nothing says that the model never takes it. `chosen` is the owner's level: where it
 * was quail that turned thinking off for a step, there is only its router to change, and nothing without that.
 */
export function thinkingRefusedNotice(
  model: string,
  o: { reason: string; sent: Think | undefined; chosen: Think | undefined; off: boolean; policy: ThinkPolicy },
): string | undefined {
  const reason = `The reason given was: ${o.reason.trimEnd().replace(/(?<![.!?])$/, '.')}`;
  if (o.off)
    return `This answer came without thinking: ${model} wants reasoning from earlier steps back that this conversation no longer has. ${reason} Start a new conversation to think again, or turn thinking off with /think, which saves asking twice.`;
  if (o.sent !== false || !o.chosen)
    return `Thinking could not be set to ${levelOf(o.sent)}: ${model} refused it and answered in its own way. ${reason} Choose another level with /think.`;
  if (o.policy !== 'router') return undefined;
  return `Thinking could not be turned off after a tool call, where quail does without it: ${model} refused that and answered in its own way. ${reason} Set policy = "fixed" under [thinking] in config.toml to keep your level at every step.`;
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
