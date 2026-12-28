import { type Config, DEFAULTS, quietAt } from '../config';
import { readHours } from '../config/check';
import { nextRun } from '../schedule/when';

/** Why the owner is asked about something that would wait until it is of no use any more. */
export const GOES_TOO_LATE = 'It would go out too late: quail waits first, so you can stop it.';

/** When the quiet hours end, or `now` outside of them. A hold that begins in them counts from there (01-core.md, 4.5). */
export function quietEnds(config: Config, now: number): number {
  const hours = readHours(config.assistant.quietHours) ?? readHours(DEFAULTS.assistant.quietHours);
  if (!hours || !quietAt(config, now)) return now;
  const at = { days: [0, 1, 2, 3, 4, 5, 6], hour: Math.floor(hours.until / 60), minute: hours.until % 60 };
  return nextRun({ text: 'daily', at }, new Date(now)).getTime();
}
