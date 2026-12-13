import { VERBS } from '../../src/art/motion';

/**
 * The terminal's own busy word for a turn ("Pecking", "Foraging", …), wrapping round the list and tolerating
 * negatives. The terminal picks one at random each turn; the browser picks by turn, so a redraw keeps the same word.
 */
export const busyVerb = (turn: number): string => VERBS[((turn % VERBS.length) + VERBS.length) % VERBS.length];

/**
 * Whether the busy line (the spinner and the turn's verb) shows under the transcript. It shows while a turn runs and
 * nothing else on the page says so: quail waits for the first token, thinks, or runs a tool. It hides while the last
 * block is an answer receiving text, because the words arriving already say quail is working and the gradient beside
 * them only distracts. It stays hidden through the moment between the answer's last word and the turn's end, where
 * it would flash under a finished answer; it shows again when the turn goes on (the reply called tools, or a new
 * model request went out). It also hides while an approval waits, since then quail is waiting for the owner, and
 * while a chat turn's activity line is running, which already twinkles and names the step: one line moves, not two.
 */
export function showsBusyLine(o: {
  busy: boolean;
  approvalWaiting: boolean;
  /** A model request is out and nothing has come back yet (the store's `awaiting`). */
  awaiting: boolean;
  /** An activity line is running (chat and ask; see hasRunningActivity). It is animated, so this line gives way. */
  activityRunning: boolean;
  blocks: readonly { kind: string; streaming?: boolean; text?: string; toolCalls?: readonly string[] }[];
}): boolean {
  if (!o.busy || o.approvalWaiting || o.activityRunning) return false;
  if (o.awaiting) return true;
  const last = o.blocks.at(-1);
  if (last?.kind !== 'assistant' || (last.text ?? '').trim() === '') return true;
  return last.streaming !== true && (last.toolCalls?.length ?? 0) > 0;
}
