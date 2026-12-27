import chalk from 'chalk';
import type { Config } from '../config';
import { manageSchedules, noSchedulesHere, typedAs } from '../schedule/manage';
import type { ScheduleRow } from '../schedule/state';
import { theme } from '../style';
import { wholeNumber } from '../util/number';
import { displayText } from '../util/text';
import type { CliArgs } from './args';
import { failWhenPrinted } from './fail';
import { say } from './print';

/** The word launchd starts a run with (`quail schedule fire 3`). Not in the help: `run` starts one for its owner. */
export const FIRE = 'fire';

/** `quail schedule [add|run|rm]`: prompts that launchd has quail ask at set times (src/schedule/manage.ts). */
export async function scheduleCommand(config: Config, { rest }: CliArgs): Promise<void> {
  const nowhere = noSchedulesHere();
  if (nowhere) return failWhenPrinted(nowhere);
  if (rest[0] === FIRE) return fire(config, rest[1]);
  const outcome = manageSchedules(rest, config, typedAs('quail schedule'));
  if ('rows' in outcome) return say(listText(outcome.rows));
  if (!outcome.ok) return failWhenPrinted(outcome.text);
  say(`${chalk.hex(theme.ok)('✓')} ${outcome.text}`);
}

/** How long a run that was told to stop has to do it. */
const STOP_GRACE_MS = 60_000;

/** Runs one and leaves, whatever is still open: a server's connection, or a read of a disk that never answers. */
async function fire(config: Config, number: string | undefined): Promise<void> {
  const id = wholeNumber(number, 1);
  if (id === undefined) return failWhenPrinted('Which schedule? Use quail schedule run with a number from the list.');
  const { fireSchedule, RUN_LIMIT_MS } = await import('../schedule/run');
  const { shutdown } = await import('../shutdown');
  const { closeDb } = await import('../store/db');
  shutdown.install(process);
  setTimeout(() => process.exit(1), RUN_LIMIT_MS + STOP_GRACE_MS).unref();
  await fireSchedule(config, id);
  closeDb();
  process.exit(0);
}

const EMPTY = [
  'No schedules yet. Make one that answers in a new conversation, at the times you give:',
  '  quail schedule add "weekdays 8:00" "What\'s on today, and what is due?"',
].join('\n');

/** The schedules, two lines each. The prompts and the reasons are made safe: a reason can quote a server. */
export function listText(rows: ScheduleRow[]): string {
  if (!rows.length) return EMPTY;
  const dim = chalk.hex(theme.faint);
  const digits = Math.max(...rows.map((r) => String(r.id).length));
  const wide = Math.max(...rows.map((r) => r.timing.length));
  return rows
    .map((r) => {
      const open = r.session ? ` (quail -r ${r.session.slice(0, 8)})` : '';
      const state = displayText(`${r.next} · ${r.last}${open}`);
      return [
        `${String(r.id).padStart(digits)}  ${chalk.bold(r.timing.padEnd(wide))}  ${displayText(r.prompt)}`,
        `${' '.repeat(digits)}  ${r.wrong ? chalk.hex(theme.warn)(state) : dim(state)}`,
      ].join('\n');
    })
    .join('\n');
}
