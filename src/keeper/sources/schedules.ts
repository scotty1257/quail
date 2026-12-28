import { OWNER_SAID } from '../../autonomy/label';
import type { Config } from '../../config';
import { listSchedules, type Schedule } from '../../store/schedules';
import type { KeeperParts, NewItem, Source } from '../types';

/**
 * The schedules that have ended (`quail schedule`). launchd runs them in processes of their own, which write their end
 * in the database. It catches up from nothing: what ended while nobody watched is on the schedules' own page.
 */

const LOOK_MS = 30_000;

/** When each last ended, by its number. */
type Ends = ReadonlyMap<number, number | null>;

const endsOf = (schedules: readonly Schedule[]): Ends => new Map(schedules.map(({ id, ended }) => [id, ended]));

/**
 * What one that ended is as news. Why it failed is left out: that can be the words of a server, and all that is here is
 * the owner's.
 */
const endedItem = ({ id, prompt, failure, session }: Schedule, ended: number): NewItem => ({
  source: 'schedules',
  external: `schedule:${id}`,
  rev: String(ended),
  kind: 'schedule.ended',
  at: ended,
  title: prompt.trim().split('\n')[0],
  data: { schedule: id, failed: failure !== null, session },
  label: OWNER_SAID,
});

/** Those that ended since `before`. A new one that has ended already was made and run in between. */
export const endedSince = (before: Ends, schedules: readonly Schedule[]): NewItem[] =>
  schedules.flatMap((s) => (s.ended !== null && s.ended !== before.get(s.id) ? [endedItem(s, s.ended)] : []));

export function schedulesSource(_config: Config, { after }: KeeperParts): Source {
  let look = () => {};
  return {
    name: 'schedules',
    holds: [],
    look: () => look(),
    open: ({ write, health, signal }) =>
      new Promise((resolve, reject) => {
        let before = endsOf(listSchedules());
        let notAgain = () => {};
        const lookLater = () => {
          notAgain = after(LOOK_MS, () => {
            try {
              look();
              lookLater();
            } catch (e) {
              reject(e as Error);
            }
          });
        };
        look = () => {
          const schedules = listSchedules();
          const items = endedSince(before, schedules);
          if (items.length) write(items);
          before = endsOf(schedules);
        };
        signal.addEventListener(
          'abort',
          () => {
            notAgain();
            look = () => {};
            resolve();
          },
          { once: true },
        );
        health({ state: 'ok' });
        lookLater();
      }),
  };
}
