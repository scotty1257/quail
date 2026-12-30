import { permissionPlace, scriptFailure } from '../../apple';
import type { DataKind } from '../../autonomy/label';
import type { KeeperParts, Source, SourceHealth, SourceName } from '../types';

/** What the sources share that look at something every few minutes: the calendar, the reminders and the weather. */

type Opened = Parameters<Source['open']>[0];

export const MINUTE_MS = 60_000;

/**
 * A source that looks, waits and looks again until it is closed. `begin` is called each time it is opened and gives the
 * look, which resolves with how long to wait until the next one. A look that fails breaks the source off, and the
 * keeper opens it again after a while. Two looks never run at once: one that is asked for during another follows it,
 * since what it is asked for may have come after that one read.
 */
export function sourceThatLooks(
  name: SourceName,
  holds: readonly DataKind[],
  { after }: Pick<KeeperParts, 'after'>,
  begin: (o: Opened) => () => Promise<number>,
): Source {
  let look = () => {};
  const open = (o: Opened) =>
    new Promise<void>((resolve, reject) => {
      const lookOnce = begin(o);
      let isLooking = false;
      let isAskedAgain = false;
      let notAgain = () => {};
      const lookUntilDone = async () => {
        notAgain();
        isLooking = true;
        let wait: number;
        do {
          isAskedAgain = false;
          wait = await lookOnce();
        } while (isAskedAgain && !o.signal.aborted);
        isLooking = false;
        if (!o.signal.aborted) notAgain = after(wait, lookNow);
      };
      const lookNow = () => void lookUntilDone().catch(reject);
      look = () => {
        if (isLooking) isAskedAgain = true;
        else lookNow();
      };
      const close = () => {
        notAgain();
        look = () => {};
        resolve();
      };
      o.signal.addEventListener('abort', close, { once: true });
      lookNow();
    });
  return { name, holds, look: () => look(), open };
}

/**
 * What an Apple app answers. When macOS doesn't let quail read it, the source says so on the page until it does. An error
 * of osascript's holds the whole script, so none leaves here: what is thrown instead is a sentence for the owner.
 */
export async function answerOf<T>(app: string, ask: Promise<T>, health: (h: SourceHealth) => void): Promise<T> {
  try {
    return await ask;
  } catch (e) {
    const { why, said } = scriptFailure(e);
    if (why === 'late') throw new Error(`${app} didn't answer in time.`);
    if (why === 'other') throw new Error(`${app} error: ${said}`);
    const told = `macOS doesn't let quail read ${app}. Allow it in ${permissionPlace(app)}.`;
    health({ state: 'denied', said: told });
    throw new Error(told);
  }
}
