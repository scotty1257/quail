import type { Surface, Told } from '../autonomy/desk';
import type { Writer } from '../autonomy/label';
import { type Config, digestTimes, quietAt } from '../config';
import { agendaNow, type Meeting, parseMeeting } from '../keeper/agenda';
import { type AssistantNotice, type InboxItem, isOld, type KeeperParts } from '../keeper/types';
import { mailIn } from '../mail/data';
import { nextRun } from '../schedule/when';
import { ofLiveMission, parseInbox, withdraw } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import {
  addTone,
  chooseChannel,
  correspondent,
  demoteNudge,
  dropNudge,
  dropStale,
  expireNudges,
  lastNotice,
  liveTones,
  type Nudge,
  type NudgeWeighed,
  oldCards,
  openNudges,
  parseWant,
  react,
  readNudge,
  refuseNotice,
  settleNudges,
  showNudge,
  withdrawCards,
} from '../store/nudges';
import { type Asks, counts, type Way, wayOf } from './gate';
import { NUDGE_KINDS } from './kinds';
import { atBreak } from './moment';
import { type GateAt, momentOf } from './notices';
import { type Facts, reasonOf, type Tone, type WeighedRow, weigh } from './weigh';
import { CHANNELS, type Channel, type Choice, channelFor, type Moment } from './when';

/**
 * What quail has to say by itself, said at the right moment (sections 4 and 10 of
 * docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md): the jobs `deliver` and `seen` of the runner
 * `nudges`. A row of `nudges` is weighed by code, its channel chosen by channelFor(), and one that may interrupt goes
 * through the same gate as every other notice (wayOf), in one transaction with the row in `notices` that counts it. It
 * is shown once: only a row that is `ready` can be, and only Later makes one `ready` again.
 */

/** The most cards quail's own looks leave waiting. A mission's and a chat's have room beside them (cards.all). */
export const CARDS_WAITING = 5;

const DAY_MS = 24 * 3_600_000;
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/** Why the card of a look goes when it lay there too long. */
export const CARD_TOO_OLD = 'Nobody answered it for a while, so quail took it back.';
/** Why the card of a mail goes that the owner put away on another device (3.4). */
export const PUT_AWAY = 'You put this mail away.';
/** Why the card goes of what the owner pressed Not this kind on. */
const NOT_THIS_KIND = 'You said this kind can wait for the summary.';

/** When the next summary comes, by assistant.digests on this Mac's clock; never, when there are none. */
export function nextDigestAt(config: Config, now: number): number {
  const times = digestTimes(config).map((time) => {
    const [hour = 0, minute = 0] = time.split(':').map(Number);
    return nextRun({ text: 'daily', at: { days: EVERY_DAY, hour, minute } }, new Date(now)).getTime();
  });
  return times.length ? Math.min(...times) : Number.POSITIVE_INFINITY;
}

/** The moment as channelFor() reads it: the gate's, with the time of the next summary. */
export const momentFor = (at: GateAt): Moment => ({ ...momentOf(at), digestAt: nextDigestAt(at.config, at.now) });

/** The mails behind a nudge, newest last. */
function mailsOf(n: Nudge): InboxItem[] {
  if (!n.woke.length) return [];
  return getDb()
    .prepare(
      `SELECT * FROM inbox WHERE id IN (SELECT value FROM json_each(?)) AND source = 'mail'
       AND kind IN ('mail.new', 'mail.old') ORDER BY id`,
    )
    .all(JSON.stringify(n.woke))
    .flatMap((row) => parseInbox(row) ?? []);
}

/** The rows that say the owner read a mail on another device, or put it away. */
const elsewhereRows = (mail: InboxItem) =>
  getDb()
    .prepare("SELECT id, rev FROM inbox WHERE source = 'mail' AND external = ? AND kind IN ('mail.read', 'mail.gone')")
    .all(mail.external)
    .map(({ id, rev }) => ({ id: Number(id), rev }));

/** Whether a mission that goes on has this mail, or a row of what the owner did with it: then it is the mission's. */
const isMissions = (mail: InboxItem): boolean =>
  ofLiveMission(mail.id) || elsewhereRows(mail).some((row) => ofLiveMission(row.id));

/** What the owner did with a mail on another device. Put away counts before read, since it says more. */
function elsewhereOf(mail: InboxItem): Facts['elsewhere'] {
  const revs = elsewhereRows(mail).map(({ rev }) => rev);
  if (revs.includes('gone')) return 'gone';
  const readBefore = mailIn.safeParse(mail.data).data?.read === true;
  return revs.includes('read') || readBefore ? 'read' : undefined;
}

/** Who wrote a mail, as far as code can stand behind it. None when its data can't be read: then nothing interrupts. */
function senderOf(mail: InboxItem, tones: readonly Tone[]): Facts['sender'] {
  const data = mailIn.safeParse(mail.data).data;
  if (!data?.from) return undefined;
  const address = data.from.toLowerCase();
  const sooner = tones.some((t) => t.say === 'sooner' && t.person === `mail:${address}`);
  return {
    address,
    ...(data.name && { name: data.name }),
    proven: data.proven,
    known: sooner || correspondent(address) !== undefined,
  };
}

/** The events a nudge's rows say went, as they were: the calendar has them no more. */
function goneOf(n: Nudge): Map<string, Meeting> {
  if (!n.woke.length) return new Map();
  const rows = getDb()
    .prepare(
      `SELECT * FROM inbox WHERE id IN (SELECT value FROM json_each(?)) AND source = 'calendar'
       AND kind = 'event.gone'`,
    )
    .all(JSON.stringify(n.woke))
    .flatMap((row) => parseInbox(row) ?? []);
  return new Map(
    rows.flatMap(({ external, data }) => {
      const was = parseMeeting((data as { was?: unknown } | undefined)?.was);
      return was ? [[external, was] as const] : [];
    }),
  );
}

/**
 * Whether the owner said yes to every event a nudge is about, or pressed to hear sooner of it. Of one that is gone, what
 * it was when it went counts: the row of the look that saw it go says so.
 */
function acceptedOf(n: Nudge, tones: readonly Tone[]): boolean | undefined {
  const events = n.about?.events ?? [];
  if (!events.length) return undefined;
  const agenda = agendaNow({ from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY });
  const meetings = new Map(agenda?.meetings.map((m) => [m.external, m]) ?? []);
  const gone = events.some((e) => e.rev === null) ? goneOf(n) : new Map<string, Meeting>();
  const sooner = (external: string) =>
    tones.some((t) => t.say === 'sooner' && t.person === `event:${external.split('/')[0]}`);
  const said = (e: { external: string; rev: string | null }) =>
    (e.rev === null ? gone.get(e.external) : meetings.get(e.external))?.accepted === true;
  return events.every((e) => said(e) || sooner(e.external));
}

/**
 * The wish a nudge meets, as wishMay() reads it. `told`: another nudge of this wish was shown in the last day. `woken`:
 * how many nudges of wishes were shown in quiet hours in the last day. Both count what may have been, so that a wish
 * that can't be told apart is quieter, never louder.
 */
function wishOf(n: Nudge, config: Config, now: number): Facts['wish'] {
  if (n.want === undefined) return undefined;
  const want = parseWant(getDb().prepare('SELECT * FROM wants WHERE id = ?').get(n.want));
  if (!want) return undefined;
  const shown = getDb()
    .prepare('SELECT id, want, shown FROM nudges WHERE want IS NOT NULL AND id <> ? AND shown > ?')
    .all(n.id, now - DAY_MS);
  const told = shown.some((row) => row.want === want.id);
  const woken = shown.filter((row) => quietAt(config, Number(row.shown))).length;
  return { channel: want.channel, ...(want.who && { who: want.who }), told, woken };
}

/** A standing yes already did all that the look proposed. */
const DID = `SELECT count(*) AS n, sum(decided_by = 'grant' AND state IN ('held', 'sending', 'done')) AS did
FROM effects WHERE cause = ?`;

function didAll(cause: string | undefined): boolean {
  if (cause === undefined) return false;
  const row = getDb().prepare(DID).get(cause);
  const n = Number(row?.n ?? 0);
  return n > 0 && Number(row?.did ?? 0) === n;
}

/**
 * What code looks up about a nudge right before it is weighed. One the owner already was told of and put off with
 * Later is no news on another device any more: what they did with the mail there changes nothing about it (3.4).
 */
export function factsOf(n: Nudge, config: Config, now: number): Facts {
  const tones = liveTones();
  const newest = mailsOf(n).at(-1);
  const sender = newest && senderOf(newest, tones);
  const accepted = acceptedOf(n, tones);
  const wish = wishOf(n, config, now);
  const elsewhere = newest && n.shown === undefined ? elsewhereOf(newest) : undefined;
  return {
    tones,
    ...(sender && { sender }),
    ...(accepted !== undefined && { accepted }),
    ...(wish && { wish }),
    ...(newest && isOld(newest) && { old: true }),
    ...(elsewhere && { elsewhere }),
    ...(didAll(n.cause) && { did: true }),
  };
}

/** What is kept of a choice for the owner's "why?". */
function weighedOf(w: WeighedRow, choice: Choice, moment: Moment): NudgeWeighed {
  return {
    ...{ glad: w.glad, most: w.most, least: w.least, because: reasonOf(w, choice), worth: choice.worth },
    ...(moment.meetingUntil !== undefined && { meetingUntil: moment.meetingUntil }),
  };
}

/** A nudge weighed and its channel chosen, for this moment. */
function judged(n: Nudge, at: GateAt): { w: WeighedRow; choice: Choice; weighed: NudgeWeighed; moment: Moment } {
  const moment = momentFor(at);
  const w = weigh(n, factsOf(n, at.config, at.now));
  const choice = channelFor(w, moment);
  return { w, choice, weighed: weighedOf(w, choice, moment), moment };
}

const rank = (c: Channel): number => CHANNELS.indexOf(c);
const interrupts = (c: Channel | undefined): c is 'now' | 'break' => c === 'now' || c === 'break';

/** What comes of a nudge that is ready to interrupt, now. */
type Plan =
  | { do: 'wait' }
  /** It may not interrupt any more: the summary has it. */
  | { do: 'demote'; weighed: NudgeWeighed }
  /** `replaces`: the nudge whose notification it takes the place of. */
  | { do: 'show'; way: Exclude<Way, 'wait' | 'bar' | 'summary'>; counts: boolean; replaces?: number };

/**
 * What comes of a ready nudge. It is weighed again, since the owner may have read the mail or said something meanwhile,
 * and never gets louder than its channel. Then the gate says whether this is its moment: `now` at once, `break` between
 * two things the owner does, nothing past the night or the day's limit unless code says it is pressing.
 */
function planFor(n: Nudge, at: GateAt): Plan {
  if (!interrupts(n.channel)) return { do: 'wait' };
  const { w, choice, weighed, moment } = judged(n, at);
  if (!interrupts(choice.channel) || isBackWithSummary(n, at)) return { do: 'demote', weighed };
  const channel = rank(choice.channel) < rank(n.channel) ? choice.channel : n.channel;
  const asks: Asks = {
    what: 'nudge',
    channel,
    ...(w.pressing && { pressing: true as const }),
    ...(n.said.asked && { asked: true as const }),
  };
  const between = atBreak({
    ...{ now: at.now, presence: at.presence, since: n.after ?? n.made },
    ...{ inMeeting: at.meetings.until !== undefined, meetingOver: at.meetings.over },
  });
  const way = wayOf(asks, moment, between);
  if (way === 'wait') return { do: 'wait' };
  if (way === 'summary' || way === 'bar') {
    const because = moment.quietUntil !== undefined ? 'quiet-hours' : 'day-limit';
    return { do: 'demote', weighed: { ...weighed, because } };
  }
  const replaces = newerWordOn(n, at.now);
  if (replaces !== undefined) return { do: 'show', way: 'silent', counts: false, replaces };
  return { do: 'show', way, counts: counts(asks, way) };
}

/** A `moved` of an event the owner heard of in this time is one interruption; ten updates of an invitation are too. */
const MOVED_ONCE_MS = DAY_MS;
/** A reminder to leave that says the same as one shown this recently takes its place. */
const SAME_WORDS_MS = 3_600_000;

/**
 * The nudge whose notification a newer one takes the place of (2.2, 3.3): a `moved` of an event the owner was
 * interrupted about in the last day, or a reminder to leave with the words of one they were interrupted with in the
 * last hour. Only one that went out and counted: one that was only in the summary never told them. The newer one goes
 * up under the same notification, without sound, and doesn't count, so they see the newest state and are interrupted
 * once.
 */
function newerWordOn(n: Nudge, now: number): number | undefined {
  if (n.said.by !== 'rule' || (n.kind !== 'moved' && n.kind !== 'leave')) return undefined;
  const since = now - (n.kind === 'moved' ? MOVED_ONCE_MS : SAME_WORDS_MS);
  const same = n.kind === 'leave' ? 'AND e.title = :title AND e.body = :body' : '';
  const row = getDb()
    .prepare(
      `SELECT e.id FROM notices o JOIN nudges e ON o.name = 'nudge:' || e.id
       WHERE e.topic = :topic AND e.kind = :kind AND e.id <> :id AND o.counts = 1 AND o.went > :since ${same}
       ORDER BY o.went DESC LIMIT 1`,
    )
    .get({ topic: n.topic, kind: n.kind, id: n.id, since, ...(same && { title: n.title, body: n.body ?? '' }) });
  return row ? Number(row.id) : undefined;
}

/**
 * Whether the owner pressed Later and the next summary came sooner than two hours: then the line is in that summary, and
 * a notification beside it would say the same thing twice.
 */
const isBackWithSummary = (n: Nudge, at: GateAt): boolean =>
  n.shown !== undefined &&
  n.after !== undefined &&
  at.now >= n.after &&
  nextDigestAt(at.config, n.after - 1) === n.after;

/** Takes away what is over before anything is said: too late, no longer so, answered, or a card that lay too long. */
function tidy(now: number): void {
  expireNudges(now);
  const agenda = agendaNow({ from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY });
  if (agenda) dropStale(now, new Map(agenda.meetings.map((m) => [m.external, m])));
  for (const id of oldCards(now, CARDS_WAITING)) withdraw(id, CARD_TOO_OLD, now);
  settleNudges(now);
}

/** The nudges whose channel is to be chosen, and what comes of those ready to interrupt. Reads, and writes nothing. */
function plansAt(at: GateAt): { fresh: Nudge[]; ready: { n: Nudge; plan: Plan }[] } {
  const fresh = openNudges('new', at.now);
  const ready = openNudges('ready', at.now).map((n) => ({ n, plan: planFor(n, at) }));
  return { fresh, ready };
}

/** Whether `deliver` has work: a fresh row, a ready one whose moment is here, or a card that lies there too long. */
export function deliverDue(at: GateAt): boolean {
  const { fresh, ready } = plansAt(at);
  return fresh.length > 0 || ready.some(({ plan }) => plan.do !== 'wait') || oldCards(at.now, CARDS_WAITING).length > 0;
}

/** How a nudge looks in a notification. `more`: how many others went up with it. */
const noticeOf = (n: Nudge, more = 0, replaces?: number): AssistantNotice => ({
  ...{ what: 'nudge', nudge: n.id, kind: n.kind, title: n.title, text: n.body ?? '' },
  ...(more > 0 && { more }),
  ...(replaces !== undefined && { replaces }),
});

type Deliverer = Pick<KeeperParts, 'show'> & { at(): GateAt };

/**
 * The job `deliver`: takes away what is over, chooses the channel of each fresh row, and shows each ready one whose
 * moment is here. Up to two at one pause are a notification each; more are one, which is one interruption. Each is
 * written `shown` with its row of `notices` before the app is asked: a crash then leaves one that was maybe not seen,
 * never one that is seen twice. Gives the line for the log, which names nothing.
 */
export function deliver(d: Deliverer): string {
  const start = d.at();
  tidy(start.now);
  let chosen = 0;
  for (const n of openNudges('new', start.now)) {
    const { choice, weighed } = judged(n, d.at());
    if (chooseChannel(n.id, choice.channel, weighed, start.now)) chosen++;
  }
  const { ready } = plansAt(d.at());
  let kept = 0;
  for (const { n, plan } of ready) if (plan.do === 'demote' && demoteNudge(n.id, plan.weighed, start.now)) kept++;
  const toShow = ready.filter(({ plan }) => plan.do === 'show').map(({ n }) => n);
  const shown = toShow.length > 2 ? showTogether(toShow, d) : showEach(toShow, d);
  const parts = [`${chosen} weighed`, `${shown} shown`, ...(kept ? [`${kept} kept for the summary`] : [])];
  return `Nudges: ${parts.join(', ')}.`;
}

/** Shows them one at a time, each asking the gate anew, so the first counts against the second. */
function showEach(nudges: readonly Nudge[], d: Deliverer): number {
  let shown = 0;
  for (const nudge of nudges) {
    const at = d.at();
    const plan = planFor(nudge, at);
    if (plan.do === 'demote') demoteNudge(nudge.id, plan.weighed, at.now);
    if (plan.do !== 'show') continue;
    if (showOne(nudge, { way: plan.way, counts: plan.counts, now: at.now, replaces: plan.replaces }, d)) shown++;
  }
  return shown;
}

/** Shows them as one notification: the first one's, with how many more. One interruption, with the loudest way. */
function showTogether(nudges: readonly Nudge[], d: Deliverer): number {
  const at = d.at();
  const plans = nudges.flatMap((n) => {
    const plan = planFor(n, at);
    return plan.do === 'show' ? [{ n, plan }] : [];
  });
  const way = plans.some(({ plan }) => plan.way === 'sound') ? 'sound' : 'silent';
  const count = plans.some(({ plan }) => plan.counts);
  // Only the first one counts, and only the first one's row is what the app answers about.
  const claimed = inTransaction(() => {
    const ones: Nudge[] = [];
    for (const { n } of plans)
      if (showNudge(n.id, { now: at.now, way, counts: count && ones.length === 0 })) ones.push(n);
    return ones;
  });
  const [first] = claimed;
  if (!first) return 0;
  tell(noticeOf(first, claimed.length - 1), way, first.id, d);
  return claimed.length;
}

function showOne(
  n: Nudge,
  o: { way: 'sound' | 'silent'; counts: boolean; now: number; replaces?: number },
  d: Deliverer,
): boolean {
  if (!showNudge(n.id, o)) return false;
  tell(noticeOf(n, 0, o.replaces), o.way, o.replaces ?? n.id, d);
  return true;
}

/** Has the app put it up, under the name of `nudge`. One it couldn't be asked to show was no interruption. */
function tell(notice: AssistantNotice, way: 'sound' | 'silent', nudge: number, d: Deliverer): void {
  const row = lastNotice(`nudge:${nudge}`)?.id;
  if (row === undefined) return;
  try {
    d.show(notice, way, row);
  } catch {
    refuseNotice(row);
  }
}

/**
 * The job `seen`: what the owner did with the mail behind a nudge on another device (3.4). Before they were told, a
 * mail they read is for the summary, and one they put away ends with its card; a wish still gets its word, though at
 * most in the summary for one put away, since a filter may have moved it. Once they were told, only a mail put away
 * ends a line, and only one without a card.
 */
export function seen(config: Config, now: number): string {
  let kept = 0;
  let ended = 0;
  const open = getDb().prepare("SELECT id FROM nudges WHERE state IN ('new', 'ready', 'shown') ORDER BY id").all();
  for (const { id } of open) {
    const n = readNudge(Number(id));
    const newest = n && mailsOf(n).at(-1);
    // A mission that goes on answers its own mail, and its cards are its own to end.
    const elsewhere = newest && !isMissions(newest) && elsewhereOf(newest);
    if (!n || !elsewhere) continue;
    if (n.shown !== undefined) {
      if (elsewhere === 'gone' && n.want === undefined && !hasCard(n.cause) && dropNudge(n.id, PUT_AWAY, now)) ended++;
      continue;
    }
    if (elsewhere === 'gone' && n.want === undefined) {
      if (dropNudge(n.id, PUT_AWAY, now)) ended++;
      continue;
    }
    if (elsewhere === 'read' && n.want !== undefined) continue;
    if (n.state !== 'ready' || !interrupts(n.channel)) continue;
    const at: GateAt = { config, now, meetings: {} };
    const { weighed } = judged(n, at);
    if (demoteNudge(n.id, weighed, now)) kept++;
  }
  return `Read elsewhere: ${kept} kept for the summary, ${ended} ended.`;
}

const hasCard = (cause: string | undefined): boolean =>
  cause !== undefined &&
  getDb()
    .prepare("SELECT 1 FROM effects WHERE cause = ? AND state IN ('waiting', 'held', 'sending', 'unknown')")
    .get(cause) !== undefined;

/** What the owner can press on a nudge's notification. Neither allows anything: both only make quail quieter. */
export type NudgePress = 'later' | 'quiet';

/**
 * The person a press of Not this kind is about: an address code can stand behind, else none, and then the press keeps
 * the kind from anyone. A sender of whom only the domain is proven is never made into all of that domain, or one press
 * on a mail from gmail.com would keep everybody there for the summary.
 */
function personSaid(person: Writer | undefined): string | undefined {
  return person?.startsWith('mail:') ? person.slice('mail:'.length) : undefined;
}

/**
 * Does what the owner pressed on a nudge (4.3). Later brings it back in two hours, or with the next summary if that is
 * sooner. Not this kind ends it and its card, and keeps this kind from this person for the summary: from anyone, where
 * code can't stand behind who it is from. The sentence says what now holds.
 */
export function pressNudge(id: number, press: NudgePress, on: Surface, config: Config, now: number): Told {
  const nudge = readNudge(id);
  if (!nudge) return { ok: false, text: 'Nothing was done: quail no longer has what this was about.' };
  if (press === 'later') {
    if (!react(id, 'later', on, now, nextDigestAt(config, now)))
      return { ok: false, text: 'Nothing was done: it is over already.' };
    return { ok: true, text: 'Quail tells you again later.' };
  }
  return inTransaction((): Told => {
    if (!react(id, 'quiet', on, now)) return { ok: false, text: 'Nothing was done: it is over already.' };
    const who = personSaid(nudge.person);
    const said = who
      ? `Quail keeps mail like this from ${who} for the summary.`
      : `Quail keeps ${NUDGE_KINDS[nudge.kind].plural} for the summary.`;
    addTone({ kind: nudge.kind, person: who ? (nudge.person ?? '') : '', say: 'digest', said, nudge: id }, now);
    if (nudge.cause) withdrawCards(nudge.cause, NOT_THIS_KIND, now);
    return { ok: true, text: said };
  });
}
