import chalk from 'chalk';
import { titleFrom } from '../agent/revise';
import type { Config } from '../config';
import { type Input, queueLabel, savedQueue } from '../engine/input';
import { unsentNote } from '../interaction/followups';
import * as store from '../store/db';
import { theme } from '../style';
import { truncateEnd } from '../ui/graphemes';
import { countOf } from '../util/count';
import { tildify } from '../util/format';
import { wholeNumber } from '../util/number';
import { displayText } from '../util/text';
import type { CliArgs } from './args';
import { fail, failWhenPrinted } from './fail';

/** Where a listed row's title starts: two spaces, the 8-character id, the mode, and the two spaces after each. */
const TITLE_COLUMN = 18;

/** What `quail sessions prune` says: how many went, and how many as old it kept because they are pinned. */
function pruneLine(deleted: number, keptPinned: number, days: number): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const went = `Deleted ${plural(deleted, 'session')} older than ${plural(days, 'day')}.`;
  if (!keptPinned) return went;
  const them = keptPinned === 1 ? 'it' : 'them';
  return `${went} Kept ${plural(keptPinned, 'pinned session')} that old: unpin ${them} to let prune delete ${them}.`;
}

/** A waiting message as typed, and how many images went with it: "What is this? (with 1 image)". */
function waitingLine(message: Input): string {
  const words = queueLabel(message);
  if (!message.images?.length) return words;
  const images = countOf(message.images.length, 'image');
  return words ? `${words} (with ${images})` : `(${images})`;
}

/**
 * Runs `remove`, which deletes conversations, and returns the messages that still waited in the ones that are gone.
 * They are printed as not sent, so another window that has one open may not send it (store.claimMessages). One
 * transaction, or that window could send one between the two.
 */
function removing<T>(remove: () => T): { removed: T; unsent: Input[] } {
  return store.inTransaction(() => {
    const queues = store.savedQueues();
    const removed = remove();
    const unsent = queues.flatMap(({ id, uid, queued }) => {
      if (store.hasSession(id)) return [];
      const queue = savedQueue(queued);
      store.claimMessages(uid, queue);
      return queue;
    });
    return { removed, unsent };
  });
}

/** Prints what `removing` returned. Neither `rm` nor `prune` asks first, so nothing else has the words now. */
function printUnsent(unsent: Input[]) {
  const waiting = unsent.map(waitingLine);
  const note = unsentNote(waiting);
  const were = waiting.length === 1 ? 'was' : 'were';
  if (note) console.log(`${countOf(waiting.length, 'message')} ${were} still waiting there, ${note}`);
}

/** `quail sessions [list [n] | search <words> | rm <id…> | prune <days>]`. */
export function sessionsCommand(_config: Config, { rest }: CliArgs) {
  return sessions(rest);
}

async function sessions(args: string[]) {
  const [action = 'list', ...rest] = args;
  const dim = chalk.hex(theme.faint);
  const ago = (ms: number) => {
    const d = (Date.now() - ms) / 86_400_000;
    return d < 1 / 24 ? 'just now' : d < 1 ? `${Math.round(d * 24)}h ago` : `${Math.round(d)}d ago`;
  };
  if (action === 'search' && !rest.length) fail('Usage: quail sessions search <words>');
  store.repairTitles(titleFrom);
  if (action === 'list' || action === 'search' || /^\d+$/.test(action)) {
    // `search` always searches, even for a number; `list 5` and `sessions 5` limit the list, `list <words>` searches.
    const numeric = (w?: string) => w !== undefined && /^\d+$/.test(w);
    const words = action === 'list' && numeric(rest[0]) ? rest.slice(1) : rest;
    const asked = numeric(action) ? action : action === 'list' && numeric(rest[0]) ? rest[0] : '20';
    const n = wholeNumber(asked, 1);
    if (n === undefined) fail(`quail sessions list takes a whole number from 1 up (got "${asked}").`);
    const rows = store.describeSessions(
      words.length ? await store.searchSessions(words.join(' '), n) : store.listSessions(undefined, n),
    );
    const { count } = store.sessionStats();
    if (!rows.length)
      return console.log(dim(count ? `  No sessions mention “${words.join(' ')}”.` : '  No sessions yet.'));
    // A terminal cuts the line under a title at its width, counted in columns (a CJK character or an emoji takes two);
    // piped output keeps the whole sentence.
    const room = process.stdout.columns ? process.stdout.columns - TITLE_COLUMN - 1 : Number.POSITIVE_INFINITY;
    for (const r of rows) {
      console.log(
        `  ${chalk.hex(theme.accent)(r.id.slice(0, 8))}  ${r.mode.padEnd(4)}  ${displayText(r.title ?? 'untitled')
          .slice(0, 60)
          .padEnd(60)}  ${dim(`${ago(r.updated)} · ${displayText(tildify(r.cwd))}`)}`,
      );
      const under = store.lineUnder(r);
      if (under) console.log(dim(`${' '.repeat(TITLE_COLUMN)}${truncateEnd(displayText(under), room)}`));
    }
    console.log(
      dim(
        `\n  ${rows.length} of ${count} · resume with quail -r <id> · quail sessions rm <id> · quail sessions prune <days>`,
      ),
    );
    return;
  }
  if (action === 'rm' || action === 'delete') {
    if (!rest.length) fail('Usage: quail sessions rm <id> [<id>…] (the first 8 characters are enough)');
    const { removed, unsent } = removing(() => store.deleteSessions(rest));
    const { deleted, ambiguous, missing } = removed;
    if (deleted) console.log(`Deleted ${deleted} session${deleted === 1 ? '' : 's'}.`);
    printUnsent(unsent);
    const kept = [
      ...ambiguous.map(
        ({ prefix, ids }) =>
          `"${prefix}" matches ${ids.length} sessions (${ids.join(', ')}); give more characters of the one to delete.`,
      ),
      ...missing.map((prefix) =>
        prefix.length < store.MIN_ID_PREFIX
          ? `No session matches ${prefix}. Give at least the first ${store.MIN_ID_PREFIX} characters of the id.`
          : `No session matches ${prefix}. quail sessions lists them, and quail sessions search <words> finds one.`,
      ),
    ];
    if (kept.length) failWhenPrinted(kept.join('\n'));
    return;
  }
  if (action === 'prune') {
    const days = wholeNumber(rest[0], 1);
    if (days === undefined)
      fail('Usage: quail sessions prune <days> — deletes sessions not used for that many days, except pinned ones');
    const { removed, unsent } = removing(() => store.pruneSessions(days));
    console.log(pruneLine(removed.deleted, removed.keptPinned, days));
    return printUnsent(unsent);
  }
  fail('Usage: quail sessions [list [n] | search <words> | rm <id…> | prune <days>]');
}
