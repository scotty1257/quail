import type { Message } from 'ollama';
import { LEADING_SUMMARY } from '../attachments';
import type { Config } from '../config';
import { estimateTokens } from '../llm/tokens';
import { isHarnessMessage } from './kind';
import type { ReasoningReplay } from './request';

/**
 * Pinned facts: what has to survive every compaction word for word. The model writes them as JSON (constrained by
 * a schema), quail merges them with what was pinned before and renders them at the start of the kept history.
 */
export interface PinnedFacts {
  /** The user's current goal. */
  task: string;
  /** Requirements and preferences the user stated. */
  constraints: string[];
  /** Choices made, with the reason. */
  decisions: string[];
  /** Files that matter and what changed in them. */
  files: { path: string; note: string }[];
  /** Done / in progress / next. */
  progress: string;
}

export const PINNED_SCHEMA = {
  type: 'object',
  properties: {
    task: { type: 'string' },
    constraints: { type: 'array', items: { type: 'string' } },
    decisions: { type: 'array', items: { type: 'string' } },
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, note: { type: 'string' } },
        required: ['path', 'note'],
      },
    },
    progress: { type: 'string' },
  },
  required: ['task', 'constraints', 'decisions', 'files', 'progress'],
};

export function compactionPrompt(previous: PinnedFacts): string {
  const had = previous.task || previous.constraints.length || previous.decisions.length || previous.files.length;
  return [
    '[compaction] This conversation is getting long and older turns are about to be removed. Write down everything needed to continue the work, as JSON:',
    "- task: the user's current goal (one or two sentences)",
    '- constraints: requirements and preferences the user stated',
    '- decisions: choices made so far and why (short)',
    '- files: each file that matters, with what changed or what is important about it',
    '- progress: what is done, what is in progress, and what comes next',
    'Facts only, concise. Keep earlier constraints and decisions unless they were reversed.',
    had ? `Already pinned (carry these forward):\n${JSON.stringify(previous)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()) : [];

/** The model's JSON, tolerating code fences and stray text around it. */
export function parsePinned(raw: string): PinnedFacts | undefined {
  const text = raw.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const j = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    const files = Array.isArray(j.files)
      ? j.files.flatMap((f) => {
          if (typeof f === 'string') return [{ path: f, note: '' }];
          const o = f as { path?: unknown; note?: unknown };
          return typeof o?.path === 'string' ? [{ path: o.path, note: typeof o.note === 'string' ? o.note : '' }] : [];
        })
      : [];
    return {
      task: typeof j.task === 'string' ? j.task.trim() : '',
      constraints: strings(j.constraints),
      decisions: strings(j.decisions),
      files,
      progress: typeof j.progress === 'string' ? j.progress.trim() : '',
    };
  } catch {
    return undefined;
  }
}

const dedupe = (xs: string[], cap: number) => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of xs) {
    const k = x
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}+#]+/gu, ' ')
      .trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out.slice(-cap);
};

/** New facts win for task and progress; lists accumulate (deduplicated, newest kept when capped). */
export function mergePinned(old: PinnedFacts, next: PinnedFacts): PinnedFacts {
  const files = new Map(old.files.map((f) => [f.path, f]));
  for (const f of next.files) files.set(f.path, { path: f.path, note: f.note || files.get(f.path)?.note || '' });
  return {
    task: next.task || old.task,
    constraints: dedupe([...old.constraints, ...next.constraints], 12),
    decisions: dedupe([...old.decisions, ...next.decisions], 12),
    files: [...files.values()].slice(-20),
    progress: next.progress || old.progress,
  };
}

export function renderPinned(p: PinnedFacts): string {
  const list = (title: string, xs: string[]) => (xs.length ? `${title}:\n${xs.map((x) => `- ${x}`).join('\n')}` : '');
  return [
    p.task && `Task: ${p.task}`,
    list('Constraints', p.constraints),
    list('Decisions', p.decisions),
    list(
      'Files',
      p.files.map((f) => (f.note ? `${f.path} — ${f.note}` : f.path)),
    ),
    p.progress && `Progress: ${p.progress}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * How a compaction ended: the history was summarized, there was too little history to summarize, or the summary
 * request stalled or was cut off (the conversation is left as it was).
 */
/**
 * How a compaction ended. `changed`: the conversation was cut or added to while the summary was being written (a
 * client's retry, edit or delete), so the summary describes messages that may be gone and nothing was changed.
 */
export type CompactOutcome = 'compacted' | 'nothing' | 'unfinished' | 'changed';

/** What a manual /compact tells the user for each outcome. */
export function compactNotice(outcome: CompactOutcome): { text: string; tone: 'ok' | 'info' | 'warn' } {
  if (outcome === 'compacted') return { text: 'Conversation summarized', tone: 'ok' };
  if (outcome === 'nothing') return { text: 'Nothing to compact yet', tone: 'info' };
  if (outcome === 'changed')
    return {
      text: 'The conversation changed while it was being summarised, so it was left as it is. Run /compact again.',
      tone: 'warn',
    };
  return {
    text: "The summary didn't finish (the model stalled or stopped early), so the conversation is unchanged. Try /compact again.",
    tone: 'warn',
  };
}

/**
 * Hysteresis: summarize past the trigger, but never twice within the cooldown. Nearly full within the cooldown,
 * only drop older tool output (no model call).
 */
export function compactionNeed(
  usage: number,
  sinceCompaction: number,
  c: Config['compaction'],
): 'summarize' | 'trim' | false {
  if (usage <= c.trigger) return false;
  if (sinceCompaction >= c.cooldownSteps) return 'summarize';
  return usage > 0.95 ? 'trim' : false;
}

/**
 * The largest token count compactionNeed leaves alone in a context of `budget` usable tokens: a conversation one
 * token past it is summarized before its next request (or, inside the cooldown, soon after). It is what a client's
 * context meter is told, so the notch on its bar and "Quail will compact the conversation soon" come from the
 * engine's own rule. Undefined when the budget or the trigger gives no whole count above zero.
 */
export function compactionPoint(budget: number, c: Config['compaction']): number | undefined {
  const point = Math.floor(budget * c.trigger);
  return Number.isSafeInteger(point) && point > 0 ? point : undefined;
}

/** A message's size as the model will see it: thinking counts only when reasoning is replayed. */
export function messageTokens(model: string, reasoning: ReasoningReplay): (m: Message) => number {
  return (m) =>
    estimateTokens(
      m.content +
        (reasoning === 'preserve' && m.thinking ? m.thinking : '') +
        (m.tool_calls ? JSON.stringify(m.tool_calls) : ''),
      { model },
    );
}

/** The note that replaces a tool result whose output was dropped; it tells the model how to get it back. */
function removedNote(m: Message, why: string): string {
  return `[output removed ${why} (${m.content.split('\n').length} lines) — call ${m.tool_name ?? 'the tool'} again if you still need it]`;
}

/** Indexes of the tool results in `messages`, oldest first. */
const toolResultsAt = (messages: readonly Message[]) => messages.flatMap((m, i) => (m.role === 'tool' ? [i] : []));

/**
 * Tool output older than the last `keep` results, replaced with a one-line note (results under 200 tokens and ones
 * already removed stay). Returns the new history and the tokens freed.
 */
export function dropOldToolOutput(
  messages: readonly Message[],
  keep: number,
  tokens: (text: string) => number,
): { messages: Message[]; freed: number } {
  const keepSet = new Set(toolResultsAt(messages).slice(-keep));
  let freed = 0;
  const out = messages.map((m, i) => {
    if (m.role !== 'tool' || keepSet.has(i) || m.content.startsWith('[output removed')) return m;
    const t = tokens(m.content);
    if (t < 200) return m;
    freed += t;
    return { ...m, content: removedNote(m, 'to free context') };
  });
  return { messages: out, freed };
}

/**
 * Indexes of the user messages that start a turn. quail's own messages in the user role (automatic checks, Stop hooks,
 * the continue nudge) are not turn starts: a cut there keeps the check result and loses the request it followed. If
 * there is no real request at all, every user message counts, as before.
 */
function turnStarts(messages: readonly Message[]): number[] {
  const all = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  const real = all.filter((i) => !isHarnessMessage(messages[i]));
  return real.length ? real : all;
}

/**
 * Where the kept history starts: whole turns from the end while they fit in `allowance` tokens. The latest turn is
 * always kept, even over the allowance, so the model never loses the request it is working on. Call only with at
 * least one user message.
 */
export function keepFrom(messages: readonly Message[], allowance: number, tokensOf: (m: Message) => number): number {
  const userIdx = turnStarts(messages);
  const size = (from: number, to?: number) => messages.slice(from, to).reduce((a, m) => a + tokensOf(m), 0);
  let cut = userIdx[userIdx.length - 1];
  let kept = size(cut);
  for (let k = userIdx.length - 2; k >= 0; k--) {
    const more = size(userIdx[k], cut);
    if (kept + more > allowance) break;
    kept += more;
    cut = userIdx[k];
  }
  return cut;
}

/** A summary of earlier turns, carried at the start of the first kept user message. */
export function withSummary(summary: string, content: string): string {
  return `<conversation_summary>\n${summary}\n</conversation_summary>\n\n${content}`;
}

/**
 * The kept turns after a compaction: older tool output in them goes too (the last three results stay), and the
 * first message carries the new summary in place of any earlier one.
 */
export function keptTurns(tail: readonly Message[], summary: string, tokensOf: (m: Message) => number): Message[] {
  const keepTools = new Set(toolResultsAt(tail).slice(-3));
  const trimmed = tail.map((m, i) =>
    m.role === 'tool' && !keepTools.has(i) && tokensOf(m) > 300
      ? { ...m, content: removedNote(m, 'during compaction') }
      : m,
  );
  trimmed[0] = { ...trimmed[0], content: withSummary(summary, trimmed[0].content.replace(LEADING_SUMMARY, '')) };
  return trimmed;
}
