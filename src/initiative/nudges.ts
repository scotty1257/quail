import type { Config } from '../config';
import type { InboxItem, KeeperParts, Runner, Wake } from '../keeper/types';
import { ofLiveMission } from '../store/assistant';
import { deliver, deliverDue, seen } from './deliver';
import { anyToTell, type GateAt, meetingsAt, tellNotices } from './notices';

/**
 * The runner `nudges` (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 10): code alone, so it waits
 * neither for room() nor for the owner's chats, and "leave now" never waits for a model. `notices` is the one gate
 * every interruption of every feature goes through (notices.ts), and is on whenever the assistant is. The rest is what
 * quail says by itself (deliver.ts), and only with assistant.initiative on.
 */

/** The ref of the gate's job. */
export const NOTICES = 'notices';
/** Chooses how each fresh nudge is said, and shows each ready one whose moment is here. */
export const DELIVER = 'deliver';
/** What the owner did with a mail on another device. */
export const SEEN = 'seen';

/** What a job of this runner has to work with. */
interface Work {
  config: Config;
  now: number;
  gate: { at(): GateAt; show: KeeperParts['show'] };
}

/** What each ref does, one line each. A ref that isn't here is one a later feature brings. */
const JOBS: ReadonlyMap<string, (w: Work) => string> = new Map([
  [NOTICES, ({ gate }: Work) => tellNotices(gate)],
  [DELIVER, ({ gate }: Work) => deliver(gate)],
  [SEEN, ({ config, now }: Work) => seen(config, now)],
]);

/**
 * Whether `deliver` has something to do. When that can't be read it has, so that its job fails where the page says so,
 * and the gate's own job is never held up by it: a held act's notice must go out.
 */
function deliverIsDue(at: GateAt): boolean {
  try {
    return deliverDue(at);
  } catch {
    return true;
  }
}

/** Rows that say the owner read a mail elsewhere, or put it away. A mission's mail is the mission's. */
const isSeenElsewhere = ({ id, kind, source }: InboxItem): boolean =>
  source === 'mail' && (kind === 'mail.read' || kind === 'mail.gone') && !ofLiveMission(id);

export function nudgesRunner(config: Config, parts: Pick<KeeperParts, 'now' | 'presence' | 'show'>): Runner {
  const at = (now = parts.now()): GateAt => ({ config, now, presence: parts.presence(), meetings: meetingsAt(now) });
  const gate = { at: () => at(), show: parts.show };
  const initiative = () => config.assistant.initiative;
  return {
    name: 'nudges',
    usesModel: false,
    on: () => config.assistant.on,
    onInbox: (items: readonly InboxItem[], wake: Wake) => {
      if (!initiative()) return;
      for (const item of items.filter(isSeenElsewhere)) wake({ ref: SEEN, inbox: item.id });
    },
    // The notices never wait: a held act is told of in the pass that held it. Delivering does, while the sources catch
    // up (9b): its tidying ends cards by age, and a line may be one the owner has read on the phone meanwhile.
    due: (now, { catchingUp } = { catchingUp: false }) => [
      ...(anyToTell(at(now)) ? [NOTICES] : []),
      ...(initiative() && !catchingUp && deliverIsDue(at(now)) ? [DELIVER] : []),
    ],
    run: async (job) => {
      const work = JOBS.get(job.ref);
      return work ? work({ config, now: parts.now(), gate }) : `Nothing is done for ${job.ref} yet.`;
    },
    // That quail isn't sure something was sent is said in a pause too.
    whilePaused: () => void tellNotices(gate),
  };
}
