/** How far apart two turns' first words are along VERBS: prime to its length, so turns visit every word. */
const TURN_STRIDE = 7;

/**
 * Where a turn's busy words start along VERBS (see verbAt in src/art/motion.ts): a hash of the conversation, so
 * conversations start on different words, stepped on by the turn, so each turn starts on another. The same
 * conversation and turn always give the same seed, so a redraw keeps the word. The terminal picks at random.
 */
export function busySeed(sessionId: string, turn: number): number {
  let hash = 2166136261;
  for (let i = 0; i < sessionId.length; i++) hash = Math.imul(hash ^ sessionId.charCodeAt(i), 16777619);
  return (hash >>> 0) + turn * TURN_STRIDE;
}

/**
 * How long a held busy line waits before it shows, in milliseconds. After an answer's last word the turn usually
 * ends within a few frames, and a line that flashed in that gap was the complaint; a Stop hook or an automatic check
 * that runs after the answer takes seconds and sends nothing while it runs, and must not look idle.
 */
export const BUSY_HOLD_MS = 600;

/**
 * What the busy line (the spinner and the turn's verb) does under the transcript.
 *
 * `shown` while a turn runs and nothing else on the page says so: quail waits for the first token, thinks, or runs
 * a tool; and again when the turn goes on after some words (the reply called tools, or a new model request went
 * out).
 *
 * `hidden` when no turn runs; while the last block is an answer receiving text, because the words arriving already
 * say quail is working and the gradient beside them only distracts; while an approval waits, since then quail is
 * waiting for the owner; and while a chat turn's activity line is running, which already twinkles and names the
 * step: one line moves, not two.
 *
 * `held` once the answer is complete and the turn has not ended: the line shows only if that lasts BUSY_HOLD_MS.
 */
export function busyLineState(o: {
  busy: boolean;
  approvalWaiting: boolean;
  /** A model request is out and nothing has come back yet (the store's `awaiting`). */
  awaiting: boolean;
  /** An activity line is running (chat and ask; see hasRunningActivity). It is animated, so this line gives way. */
  activityRunning: boolean;
  blocks: readonly { kind: string; streaming?: boolean; text?: string; toolCalls?: readonly string[] }[];
}): 'shown' | 'held' | 'hidden' {
  if (!o.busy || o.approvalWaiting || o.activityRunning) return 'hidden';
  if (o.awaiting) return 'shown';
  const last = o.blocks.at(-1);
  if (last?.kind !== 'assistant' || (last.text ?? '').trim() === '') return 'shown';
  if (last.streaming === true) return 'hidden';
  return (last.toolCalls?.length ?? 0) > 0 ? 'shown' : 'held';
}
