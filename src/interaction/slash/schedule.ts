import { manageSchedules, noSchedulesHere, typedAs } from '../../schedule/manage';
import type { ScheduleRow } from '../../schedule/state';
import { literalMarkdown } from '../../util/literalmarkdown';
import { surface } from '../../util/surface';
import type { CommandContext } from './host';

const ON_THE_MAC =
  'Schedules run on the Mac: launchd starts them there. Type /schedule in the terminal or in Quail.app, or run `quail schedule` in a shell on it.';

const NONE = [
  'No schedules yet. Make one that answers in a new conversation, at the times you give:',
  '`/schedule add "weekdays 8:00" "What\'s on today, and what is due?"`',
].join('\n\n');

/** /schedule: what `quail schedule` does (src/schedule/manage.ts), for someone who is at the Mac it is about. */
export function cmdSchedule({ host, args }: CommandContext): void {
  const nowhere = surface() === 'web' || !host.atThisMachine ? ON_THE_MAC : noSchedulesHere();
  if (nowhere) {
    host.notice(nowhere, 'warn');
    return;
  }
  const outcome = manageSchedules([args.trim()], host.session().config, typedAs('/schedule'));
  if ('rows' in outcome) host.say(outcome.rows.length ? scheduleList(outcome.rows) : NONE);
  else host.notice(outcome.text, outcome.ok ? 'ok' : 'warn');
}

const scheduleList = (rows: ScheduleRow[]) => `**Schedules**\n\n${rows.map(scheduleItem).join('\n')}`;

function scheduleItem(r: ScheduleRow): string {
  const state = literalMarkdown(`${r.next} · ${r.last}`);
  return `- \`${r.id}\` **${r.timing}** ${literalMarkdown(r.prompt)}  \n  ${r.wrong ? `⚠ ${state}` : `_${state}_`}`;
}
