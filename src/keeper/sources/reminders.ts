import { FROM_THE_APPS, type OpenReminder, openReminders } from '../../apple';
import type { Config } from '../../config';
import { type Reminder, type RemindersSeen, remindersDiff, remindersSeen } from '../agenda';
import type { KeeperParts, Source } from '../types';
import { answerOf, MINUTE_MS, sourceThatLooks } from './looks';

/**
 * The Reminders app, by AppleScript every 5 minutes. It keeps the open reminders whole, and a row of the inbox says what
 * changed. Its rows never name who wrote one: anybody the owner shares a list with can.
 */

const LOOK_MS = 5 * MINUTE_MS;

const asKept = ({ id, title, list, due }: OpenReminder): Omit<Reminder, 'rev'> => ({
  ...{ external: id, title, list },
  ...(due && { due: due.getTime() }),
});

export function remindersSource(_config: Config, parts: KeeperParts): Source {
  return sourceThatLooks('reminders', ['calendar'], parts, ({ cursor, write, health, signal }) => {
    let last = remindersSeen(cursor);
    return async () => {
      const looked = parts.now();
      const open = await answerOf('Reminders', openReminders(signal), health);
      const found = remindersDiff(last?.open ?? [], open.map(asKept), looked);
      const seen: RemindersSeen = { looked, open: found.open };
      // The first look only takes its bearings.
      write(last ? found.rows.map((row) => ({ ...row, label: FROM_THE_APPS })) : [], seen);
      health({ state: 'ok' });
      last = seen;
      return LOOK_MS;
    };
  });
}
