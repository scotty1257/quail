import chalk from 'chalk';
import { stripContext } from '../attachments';
import type { Config } from '../config';
import * as store from '../store/db';
import { tildify } from '../ui/components';
import { theme } from '../ui/theme';
import type { CliArgs } from './args';
import { fail } from './fail';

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
    const rows =
      rest.length && !/^\d+$/.test(rest[0])
        ? store.searchSessions(rest.join(' '), n)
        : store.listSessions(undefined, n);
    if (!rows.length) return console.log(dim('  No sessions yet.'));
    const { count } = store.sessionStats();
    for (const r of rows)
      console.log(
        `  ${chalk.hex(theme.accent)(r.id.slice(0, 8))}  ${r.mode.padEnd(4)}  ${(r.title ?? 'untitled').slice(0, 60).padEnd(60)}  ${dim(`${ago(r.updated)} · ${tildify(r.cwd)}`)}`,
      );
    console.log(
      dim(
        `\n  ${rows.length} of ${count} · resume with quail -r <id> · quail sessions rm <id> · quail sessions prune <days>`,
      ),
    );
    return;
  }
  if (action === 'rm' || action === 'delete') {
    if (!rest.length) fail('Usage: quail sessions rm <id> [<id>…] (the first 8 characters are enough)');
    const n = store.deleteSessions(rest);
    return console.log(
      n ? `Deleted ${n} session${n === 1 ? '' : 's'}.` : 'No session matched (ids need at least 4 characters).',
    );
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
