import type { Message, ToolCall } from 'ollama';
import { LEADING_SUMMARY } from '../attachments';
import type { Config } from '../config';
import { NOTHING_TO_COMPACT } from '../interaction/contextview';
import { LEADING_PROJECT_FILES, type MessagePart, messageParts } from '../interaction/strip';
import { jsonObjectIn } from '../llm/nearjson';
import { estimateDetails, estimateTokens } from '../llm/tokens';
import { resolveToolName } from '../llm/toolnames';
import { ASK_USER } from '../tools/ask';
import { headText, tailText } from '../util/text';
import { isHarnessMessage, kindOf } from './kind';
import type { CarriedReasoning } from './ownreasoning';
import {
  asSent,
  type ReasoningReplay,
  replayedThinking,
  type SentTexts,
  type StoredMessage,
  sending,
  unwrapCall,
  withText,
} from './request';
import { DIGEST_MARK, isCompacted, REMOVED_MARK, ranAs, ranTool } from './storedcall';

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

/** The facts in the model's reply; undefined when it holds no whole JSON object (jsonObjectIn). */
export function parsePinned(raw: string): PinnedFacts | undefined {
  const j = jsonObjectIn(raw);
  if (!j) return undefined;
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
}

/**
 * The newest `cap` of `xs`, oldest first. Facts that differ only in case or punctuation are one: it keeps its first
 * wording and the place of its last mention, so a rule every summary repeats is never the oldest one dropped.
 */
const dedupe = (xs: string[], cap: number) => {
  const facts = new Map<string, string>();
  for (const x of xs) {
    const k = x
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}+#]+/gu, ' ')
      .trim();
    if (!k) continue;
    const wording = facts.get(k) ?? x;
    facts.delete(k);
    facts.set(k, wording);
  }
  return [...facts.values()].slice(-cap);
};

/** New facts win for task and progress; lists accumulate (deduplicated, newest kept when capped). */
export function mergePinned(old: PinnedFacts, next: PinnedFacts): PinnedFacts {
  const files = new Map(old.files.map((f) => [f.path, f]));
  for (const f of next.files) {
    const note = f.note || files.get(f.path)?.note || '';
    files.delete(f.path); // named again: it counts as the newest
    files.set(f.path, { path: f.path, note });
  }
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

/** A message's text cut to `max` characters, head and tail. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.ceil((max * 2) / 3);
  return `${text.slice(0, head)}\n[… ${text.length - max} characters left out …]\n${text.slice(-(max - head))}`;
}

/**
 * Turns about to be dropped, as plain text for a standalone summary request: who said what, the calls made and their
 * output cut short (an output's gist is what matters once its turn is gone), the whole cut to about `maxTokens`.
 * The summary the first message carries is left out: the instruction passes the pinned facts on as they are. So is
 * code mode's project block, which is sent again by itself and would otherwise fill the user's clip.
 */
export function renderTurns(messages: readonly Message[], maxTokens: number, tokens: (t: string) => number): string {
  const lines = messages.flatMap((m, at) => {
    if (m.role === 'tool') {
      const call = callFor(messages, at);
      return [`Output of ${call ? ranTool(call, m.content) : resultTool(m)}:\n${clip(m.content, 1500)}`];
    }
    if (m.role === 'assistant') {
      const calls = (m.tool_calls ?? []).map((c, k) => {
        const { args } = unwrapCall(c.function.name, c.function.arguments);
        const result = messages[at + 1 + k];
        const tool = ranTool(c, result?.role === 'tool' ? result.content : undefined);
        return `Assistant called ${tool} ${clip(JSON.stringify(args ?? {}), 300)}`;
      });
      return [...(m.content.trim() ? [`Assistant: ${clip(m.content.trim(), 4000)}`] : []), ...calls];
    }
    const text = m.content.replace(LEADING_SUMMARY, '').replace(LEADING_PROJECT_FILES, '').trim();
    if (!text) return [];
    return [`${m.role === 'user' ? (isHarnessMessage(m) ? 'quail' : 'User') : 'System'}: ${clip(text, 4000)}`];
  });
  return fitText(lines.join('\n\n'), maxTokens, tokens);
}

/**
 * A standalone request to fold turns that are about to be dropped into the pinned facts: the conversation no longer
 * fits, so the summary that would be a continuation can't be one. The same instruction as a continuation's
 * (compactionPrompt), after the turns themselves, so the model reads the instruction last.
 */
export function droppedTurnsRequest(turns: string, previous: PinnedFacts): Message[] {
  return [
    {
      role: 'user',
      content: `<earlier_turns>\n${turns}\n</earlier_turns>\n\n${compactionPrompt(previous)}`,
    },
  ];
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
  if (outcome === 'nothing') return { text: NOTHING_TO_COMPACT, tone: 'info' };
  if (outcome === 'changed')
    return {
      text: 'The conversation changed while it was being summarized, so it was left as it is. Run /compact again.',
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

/**
 * A message's size as the model will see it: thinking counts only when reasoning is replayed. `headroom` as in
 * estimateTokens: left out, the size errs on the large side. `carried` is the reasoning that goes back with replies of
 * the conversation (carriedReasoning): without it, a reply is taken for its words, which is all of it that a compaction
 * leaves.
 */
export function messageTokens(
  model: string,
  reasoning: ReasoningReplay,
  headroom?: number,
  carried?: CarriedReasoning['replies'],
): (m: Message) => number {
  return (m) => {
    const { content, tool_calls } = asSent(m, model);
    const thinking = reasoning === 'preserve' ? replayedThinking(m, model) : undefined;
    const words = content + (thinking ?? '') + (tool_calls ? JSON.stringify(tool_calls) : '');
    const own = carried?.get(m);
    return estimateTokens(words, { model, headroom }) + (own ? estimateDetails(model, own, { headroom }) : 0);
  };
}

/** The tool a result came from: the one that ran, when the model called it by another name. */
const resultTool = (m: Message): string => ranAs(m.content, m.tool_name ?? '') ?? m.tool_name ?? 'the tool';

/** The note that replaces a tool result whose output was dropped; it tells the model how to get it back. */
function removedNote(m: Message, why: string): string {
  return `${REMOVED_MARK} ${why} (${lineCount(m.content)} lines) — call ${resultTool(m)} again if you still need it]`;
}

const lineCount = (text: string) => text.split('\n').length;

/** Indexes of the tool results in `messages`, oldest first. */
const toolResultsAt = (messages: readonly Message[]) => messages.flatMap((m, i) => (m.role === 'tool' ? [i] : []));

/**
 * Whether a tool result may be removed or digested: one that wasn't yet, and that is not the user's answer to a
 * question. Any other tool can be called again for what it said; asking again is asking the user what they already
 * answered. Several ticked options are long enough to be picked, where one never was.
 */
const isCompactable = (m: Message): boolean =>
  !isCompacted(m.content) && resolveToolName(resultTool(m), new Set([ASK_USER])).name !== ASK_USER;

/**
 * The tool results to compact: from index `from` on, all but the newest `keep` of them, skipping ones that must stay
 * as they are (isCompactable) and ones `big` says are too small to be worth it. The selection the trim (200 tokens)
 * and keptTurns make, so a digest replaces exactly what would otherwise be removed.
 */
export function oldToolOutput(
  messages: readonly Message[],
  o: { from?: number; keep: number; big: (m: Message) => boolean },
): number[] {
  const results = toolResultsAt(messages).filter((i) => i >= (o.from ?? 0));
  return results
    .slice(0, Math.max(0, results.length - o.keep))
    .filter((i) => isCompactable(messages[i]) && o.big(messages[i]));
}

/**
 * The longest digest kept, in characters. Well under both size tests (the trim's 200 tokens, keptTurns'
 * 300), so a digested result stays as it is at the next trim or compaction even without its marker.
 */
export const DIGEST_MAX_CHARS = 800;

/** The text that replaces a tool result with its digest: what it was, how to get it back, then the digest. */
export function digestedNote(m: Message, digest: string): string {
  const tool = resultTool(m);
  return `${DIGEST_MARK}${tool}, compacted from ${lineCount(m.content)} lines — call ${tool} again for the full text]\n${digest}`;
}

/** One tool result to digest: its index in the history (also its id in the request), the call that made it, its text. */
export interface DigestItem {
  id: number;
  tool: string;
  /** The call's arguments as JSON, cut short when long. */
  args: string;
  content: string;
}

/**
 * The call that produced the tool result at `index`: results follow their assistant message in the order of its
 * tool_calls, so the result's place among them names the call.
 */
function callFor(messages: readonly Message[], index: number): ToolCall | undefined {
  let nth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'tool') nth++;
    else if (m.role === 'assistant') {
      return m.tool_calls?.[nth];
    } else return undefined;
  }
  return undefined;
}

/** The results at `indexes`, each with the tool name and arguments of the call that made it. */
export function digestItems(messages: readonly Message[], indexes: readonly number[]): DigestItem[] {
  return indexes.map((i) => {
    const m = messages[i];
    const call = callFor(messages, i);
    const args = call ? JSON.stringify(unwrapCall(call.function.name, call.function.arguments).args ?? {}) : '';
    return {
      id: i,
      tool: call ? ranTool(call, m.content) : (m.tool_name ?? 'tool'),
      args: args.length > 300 ? `${args.slice(0, 300)}…` : args,
      content: m.content,
    };
  });
}

/**
 * `text` cut to about `maxTokens` by keeping its head and tail with a note of what was left out between them: the
 * start of an output names what it is, and the end often holds the result or the error.
 */
export function fitText(text: string, maxTokens: number, tokens: (t: string) => number): string {
  const t = tokens(text);
  if (t <= maxTokens) return text;
  const keep = Math.max(0, Math.floor(((text.length * maxTokens) / t) * 0.9));
  const head = Math.ceil((keep * 2) / 3);
  const tail = keep - head;
  return `${headText(text, head)}\n[… ${text.length - keep} characters left out …]\n${tailText(text, tail)}`;
}

/** A text shortenMessages took the middle out of: what the user knows it as, and how many characters went. */
export interface LeftOut {
  name: string;
  chars: number;
  of: number;
}

/** `value` with `change` applied to every string in it. */
function mapStrings(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, change));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, change)]));
}

/** Shortens one text of a message; `name` is what the owner knows it as, and `own` whether they wrote it. */
type Shorten = (text: string, name: string, own: boolean) => string;

/**
 * What a request would carry for `m` with each text in it passed through `change`: what it says, without the blocks
 * and tags that have to stay whole (messageParts), and each string in its tool calls' arguments.
 */
function mapTexts(m: Message, change: Shorten): SentTexts {
  const name = messageName(m);
  const parts: MessagePart[] = m.role === 'user' ? messageParts(m.content) : [{ text: m.content, from: 'added' }];
  const content = parts.map((p) => {
    if (p.from === 'tag') return p.text;
    const own = p.from === 'owner' && name === OWNER_MESSAGE;
    return change(p.text, p.name ?? name, own);
  });
  const calls = m.tool_calls?.map((c) => {
    const shorter = (text: string) => change(text, `a ${c.function.name} call`, false);
    const args = mapStrings(c.function.arguments, shorter) as Record<string, unknown>;
    return { ...c, function: { ...c.function, arguments: args } };
  });
  return { content: content.join(''), ...(calls ? { tool_calls: calls } : {}) };
}

/** The size that caps `sizes` so they add up to `room`: only those over it shrink, so the short ones stay whole. */
function capFor(sizes: readonly number[], room: number): number {
  let left = room;
  const ascending = [...sizes].sort((a, b) => a - b);
  for (const [i, size] of ascending.entries()) {
    const share = left / (ascending.length - i);
    if (size > share) return share;
    left -= size;
  }
  return Number.POSITIVE_INFINITY;
}

/** The shortest a text is cut to, in tokens: enough to say what it was. */
const SHORTEST_CUT = 60;

/**
 * `messages` cut to about `room` tokens by leaving the middle of the longest texts out of what requests carry for them
 * to `model` (StoredMessage.sentTo), and what was left out. The owner's own words are cut last, and only by what the rest at its
 * shortest doesn't free. The last resort for a conversation that is longer than the context window as it is: a text
 * says where it was cut (fitText), and the messages themselves keep every word. It starts from those, so cutting a
 * second time doesn't cut what is left of the first. `sizeOf` is the size of a message and `tokens` of a text, on the
 * same scale.
 */
export function shortenMessages<M extends Message>(
  messages: readonly M[],
  room: number,
  sizeOf: (m: Message) => number,
  tokens: (text: string) => number,
  model: string,
): { messages: M[]; left: LeftOut[] } {
  const whole = messages.map(withoutSent).map((m) => sizedTexts(m, sizeOf, tokens));
  const sizesOf = (own: boolean) => whole.flatMap((w) => w.texts.filter((t) => t.own === own).map((t) => t.size));
  const sizes = { own: sizesOf(true), other: sizesOf(false) };
  const fixed = sum(whole.map((w) => w.fixed));
  const otherCap = Math.max(SHORTEST_CUT, capFor(sizes.other, room - fixed - sum(sizes.own)));
  const others = sum(sizes.other.map((n) => Math.min(n, otherCap)));
  const ownCap = Math.max(SHORTEST_CUT, capFor(sizes.own, room - fixed - others));
  const left: LeftOut[] = [];
  const shortened = whole.map(({ m, sizeIn }, at) => {
    let cut = false;
    const sent = mapTexts(m, (text, name, own) => {
      const fitted = fitText(text, own ? ownCap : otherCap, sizeIn);
      if (fitted.length >= text.length) return text;
      cut = true;
      left.push({ name, chars: text.length - fitted.length, of: text.length });
      return fitted;
    });
    return sending(messages[at], model, cut ? sent : undefined);
  });
  return { messages: shortened, left };
}

/** A message with the sizes of what can be cut from it, its texts, and of what can't. */
interface SizedTexts<M> {
  m: M;
  /** What can't be cut: a summary in front of a message, the JSON around a call's arguments. */
  fixed: number;
  texts: { own: boolean; size: number }[];
  /** The size of a text where it stands in this message. */
  sizeIn: (text: string) => number;
}

/**
 * The sizes of a message's texts, which add up to the message's own: a text in a call is JSON there, and takes about
 * half as many tokens again as it does by itself.
 */
function sizedTexts<M extends Message>(
  m: M,
  sizeOf: (m: Message) => number,
  tokens: (text: string) => number,
): SizedTexts<M> {
  const texts: SizedTexts<M>['texts'] = [];
  const emptied = mapTexts(m, (text, _, own) => {
    texts.push({ own, size: tokens(text) });
    return '';
  });
  const fixed = sizeOf({ ...m, ...emptied });
  // Not below 0: with little to cut, an estimate that takes the rest for another kind of text can come out larger.
  const scale = Math.max(0, sizeOf(m) - fixed) / Math.max(1, sum(texts.map((t) => t.size)));
  return {
    m,
    fixed,
    texts: texts.map(({ own, size }) => ({ own, size: size * scale })),
    sizeIn: (text) => tokens(text) * scale,
  };
}

const sum = (ns: readonly number[]) => ns.reduce((a, n) => a + n, 0);

/** `m` as it was before anything was left out of what requests carry for it. */
function withoutSent<M extends Message>(m: M): M {
  if (!(m as StoredMessage).sentTo) return m;
  const { sentTo: _, ...whole } = m as M & StoredMessage;
  return whole as unknown as M;
}

const OWNER_MESSAGE = 'your message';

/** What the user knows a message as. */
function messageName(m: Message): string {
  if (m.role === 'tool') return `the output of ${m.tool_name ?? 'a tool'}`;
  if (m.role === 'assistant') return 'a reply';
  const kind = kindOf(m);
  if (kind === 'shell') return 'the output of a ! command';
  return kind === 'harness' ? "one of quail's own messages" : OWNER_MESSAGE;
}

/** What to tell the user after shortenMessages: which texts lost their middle, the largest loss first. */
export function leftOutNotice(left: readonly LeftOut[], model: string, window: number): string {
  const n = (x: number) => x.toLocaleString('en-US');
  const largest = [...left].sort((a, b) => b.chars - a.chars);
  const shown = largest.slice(0, 3).map((l) => `${l.name} (${n(l.chars)} of ${n(l.of)} characters)`);
  const more = largest.length - shown.length;
  if (more > 0) shown.push(`${more} more`);
  const list = shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0];
  const advice = left.some((l) => l.name === OWNER_MESSAGE)
    ? ' To have all of it read, send it in parts or save it to a file and ask about that.'
    : '';
  return `Too long for ${model}'s context window (${n(window)} tokens), so quail left out the middle of ${list}.${advice}`;
}

/**
 * Items grouped into requests of at most `maxTokens` of output each (an item over it alone is cut to fit, head and
 * tail), and at most `perBatch` items, so the reply's digests fit the decode cap too.
 */
export function digestBatches(
  items: readonly DigestItem[],
  maxTokens: number,
  tokens: (t: string) => number,
  perBatch = 6,
): DigestItem[][] {
  const batches: DigestItem[][] = [];
  let batch: DigestItem[] = [];
  let used = 0;
  for (const item of items) {
    const fitted = { ...item, content: fitText(item.content, maxTokens, tokens) };
    const size = tokens(fitted.content);
    if (batch.length && (used + size > maxTokens || batch.length >= perBatch)) {
      batches.push(batch);
      batch = [];
      used = 0;
    }
    batch.push(fitted);
    used += size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export const DIGEST_SCHEMA = {
  type: 'object',
  properties: {
    digests: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'integer' }, digest: { type: 'string' } },
        required: ['id', 'digest'],
      },
    },
  },
  required: ['digests'],
};

/**
 * A standalone request for the digests of `items`: not a continuation of the conversation, because a digest is asked
 * for when the conversation no longer fits. Each output carries the call that made it, so the digest can say what
 * was read or run.
 */
export function digestRequest(items: readonly DigestItem[]): Message[] {
  const system = [
    'You compact old tool output from a coding session so the session can go on with less context.',
    `For each output, write a digest of at most ${Math.floor(DIGEST_MAX_CHARS * 0.75)} characters that keeps what is needed to continue the work:`,
    '- key facts, numbers, names, file paths and line numbers',
    '- errors and failures, word for word when short',
    '- what the output shows or rules out',
    'Leave out everything else. Plain text, no preamble, no Markdown headings.',
    'Answer as JSON: {"digests":[{"id":<the output id>,"digest":"..."}]}, one entry for each output.',
  ].join('\n');
  const outputs = items
    .map(
      (it) =>
        `<output id="${it.id}" tool="${it.tool}"${it.args ? ` call=${JSON.stringify(it.args)}` : ''}>\n${it.content}\n</output>`,
    )
    .join('\n\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: `${outputs}\n\nWrite the digests for the outputs above as JSON.` },
  ];
}

/**
 * The digests in the model's reply (jsonObjectIn), by id, for the ids that were asked for. A missing, empty or
 * unknown entry is left out (its output falls back to the removal note). Long digests are cut to DIGEST_MAX_CHARS.
 */
export function parseDigests(raw: string, ids: ReadonlySet<number>): Map<number, string> {
  const out = new Map<number, string>();
  const list = jsonObjectIn(raw)?.digests;
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    const e = entry as { id?: unknown; digest?: unknown };
    const id = typeof e?.id === 'string' ? Number(e.id) : e?.id;
    if (typeof id !== 'number' || !ids.has(id) || typeof e.digest !== 'string') continue;
    const digest = e.digest.trim();
    if (!digest) continue;
    out.set(id, digest.length > DIGEST_MAX_CHARS ? `${digest.slice(0, DIGEST_MAX_CHARS - 1)}…` : digest);
  }
  return out;
}

/**
 * The history with each result at `indexes` replaced: by its digest when `digests` has one and it is smaller than the
 * output (a digest that isn't would free nothing), otherwise by the removal note (`why` says when it was removed).
 * Returns the tokens freed too, in requests to `model`.
 */
export function withDigests(
  messages: readonly Message[],
  indexes: readonly number[],
  digests: ReadonlyMap<number, string>,
  why: string,
  tokens: (text: string) => number,
  model?: string,
): { messages: Message[]; freed: number } {
  const at = new Set(indexes);
  let freed = 0;
  const out = messages.map((m, i) => {
    if (!at.has(i)) return m;
    const digest = digests.get(i);
    const digested = digest && digestedNote(m, digest);
    const size = tokens(asSent(m, model).content);
    const content = digested && tokens(digested) < size ? digested : removedNote(m, why);
    freed += Math.max(0, size - tokens(content));
    return { ...withoutSent(m), content };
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

/** Where the latest turn starts: every compaction keeps it. 0 when there is no user message. */
export function latestTurn(messages: readonly Message[]): number {
  return turnStarts(messages).at(-1) ?? 0;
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
 * The kept turns after a compaction: older tool output in them goes too (the last three results stay, and so does
 * every answer of the user's, see isCompactable), and the first message carries the new summary in place of any
 * earlier one.
 */
export function keptTurns(tail: readonly Message[], summary: string, tokensOf: (m: Message) => number): Message[] {
  const keepTools = new Set(toolResultsAt(tail).slice(-3));
  const trimmed = tail.map((m, i) =>
    m.role === 'tool' && !keepTools.has(i) && isCompactable(m) && tokensOf(m) > 300
      ? { ...withoutSent(m), content: removedNote(m, 'during compaction') }
      : m,
  );
  trimmed[0] = withText(trimmed[0], (content) => withSummary(summary, content.replace(LEADING_SUMMARY, '')));
  return trimmed;
}
