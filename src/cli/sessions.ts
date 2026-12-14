import chalk from 'chalk';
import { stripContext } from '../attachments';
import type { Config } from '../config';
import * as store from '../store/db';
import { theme } from '../style';
import { truncateEnd } from '../ui/graphemes';
import { tildify } from '../util/format';
import type { CliArgs } from './args';
import { fail } from './fail';

/** Where a listed row's title starts: two spaces, the 8-character id, the mode, and the two spaces after each. */
const TITLE_COLUMN = 18;

/** `quail sessions [list [n] | search <words> | rm <id…> | prune <days>]`. */
export function sessionsCommand(_config: Config, { rest }: CliArgs) {
  return sessions(rest);
}

function sessions(args: string[]) {
  const [action = 'list', ...rest] = args;
  const dim = chalk.hex(theme.faint);
  const ago = (ms: number) => {
    const d = (Date.now() - ms) / 86_400_000;
    return d < 1 / 24 ? 'just now' : d < 1 ? `${Math.round(d * 24)}h ago` : `${Math.round(d)}d ago`;
  };
  store.repairTitles(stripContext);
  if (action === 'list' || /^\d+$/.test(action)) {
    const n = Number(/^\d+$/.test(action) ? action : (rest[0] ?? 20)) || 20;
    const rows = store.describeSessions(
      rest.length && !/^\d+$/.test(rest[0])
        ? store.searchSessions(rest.join(' '), n)
        : store.listSessions(undefined, n),
    );
    if (!rows.length) return console.log(dim('  No sessions yet.'));
    const { count } = store.sessionStats();
    // A terminal cuts the description at its width, counted in columns (a CJK character or an emoji takes two);
    // piped output keeps the whole sentence.
    const room = process.stdout.columns ? process.stdout.columns - TITLE_COLUMN - 1 : Number.POSITIVE_INFINITY;
    for (const r of rows) {
      console.log(
        `  ${chalk.hex(theme.accent)(r.id.slice(0, 8))}  ${r.mode.padEnd(4)}  ${(r.title ?? 'untitled').slice(0, 60).padEnd(60)}  ${dim(`${ago(r.updated)} · ${tildify(r.cwd)}`)}`,
      );
      if (r.description) console.log(dim(`${' '.repeat(TITLE_COLUMN)}${truncateEnd(r.description, room)}`));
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
    const { deleted, ambiguous } = store.deleteSessions(rest);
    if (deleted) console.log(`Deleted ${deleted} session${deleted === 1 ? '' : 's'}.`);
    for (const { prefix, ids } of ambiguous)
      console.log(
        `"${prefix}" matches ${ids.length} sessions (${ids.join(', ')}); give more characters of the one to delete.`,
      );
    if (!deleted && !ambiguous.length) console.log('No session matched (ids need at least 4 characters).');
    return;
  }
  if (action === 'prune') {
    const days = Number(rest[0]);
    if (!Number.isFinite(days) || days < 1)
      fail('Usage: quail sessions prune <days> — deletes sessions not used for that many days');
    const n = store.pruneSessions(days);
    return console.log(`Deleted ${n} session${n === 1 ? '' : 's'} older than ${days} day${days === 1 ? '' : 's'}.`);
  }
  if (action === 'search') return sessions(['list', ...rest]);
  fail('Usage: quail sessions [list [n] | search <words> | rm <id…> | prune <days>]');
}
