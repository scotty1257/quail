import { readFileSync } from 'node:fs';
import { historyPath } from '../paths';
import { appendPrivateFile, writePrivateFile } from '../privatefs';
import { promptText } from '../util/text';

/** Input history shared by every session: one JSON string per line (entries can span lines). */
const KEEP = 1000;

export function loadHistory(path = historyPath()): string[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const v = JSON.parse(line);
      // A line saved before keys that arrive together were told apart may hold their control characters.
      if (typeof v === 'string') out.push(promptText(v));
    } catch {}
  }
  // Trim the file now and then so it never grows without bound.
  if (out.length > KEEP * 2) {
    try {
      writePrivateFile(
        path,
        out
          .slice(-KEEP)
          .map((v) => JSON.stringify(v))
          .join('\n') + '\n',
      );
    } catch {}
  }
  return out.slice(-KEEP);
}

/** Longer entries (big pastes) stay in this session's history but aren't written to the shared file. */
const MAX_SAVED = 4000;

export function appendHistory(entry: string, path = historyPath()) {
  if (entry.length > MAX_SAVED) return;
  try {
    appendPrivateFile(path, JSON.stringify(entry) + '\n');
  } catch {}
}

/**
 * Where ↑ and ↓ are: `at` is 0 on the newest message and -1 on the line being typed. `left` keeps what was typed on
 * each of them, so a draft, or a change made to an old message, is still there on the way back.
 */
export interface HistoryWalk {
  at: number;
  left: ReadonlyMap<number, string>;
}

/** On the line being typed, with nothing left behind. */
export const HISTORY_START: HistoryWalk = { at: -1, left: new Map() };

/**
 * One step to an older message (↑) or a newer one (↓), leaving `text` behind: the new place and the text to show
 * there. Undefined when there is nothing that way.
 *
 * Text typed over an old message is a draft: with none waiting on the line being typed it moves there, where ↓ ends
 * up. With one waiting it stays on its message, so neither is lost. A message that was only emptied shows whole again.
 */
export function walkHistory(
  walk: HistoryWalk,
  history: readonly string[],
  text: string,
  step: 'older' | 'newer',
): { walk: HistoryWalk; text: string } | undefined {
  const message = (at: number) => (at < 0 ? '' : history[history.length - 1 - at]);
  const typedOver = !!text && text !== message(walk.at);
  const from = typedOver && !walk.left.get(-1) ? -1 : walk.at;
  const at = from + (step === 'older' ? 1 : -1);
  if (at < -1 || at >= history.length) return undefined;
  const left = new Map(walk.left);
  left.delete(walk.at);
  if (text) left.set(from, text);
  return { walk: { at, left }, text: left.get(at) ?? message(at) };
}
