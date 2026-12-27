import { firstCharacters } from '../interaction/text';
import { cutIsClean, findTurn, type Refusal, type Revisable, refusal } from './revise';

/**
 * Forking a conversation (/fork): a copy of it, or of its start, that goes on by itself. This module is the analysis,
 * as pure functions; Session.saveFork writes the copy and src/interaction/lifecycle.ts makes the Session that goes on
 * in it.
 */

/**
 * How many messages a fork at message `number` keeps: up to the owner's next message, so with its answer and the
 * checks and `!` runs that followed it. Numbers are those of /edit and /delete (findTurn), and what those refuse is
 * refused here.
 */
export function forkPoint(s: Revisable, number: number): { ok: true; count: number } | Refusal {
  const found = findTurn(s, number, 'fork');
  if (!found.ok) return found;
  const next = found.turns[found.turns.indexOf(found.turn) + 1];
  if (!next) return { ok: true, count: s.messages.length };
  if (cutIsClean(s.messages, next.index)) return { ok: true, count: next.index };
  return refusal(
    'shape',
    `quail could not tell where message ${number}’s turn ends in this conversation, so nothing was copied. /fork alone copies all of it.`,
  );
}

/** How much of a long title is kept in front of the mark, inside the 120 characters a title has (sessionTitle). */
const FORKED_TITLE_CHARS = 100;
const FORK_MARK = / \(fork(?: (\d+))?\)$/;

/**
 * The title of a copy of the conversation titled `title`: `X (fork)`, and for a copy of that one `X (fork 2)`, so the
 * marks count instead of piling up. One with no title yet stays so, for its next message to name.
 */
export function forkTitle(title: string | null): string | null {
  if (title === null) return null;
  const mark = FORK_MARK.exec(title);
  const own = firstCharacters(mark ? title.slice(0, mark.index) : title, FORKED_TITLE_CHARS);
  return mark ? `${own} (fork ${Number(mark[1] ?? 1) + 1})` : `${own} (fork)`;
}
