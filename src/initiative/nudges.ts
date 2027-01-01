import { z } from 'zod';
import type { Config } from '../config';
import type { InboxItem, Job, KeeperParts, Runner, Wake } from '../keeper/types';
import { ofLiveMission } from '../store/assistant';
import { deliver, deliverDue, seen } from './deliver';
import { asOfNow, DIGEST, digestDue, tellDigest } from './digest';
import { AGENDA, agendaJob, bounceJob, followJob, refFor, sentJob, wayJob, waysDue } from './jobs';
import { gaveUpLook, LOOK } from './look';
import { anyToTell, type GateAt, meetingsAt, tellNotices } from './notices';
import { OLD, oldDue, oldJob } from './old';
import { MISSING_JOB, seeToWishes, wishesDue } from './wants';

/**
 * The runner `nudges` (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 10): code alone, so it waits
 * neither for room() nor for the owner's chats, and "leave now" never waits for a model. `notices` is the one gate
 * every interruption of every feature goes through (notices.ts), and is on whenever the assistant is. The rest is what
 * quail says by itself (deliver.ts, and the rules' jobs in jobs.ts), and only with assistant.initiative on.
 */

/** The ref of the gate's job. */
export const NOTICES = 'notices';
/** Chooses how each fresh nudge is said, and shows each ready one whose moment is here. */
export const DELIVER = 'deliver';
/** What the owner did with a mail on another device. */
export const SEEN = 'seen';
/** A look into a conversation that the keeper gave up: `gaveup:<job>`. */
export const GAVE_UP = 'gaveup:';
export { AGENDA, DIGEST, OLD };

/** What a job of this runner has to work with. */
interface Work {
  config: Config;
  now: number;
  gate: { at(): GateAt; show: KeeperParts['show'] };
  job: Job;
  signal: AbortSignal;
}

/**
 * `tell`, once it is settled which lines meet a wish of the owner's: that decides how loud each may be. When it can't be,
 * the rest is told all the same, and the job `missing` fails where the page says so.
 */
function afterWishes<T>({ config, now, gate }: Work, tell: (gate: Work['gate']) => T): T {
  try {
    seeToWishes(config, now);
  } catch {}
  return tell(gate);
}

/**
 * What each ref does, one line each, by the name before its colon: `way:<event>|<rev>|<key>` is a job of `way`. A ref
 * that isn't here is one a later feature brings.
 */
const JOBS: ReadonlyMap<string, (w: Work) => string | Promise<string>> = new Map<
  string,
  (w: Work) => string | Promise<string>
>([
  [NOTICES, ({ gate }: Work) => tellNotices(gate)],
  [MISSING_JOB, ({ config, now }: Work) => seeToWishes(config, now)],
  [DELIVER, (w: Work) => afterWishes(w, deliver)],
  [DIGEST, (w: Work) => afterWishes(w, tellDigest)],
  [OLD, ({ gate }: Work) => oldJob(gate.at())],
  [SEEN, ({ config, now }: Work) => seen(config, now)],
  [AGENDA, ({ job, now }: Work) => agendaJob(job, now)],
  ['way', ({ config, job, now, signal }: Work) => wayJob(config, job.ref, now, signal)],
  ['sent', ({ job, now }: Work) => sentJob(job, now)],
  ['follow', ({ job, now }: Work) => followJob(job, now)],
  ['bounce', ({ job, now }: Work) => bounceJob(job, now)],
  ['gaveup', ({ job, now }: Work) => gaveUpLook(Number(job.ref.slice(GAVE_UP.length)), now)],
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

/**
 * Whether a summary is due, and whether the look back at the mail of before setup is. When that can't be read it is
 * asked at a later pass: neither holds up the gate's job, or a reminder to leave.
 */
function isDue(ask: () => boolean): boolean {
  try {
    return ask();
  } catch {
    return false;
  }
}

/** The ways to work out. One that can't be read now is asked at a later pass: the gate's job never waits for it. */
function waysAreDue(config: Config, now: number): string[] {
  try {
    return waysDue(config, now);
  } catch {
    return [];
  }
}

/** Rows that say the owner read a mail elsewhere, or put it away. */
const isSeenElsewhere = ({ kind, source }: InboxItem): boolean =>
  source === 'mail' && (kind === 'mail.read' || kind === 'mail.gone');

const GAVE_UP_ON = z.object({ runner: z.literal('initiative'), ref: z.string().startsWith(LOOK) });

/**
 * The look a row says the keeper gave up (src/keeper/work.ts writes it, as quail's own): its mails get the lines by
 * code that the look would have left, so no job ends without a row (5.2).
 */
function gaveUpOn({ source, kind, external, data }: InboxItem): string | undefined {
  if (source !== 'quail' || kind !== 'job.failed' || !GAVE_UP_ON.safeParse(data).success) return undefined;
  const job = /^job:(\d+)$/.exec(external)?.[1];
  return job ? `${GAVE_UP}${job}` : undefined;
}

/** The job a row wakes, if any. A mission's rows are the mission's. */
function refOf(item: InboxItem): string | undefined {
  if (ofLiveMission(item.id)) return undefined;
  return isSeenElsewhere(item) ? SEEN : (gaveUpOn(item) ?? refFor(item));
}

export function nudgesRunner(config: Config, parts: Pick<KeeperParts, 'now' | 'presence' | 'show'>): Runner {
  const at = (now = parts.now()): GateAt => ({ config, now, presence: parts.presence(), meetings: meetingsAt(now) });
  const show: KeeperParts['show'] = (notice, way, row) => {
    const said = asOfNow(notice, parts.now());
    if (said) parts.show(said, way, row);
  };
  const gate = { at: () => at(), show };
  const initiative = () => config.assistant.initiative;
  return {
    name: 'nudges',
    usesModel: false,
    on: () => config.assistant.on,
    onInbox: (items: readonly InboxItem[], wake: Wake) => {
      if (!initiative()) return;
      for (const item of items) {
        const ref = refOf(item);
        if (ref) wake({ ref, inbox: item.id });
      }
    },
    // The notices never wait: a held act is told of in the pass that held it. Delivering does, while the sources catch
    // up (9b): its tidying ends cards by age, and a line may be one the owner has read on the phone meanwhile. So does
    // working out when to leave: the calendar may bring a change to the event first.
    due: (now, { catchingUp } = { catchingUp: false }) => [
      ...(anyToTell(at(now)) ? [NOTICES] : []),
      // Before `deliver`: what waits for a pause is in the summary, not in a notification beside it. The look back goes
      // first, so that the first summary has what it found.
      ...(initiative() && !catchingUp && isDue(() => oldDue(config)) ? [OLD] : []),
      // Before both: that something hasn't come is said where the rest is. Not while the mail that may bring it comes in.
      ...(initiative() && !catchingUp && isDue(() => wishesDue(now)) ? [MISSING_JOB] : []),
      ...(initiative() && !catchingUp && isDue(() => digestDue(at(now))) ? [DIGEST] : []),
      ...(initiative() && !catchingUp && deliverIsDue(at(now)) ? [DELIVER] : []),
      ...(initiative() && !catchingUp ? waysAreDue(config, now) : []),
    ],
    run: async (job, { signal }) => {
      const work = JOBS.get(job.ref.split(':', 1)[0]);
      return work ? work({ config, now: parts.now(), gate, job, signal }) : `Nothing is done for ${job.ref} yet.`;
    },
    // That quail isn't sure something was sent is said in a pause too.
    whilePaused: () => void tellNotices(gate),
  };
}
