import { z } from 'zod';
import type { Surface } from '../autonomy/desk';
import type { Json } from '../autonomy/digest';
import type { EffectState } from '../autonomy/effect';
import type { Label, Writer } from '../autonomy/label';
import type { Way as NoticeWay } from '../initiative/gate';
import { NUDGE_KINDS, type NudgeKind } from '../initiative/kinds';
import type { Way } from '../initiative/travel';
import type { Reason, Said, Tone } from '../initiative/weigh';
import { CHANNELS, type Channel } from '../initiative/when';
import type { WishChannel } from '../initiative/whose';
import type { AssistantNotice } from '../keeper/types';
import { withdraw } from './assistant';
import { ANY_JSON, jsonOf, LABEL, maybe, oneOf, SOURCE_NAME, WRITER } from './columns';
import { getDb, inTransaction } from './db';
import { cardsThatCameBack } from './planned';

/**
 * What quail could say to the owner by itself, and what it is asked about that (section 9 of
 * docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md): one row of `nudges` for each thing, also for what it
 * kept to itself, one of `notices` for each notification of any feature, and what the owner said about how loud. A row
 * that can't be read is never said.
 */

export { INITIATIVE_SCHEMA } from './nudges-schema';

/** One nudge for one key. A job that starts again rewrites it, kind and all, until its channel is chosen. */
export const ADD = `INSERT INTO nudges
  (key, cause, topic, about, kind, person, title, body, label, woke, want, run, said, at, after, by, made, changed)
VALUES (:key, :cause, :topic, :about, :kind, :person, :title, :body, :label, :woke, :want, :run, :said, :at, :after,
  :by, :now, :now)
ON CONFLICT (key) DO UPDATE SET kind = excluded.kind, person = excluded.person, title = excluded.title,
  body = excluded.body, label = excluded.label, woke = excluded.woke, want = excluded.want, run = excluded.run,
  said = excluded.said, at = excluded.at, after = excluded.after, by = excluded.by, changed = excluded.changed
WHERE state = 'new' RETURNING id`;

/**
 * What deliver chooses a channel for (`new`) or shows (`ready`). Never one whose own conversation is being looked at, or
 * is about to be: that look may say something else. It asks the job, not the run, so a crash can't leave one behind.
 */
export const OPEN = `SELECT n.* FROM nudges n WHERE n.state = :state AND (n.after IS NULL OR n.after <= :now)
AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.runner = 'initiative' AND j.ref = n.topic
  AND j.state IN ('waiting', 'running'))
ORDER BY n.at, n.id`;

export const CHOOSE = `UPDATE nudges SET channel = :channel, weighed = :weighed, changed = :now,
  state = CASE :channel WHEN 'silent' THEN 'silent' ELSE 'ready' END WHERE id = :id AND state = 'new'`;

/** It may not interrupt any more, or was read elsewhere. */
export const DEMOTE = `UPDATE nudges SET channel = 'digest', weighed = :weighed, changed = :now
WHERE id = :id AND state = 'ready' AND channel IN ('now', 'break')`;

/** Once. Its row in `notices` is written in the same transaction, and only then does the notification go up. */
export const SHOW = `UPDATE nudges SET state = 'shown', shown = :now, digest = :digest, changed = :now
WHERE id = :id AND state = 'ready' AND (by IS NULL OR by > :now) AND (after IS NULL OR after <= :now)`;

/**
 * The owner was told, and it isn't over. The state alone doesn't say so: one they put off with Later is 'ready' again,
 * and only `shown` still tells that they know of it.
 */
const IS_TOLD = `state IN ('ready', 'shown') AND shown IS NOT NULL`;

/**
 * Takes back what is said about a topic: `kinds` NULL is all of them, `keep` the keys that stay, `shown` 0 leaves what
 * the owner has already seen, `acted` 1 says that they did it themselves. What they have seen goes by the column
 * `shown`, as in IS_TOLD.
 */
export const WITHDRAW = `UPDATE nudges SET state = 'ended', channel = coalesce(channel, 'silent'), changed = :now,
  ended_why = CASE WHEN :acted AND shown IS NOT NULL THEN 'answered' ELSE 'withdrawn' END,
  reaction = CASE WHEN :acted AND shown IS NOT NULL THEN 'acted' ELSE reaction END,
  reacted = CASE WHEN :acted AND shown IS NOT NULL THEN :now ELSE reacted END
WHERE topic = :topic AND state IN ('new', 'ready', 'shown') AND (:shown OR shown IS NULL)
  AND (:kinds IS NULL OR kind IN (SELECT value FROM json_each(:kinds)))
  AND key NOT IN (SELECT value FROM json_each(:keep)) RETURNING id, cause`;

/** One by its id, when what it says is no longer so (isStill). */
export const DROP = `UPDATE nudges SET state = 'ended', ended_why = 'withdrawn', channel = coalesce(channel, 'silent'),
  changed = :now
WHERE id = :id AND state IN ('new', 'ready', 'shown')`;

/** It comes back in two hours, or in the next summary if that is sooner. */
export const LATER = `UPDATE nudges SET state = 'ready', after = :after, changed = :now
WHERE id = :id AND state = 'shown'`;

/**
 * 'opened' and 'closed' are only noted: the line stays until the owner presses something. 'closed' never replaces
 * another. 'sooner' also counts for one that was silent or came too late.
 */
export const REACT = `UPDATE nudges SET reaction = :reaction, reacted = :now, reacted_on = :on, changed = :now,
  state = CASE WHEN :reaction IN ('done', 'quiet') THEN 'ended' ELSE state END,
  ended_why = CASE WHEN :reaction IN ('done', 'quiet') THEN 'answered' ELSE ended_why END
WHERE id = :id AND (:reaction <> 'closed' OR reaction IS NULL)
  AND ((${IS_TOLD}) OR (:reaction = 'sooner' AND (state = 'silent' OR ended_why = 'expired')))`;

/** Its cards were answered after it was shown, and none is open: the owner is done with it. */
export const SETTLED = `UPDATE nudges SET state = 'ended', ended_why = 'answered', reaction = 'acted', reacted = :now,
  changed = :now
WHERE ${IS_TOLD} AND cause IS NOT NULL
  AND EXISTS (SELECT 1 FROM effects e WHERE e.cause = nudges.cause AND e.changed > nudges.shown
    AND e.state IN ('done', 'declined', 'stopped', 'undone'))
  AND NOT EXISTS (SELECT 1 FROM effects e WHERE e.cause = nudges.cause
    AND e.state IN ('waiting', 'held', 'sending', 'unknown'))`;

/** Too late to say, or a week on the page without an answer. */
export const EXPIRE = `UPDATE nudges SET state = 'ended', ended_why = 'expired', changed = :now,
  channel = coalesce(channel, 'silent')
WHERE (state IN ('new', 'ready') AND by <= :now) OR (state = 'shown' AND coalesce(by, shown + 604800000) <= :now)`;

/**
 * Cards of quail's own looks that lie there too long: their nudge is over, was shown two days ago, or `:most` newer
 * ones wait. Not one the owner had said yes to and that came back (`:back`, a JSON list): that nudge was about the first
 * card, and they count on this one.
 */
export const OLD_CARDS = `SELECT e.id FROM effects e LEFT JOIN nudges n ON n.cause = e.cause
WHERE e.state = 'waiting' AND e.origin = 'initiative' AND e.id NOT IN (SELECT value FROM json_each(:back))
  AND (n.state IN ('silent', 'ended')
  OR n.shown <= :now - 172800000 OR e.id NOT IN (SELECT id FROM effects
    WHERE state = 'waiting' AND origin = 'initiative' AND id NOT IN (SELECT value FROM json_each(:back))
    ORDER BY id DESC LIMIT :most))`;

/** Somebody at this place already gets an answer, or got one after `since`: the newest mail that waits for it. */
export const ANSWERING = `SELECT id, state, changed FROM effects WHERE scope = :scope AND cause <> :cause
  AND kind IN ('mail.send', 'mail.sendFiles', 'message.send')
  AND (state IN ('waiting', 'held', 'sending', 'unknown') OR (state = 'done' AND changed > :since))
ORDER BY id DESC LIMIT 1`;

/** The inbox rows named in a column `woke`, as a table. A damaged list names none, and doesn't stop the statement. */
const idsIn = (column: string) => `json_each(CASE WHEN json_valid(${column}) THEN ${column} ELSE '[]' END)`;

/**
 * The mails behind what quail still wants to say or look into: the source asks the server whether they were read. The
 * pluses keep SQLite from going by the source or the runner, which would read every mail and every job there ever was.
 */
export const IN_PLAY = `SELECT i.external, i.data FROM inbox i WHERE +i.source = 'mail' AND i.kind = 'mail.new'
  AND i.got > :now - 259200000 AND i.id IN (
    SELECT w.value FROM nudges n, ${idsIn('n.woke')} w WHERE n.state IN ('new', 'ready')
    UNION SELECT w.value FROM jobs j, ${idsIn('j.woke')} w
      WHERE +j.runner = 'initiative' AND j.state IN ('waiting', 'running'))`;

/** Another nudge already stands for this wish. */
export const FOUND = `SELECT 1 FROM nudges WHERE want = :want AND key <> :key
  AND state IN ('new', 'ready', 'shown') LIMIT 1`;

/** The owner really heard of it: the notification went up, or they saw the line. */
export const MET = `UPDATE wants SET state = 'met', changed = :now WHERE id = :want AND state = 'open' AND again = 0`;

/**
 * Wishes whose day passed, and nothing was said of that yet: the mailbox was read after the day ended, and no mail from
 * before it still waits to be sorted or looked into. Whether one was found is for wants.ts, which knows the senders. A
 * job that can't tell which mails it is about may have it. The plus is there as in IN_PLAY.
 */
export const MISSING = `SELECT w.* FROM wants w WHERE w.state = 'open' AND w.missing_by <= :now
  AND NOT EXISTS (SELECT 1 FROM nudges n WHERE n.key = 'want|' || w.id || '|missing')
  AND EXISTS (SELECT 1 FROM sources s WHERE s.name = 'mail' AND s.looked > w.missing_by)
  AND NOT EXISTS (SELECT 1 FROM jobs j WHERE +j.runner = 'initiative' AND j.state IN ('waiting', 'running')
    AND (NOT json_valid(j.woke) OR EXISTS (SELECT 1 FROM ${idsIn('j.woke')} x JOIN inbox i ON i.id = x.value
      WHERE i.at <= w.missing_by)))`;

/** A feature wants to tell the owner something. One that still waits is replaced by its newer self. */
export const ASK = `INSERT INTO notices (name, notice, made) VALUES (:name, :notice, :now)
ON CONFLICT (name) WHERE way IS NULL DO UPDATE SET notice = excluded.notice`;
export const WENT = `UPDATE notices SET way = :way, counts = :counts, went = :now WHERE id = :id AND way IS NULL`;
/** macOS didn't show it, so it was no interruption. */
export const REFUSED = `UPDATE notices SET counts = 0 WHERE id = :id`;
/** When quail interrupted in the last 24 hours, with whatever it was. */
export const TOLD = `SELECT went FROM notices WHERE counts = 1 AND went > :now - 86400000 ORDER BY went`;

export type NudgeState = 'new' | 'ready' | 'shown' | 'ended' | 'silent';
/** What the owner did with it. 'later' is no stored one: it brings the nudge back. */
export type Reacted = 'opened' | 'closed' | 'acted' | 'done' | 'later' | 'quiet' | 'sooner';

/** What the model, the sorting or a rule answered about it. */
export interface NudgeSaid extends Said {
  readonly pressing?: true;
}

/** Why it got its channel, for whyWords(). */
export interface NudgeWeighed {
  glad: number;
  most: Channel;
  least: Channel;
  because: Reason;
  worth: Record<Channel, number>;
  meetingUntil?: number;
}

/** The event a way to the next one sets out from: its name, when it ends, and its place as the map was asked it. */
export interface SetOut {
  external: string;
  end: number;
  from: string;
}

/** What a nudge made by code is about: these events, as they were in that look. `rev: null`: the event is gone. */
export interface About {
  events: readonly { external: string; rev: string | null }[];
  /** For a way: what else it was worked out from (wayKey). */
  way?: string;
  /** For a way: what the map found, for whyWords(). isStill() doesn't look at it. */
  travel?: Way;
  /**
   * For a way from the event before: that one, when it ends, and its place, which the way sets out from. isStill()
   * doesn't look at it either.
   */
  setOut?: SetOut;
}

/** The calendar as quail last saw it, by the events' lasting names. A Meeting has more, which nobody needs here. */
type Agenda = ReadonlyMap<string, { readonly rev: string }>;

/** Whether what a nudge says is still so. It ends when not, so nobody has to remember to take it back. */
export const isStill = (a: About, now: Agenda): boolean =>
  a.events.every((e) => (now.get(e.external)?.rev ?? null) === e.rev);

export interface NewNudge {
  /** A model's: the job's cause. Code's: what it is about, with its rev. One key is said once. */
  key: string;
  /** The job's cause, by which its cards are found. None for what code made. */
  cause?: string;
  /** 'mail:<thread>', 'event:<external>', 'want:3': what is looked at together, and taken back together. */
  topic: string;
  about?: About;
  kind: NudgeKind;
  /** Who it is from, when code can stand behind the name. */
  person?: Writer;
  title: string;
  body?: string;
  label: Label;
  /** The inbox rows behind it. */
  woke: readonly number[];
  /** The wish it meets. */
  want?: number;
  run?: string;
  said: NudgeSaid;
  /** When the thing happened, or when it is meant to be said. */
  at: number;
  /** Not to be said before. */
  after?: number;
  /** No use after. */
  by?: number;
}

export interface Nudge extends NewNudge {
  id: number;
  state: NudgeState;
  channel?: Channel;
  weighed?: NudgeWeighed;
  made: number;
  /** When the owner was told; for one that comes back after 'later', the time before. */
  shown?: number;
  reaction?: Reacted;
  /** The summary it was in. */
  digest?: number;
  /** For one that ended: the owner answered it, it was no longer so, or it came too late. */
  endedWhy?: 'answered' | 'withdrawn' | 'expired';
}

const ABOUT = z.object({
  events: z.array(z.object({ external: z.string(), rev: z.string().nullable() })),
  way: z.string().optional(),
  travel: z
    .object({ from: z.string(), to: z.string(), seconds: z.number(), by: z.enum(['car', 'bike', 'foot']) })
    .optional(),
  setOut: z.object({ external: z.string(), end: z.number(), from: z.string() }).optional(),
}) satisfies z.ZodType<About>;

const YES = z.literal(true).optional();
const SAID = z.object({
  by: z.enum(['model', 'rule', 'sort']),
  welcome: z.enum(['unlikely', 'maybe', 'likely', 'sure']),
  loss: z.enum(['nothing', 'small', 'real', 'serious']),
  fades: z.enum(['minutes', 'hours', 'days']),
  pressing: YES,
  asked: YES,
  model: z.string().optional(),
}) satisfies z.ZodType<NudgeSaid>;

const REASON = oneOf<Reason>({
  worth: true,
  'quiet-hours': true,
  'day-limit': true,
  'held-down': true,
  asked: true,
  tone: true,
  stranger: true,
  unproven: true,
  invitation: true,
  old: true,
  read: true,
  'standing-yes': true,
});
const CHANNEL = z.enum(CHANNELS);
const WEIGHED = z.object({
  glad: z.number(),
  most: CHANNEL,
  least: CHANNEL,
  because: REASON,
  worth: z.record(CHANNEL, z.number()),
  meetingUntil: z.int().optional(),
}) satisfies z.ZodType<NudgeWeighed>;

const NUDGE = z
  .object({
    id: z.int(),
    key: z.string(),
    cause: maybe(z.string()),
    topic: z.string(),
    about: maybe(jsonOf(ABOUT)),
    kind: z.enum(Object.keys(NUDGE_KINDS) as [NudgeKind, ...NudgeKind[]]),
    person: maybe(WRITER),
    title: z.string(),
    body: z.string(),
    label: LABEL,
    /** A list that can't be read is none, and without a mail behind it nothing says that a row may interrupt. */
    woke: jsonOf(z.array(z.int())).catch([]),
    want: maybe(z.int()),
    run: maybe(z.string()),
    said: jsonOf(SAID),
    /** Only for the owner's "why?": the channel has a column of its own. */
    weighed: maybe(jsonOf(WEIGHED)).catch(undefined),
    channel: maybe(CHANNEL),
    state: z.enum(['new', 'ready', 'shown', 'ended', 'silent']),
    ended_why: maybe(z.enum(['answered', 'withdrawn', 'expired'])),
    at: z.int(),
    after: maybe(z.int()),
    by: maybe(z.int()),
    digest: maybe(z.int()),
    made: z.int(),
    shown: maybe(z.int()),
    reaction: maybe(z.enum(['opened', 'closed', 'acted', 'done', 'quiet', 'sooner'])),
  })
  .transform(({ ended_why: endedWhy, ...same }): Nudge => ({ ...same, endedWhy }));

/** A row of `nudges`; undefined when it can't be read, and then it is not said. */
export const parseNudge = (row: unknown): Nudge | undefined => NUDGE.safeParse(row).data;

const nudgesOf = (rows: readonly unknown[]): Nudge[] => rows.flatMap((row) => parseNudge(row) ?? []);

/**
 * Writes what quail could say and gives its id. A job that starts again rewrites its row; undefined when the row's
 * channel is chosen already, or it was taken back. It throws, and writes nothing, when the row could not be read back:
 * it would never be said, and nobody would hear of that.
 */
export function addNudge(n: NewNudge, now: number): number | undefined {
  return inTransaction(() => {
    const written = getDb()
      .prepare(ADD)
      .get({
        key: n.key,
        cause: n.cause ?? null,
        topic: n.topic,
        about: n.about ? JSON.stringify(n.about) : null,
        kind: n.kind,
        person: n.person ? personAsKept(n.person) : null,
        title: n.title,
        body: n.body ?? '',
        label: JSON.stringify(n.label),
        woke: JSON.stringify(n.woke),
        want: n.want ?? null,
        run: n.run ?? null,
        said: JSON.stringify(n.said),
        at: n.at,
        after: n.after ?? null,
        by: n.by ?? null,
        now,
      });
    if (!written) return undefined;
    const id = Number(written.id);
    if (!readNudge(id))
      throw new Error(`What quail has to say about ${n.topic} can't be read back, so it was not written.`);
    return id;
  });
}

/** One nudge, whatever became of it. */
export const readNudge = (id: number): Nudge | undefined =>
  parseNudge(getDb().prepare('SELECT * FROM nudges WHERE id = ?').get(id));

/** All that quail ever had to say about a topic, oldest first. */
export const nudgesAbout = (topic: string): Nudge[] =>
  nudgesOf(getDb().prepare('SELECT * FROM nudges WHERE topic = ? ORDER BY made, id').all(topic));

/** What the owner was told and has neither answered nor put off, newest first. */
export const shownNudges = (): Nudge[] =>
  nudgesOf(getDb().prepare("SELECT * FROM nudges WHERE state = 'shown' ORDER BY shown DESC, id DESC").all());

/** What needs a channel (`new`) or can be shown (`ready`) now, and whose conversation nobody is looking at. */
export const openNudges = (state: 'new' | 'ready', now: number): Nudge[] =>
  nudgesOf(getDb().prepare(OPEN).all({ state, now }));

/** Settles how a nudge is said. False: it was settled before, or taken back. */
export function chooseChannel(id: number, channel: Channel, weighed: NudgeWeighed, now: number): boolean {
  return (
    getDb()
      .prepare(CHOOSE)
      .run({ id, channel, weighed: JSON.stringify(weighed), now }).changes > 0
  );
}

/**
 * Notes that the owner is told, before they are: the nudge is `shown` and its row in `notices` is written in one
 * transaction. False: somebody else showed it, it is too late or too early, or it waits for a pause. `replaces`: the
 * nudge whose notification this one takes the place of; its row in `notices` has that one's name, and the notice says
 * so, so the app puts it up under the same notification.
 */
export function showNudge(
  id: number,
  o: { now: number; digest?: number; way: NoticeWay; counts: boolean; replaces?: number },
): boolean {
  if (o.way === 'wait') return false;
  return inTransaction(() => {
    const nudge = readNudge(id);
    if (!nudge) return false;
    const claimed = getDb()
      .prepare(SHOW)
      .run({ id, digest: o.digest ?? null, now: o.now });
    if (claimed.changes === 0) return false;
    const { kind, title, body = '' } = nudge;
    const notice: AssistantNotice = {
      ...{ what: 'nudge', nudge: id, kind, title, text: body },
      ...(o.replaces !== undefined && { replaces: o.replaces }),
    };
    const name = `nudge:${o.replaces ?? id}`;
    getDb()
      .prepare(
        `INSERT INTO notices (name, notice, way, counts, made, went)
         VALUES (:name, :notice, :way, :counts, :now, :now)`,
      )
      .run({ name, notice: JSON.stringify(notice), way: o.way, counts: Number(o.counts), now: o.now });
    return true;
  });
}

/**
 * Ends what quail had to say about a topic, and withdraws the cards of those looks that still wait, found by their
 * cause, with `why` as the reason. Gives how many nudges ended. A card that was said yes to stays: `withdraw` takes back
 * one of those.
 */
export function withdrawNudges(
  topic: string,
  o: {
    now: number;
    /** Only these kinds; all of them without it. */
    kinds?: readonly NudgeKind[];
    /** Keys of nudges that stay. */
    keep?: readonly string[];
    /** Also what the owner has seen already. */
    shown: boolean;
    /** The owner did it themselves. */
    acted: boolean;
    why: string;
  },
): number {
  return inTransaction(() => {
    const ended = getDb()
      .prepare(WITHDRAW)
      .all({
        topic,
        kinds: o.kinds ? JSON.stringify(o.kinds) : null,
        keep: JSON.stringify(o.keep ?? []),
        shown: Number(o.shown),
        acted: Number(o.acted),
        now: o.now,
      });
    for (const { cause } of ended) if (typeof cause === 'string') withdrawCards(cause, o.why, o.now);
    return ended.length;
  });
}

/** Takes back the cards of one look that still wait, with `why` as the reason the owner reads. Gives how many. */
export function withdrawCards(cause: string, why: string, now: number): number {
  const cards = getDb().prepare("SELECT id FROM effects WHERE cause = ? AND state = 'waiting'").all(cause);
  return cards.filter(({ id }) => withdraw(Number(id), why, now)).length;
}

/**
 * Ends one nudge by its id, and with it the cards its look left waiting: what it says is no longer so. False when it
 * was over already.
 */
export function dropNudge(id: number, why: string, now: number): boolean {
  return inTransaction(() => {
    const nudge = readNudge(id);
    if (!getDb().prepare(DROP).run({ id, now }).changes) return false;
    if (nudge?.cause) withdrawCards(nudge.cause, why, now);
    return true;
  });
}

/** Keeps a nudge that waits to interrupt for the summary: it may not interrupt any more. False when it doesn't wait. */
export const demoteNudge = (id: number, weighed: NudgeWeighed, now: number): boolean =>
  getDb()
    .prepare(DEMOTE)
    .run({ id, weighed: JSON.stringify(weighed), now }).changes > 0;

/** Ends the lines whose cards the owner answered after they were told; how many. Before anything is shown. */
export const settleNudges = (now: number): number => Number(getDb().prepare(SETTLED).run({ now }).changes);

/** Ends what it is too late to say, and what lay a week on the page without an answer; how many. */
export const expireNudges = (now: number): number => Number(getDb().prepare(EXPIRE).run({ now }).changes);

/** The cards of quail's own looks that lie there too long, while at most `most` of them may wait. */
export const oldCards = (now: number, most: number): number[] =>
  getDb()
    .prepare(OLD_CARDS)
    .all({ now, most, back: JSON.stringify(cardsThatCameBack()) })
    .map(({ id }) => Number(id));

/**
 * Ends each open nudge whose events are no longer as it says, and gives how many. One that can't be read ends too:
 * nobody could say or answer it, and it would stand in the way of a newer one. `agenda` has to be the whole window the
 * calendar was read for, since an event that isn't in it counts as gone.
 */
export function dropStale(now: number, agenda: Agenda): number {
  const isOver = (row: unknown): boolean => {
    const nudge = parseNudge(row);
    return !nudge || (nudge.about !== undefined && !isStill(nudge.about, agenda));
  };
  const open = getDb().prepare("SELECT * FROM nudges WHERE state IN ('new', 'ready', 'shown')").all();
  const drop = getDb().prepare(DROP);
  return open.filter(isOver).filter(({ id }) => drop.run({ id: id ?? null, now }).changes > 0).length;
}

const COMES_BACK_MS = 2 * 3_600_000;

/**
 * Notes what the owner did with it; whether that changed anything. After 'later' it comes back in two hours, or at
 * `digestAt`, the time of the next summary, if that is sooner.
 */
export function react(
  id: number,
  reaction: Reacted,
  on: Surface,
  now: number,
  digestAt = Number.POSITIVE_INFINITY,
): boolean {
  const db = getDb();
  const { changes } =
    reaction === 'later'
      ? db.prepare(LATER).run({ id, after: Math.min(now + COMES_BACK_MS, digestAt), now })
      : db.prepare(REACT).run({ id, reaction, on, now });
  return changes > 0;
}

/** When quail interrupted in the 24 hours before `now`, oldest first: what Moment.told is. */
export const toldSince = (now: number): number[] =>
  getDb()
    .prepare(TOLD)
    .all({ now })
    .map(({ went }) => Number(went));

/** Where in the mailbox a mail is; the mail source writes more beside it. */
const MAIL_PLACE = jsonOf(z.object({ uid: z.int(), validity: z.int() }));

/** The mails quail still wants to say something about or look into. */
export function inPlay(now: number): { external: string; uid: number; validity: number }[] {
  const rows = getDb().prepare(IN_PLAY).all({ now });
  return rows.flatMap(({ external, data }) => {
    const place = MAIL_PLACE.safeParse(data).data;
    return place ? [{ external: String(external), ...place }] : [];
  });
}

/** When quail already answers, or answered since `since`, somebody at this place, for another reason than `cause`. */
export function answering(
  scope: string,
  cause: string,
  since: number,
): { id: number; state: EffectState; changed: number } | undefined {
  const row = getDb().prepare(ANSWERING).get({ scope, cause, since });
  return row as unknown as { id: number; state: EffectState; changed: number } | undefined;
}

const NOTICE = z.discriminatedUnion('what', [
  z.object({ what: z.literal('waiting'), count: z.int(), title: z.string().optional() }),
  z.object({
    what: z.literal('held'),
    effect: z.int(),
    due: z.int(),
    title: z.string().optional(),
    again: YES,
    screen: YES,
  }),
  z.object({ what: z.literal('unknown'), effect: z.int(), title: z.string().optional() }),
  z.object({
    ...{ what: z.literal('failed'), effect: z.int(), title: z.string().optional() },
    how: z.enum(['again', 'late', 'over', 'replaced', 'unreadable']).optional(),
  }),
  z.object({ what: z.literal('source'), source: SOURCE_NAME }),
  z.object({
    what: z.literal('nudge'),
    nudge: z.int(),
    kind: z.string(),
    title: z.string(),
    text: z.string(),
    more: z.int().optional(),
    replaces: z.int().optional(),
  }),
  z.object({
    what: z.literal('digest'),
    digest: z.int(),
    count: z.int(),
    events: z.boolean(),
    day: z.enum(['today', 'tomorrow']),
  }),
  z.object({
    what: z.literal('mission'),
    id: z.int(),
    came: z.enum(['done', 'back']),
    title: z.string().optional(),
  }),
]) satisfies z.ZodType<AssistantNotice>;

const NOTICE_ROW = z.object({
  id: z.int(),
  name: z.string(),
  notice: jsonOf(NOTICE),
  /** None while it waits for its moment. */
  way: maybe(z.enum(['sound', 'silent', 'bar', 'summary'])),
  counts: z.int().transform((n) => n === 1),
  made: z.int(),
  went: maybe(z.int()),
});
export type NoticeRow = z.infer<typeof NOTICE_ROW>;

/** A row of `notices`; undefined when it can't be read. */
export const parseNotice = (row: unknown): NoticeRow | undefined => NOTICE_ROW.safeParse(row).data;

/** Asks for a notification named by what it is about. One of that name that still waits is replaced. */
export function addNotice(name: string, notice: AssistantNotice, now: number): void {
  getDb()
    .prepare(ASK)
    .run({ name, notice: JSON.stringify(notice), now });
}

/** The notifications that wait for their moment, oldest first. */
export const openNotices = (): NoticeRow[] =>
  getDb()
    .prepare('SELECT * FROM notices WHERE way IS NULL ORDER BY id')
    .all()
    .flatMap((row) => parseNotice(row) ?? []);

/** The newest notification of this name that went out: when it did, and the row the app answers about. */
export const lastNotice = (name: string): NoticeRow | undefined =>
  parseNotice(
    getDb().prepare('SELECT * FROM notices WHERE name = ? AND way IS NOT NULL ORDER BY id DESC LIMIT 1').get(name),
  );

/** Notes how a waiting notification goes out, before it does. False: it went already. */
export function endNotice(id: number, o: { way: Exclude<NoticeWay, 'wait'>; counts: boolean; now: number }): boolean {
  return (
    getDb()
      .prepare(WENT)
      .run({ id, way: o.way, counts: Number(o.counts), now: o.now }).changes > 0
  );
}

/**
 * The acts still held whose notice went to the menu bar alone, since a trusted yes holds them. The menu lists every
 * one of them: nothing else tells the owner before it goes out.
 */
export const heldInBar = (): number[] =>
  getDb()
    .prepare(
      `SELECT DISTINCT e.id FROM notices n JOIN effects e ON 'held:' || e.id = n.name
       WHERE n.way = 'bar' AND e.state = 'held' ORDER BY e.id`,
    )
    .all()
    .map(({ id }) => Number(id));

/** macOS said it didn't show a notification that went out: it was no interruption. */
export const refuseNotice = (id: number): boolean => getDb().prepare(REFUSED).run({ id }).changes > 0;

/** Forgets a notification that still waits, when what it says is no longer so. */
export const dropNotice = (id: number): boolean =>
  getDb().prepare('DELETE FROM notices WHERE id = ? AND way IS NULL').run(id).changes > 0;

/** A wish: what the owner asked to be told of. */
export interface NewWant {
  /** As the owner said it. */
  words: string;
  /** An address, a domain or a name it has to be from. */
  who?: string;
  channel: WishChannel;
  /** Every time, and not once. */
  again: boolean;
  /** They are also told when it has not come by then. */
  missingBy?: number;
  label: Label;
  until: number;
}

const WANT = z
  .object({
    id: z.int(),
    words: z.string(),
    who: maybe(z.string()),
    channel: z.enum(['digest', 'break', 'now']),
    again: z.int().transform((n) => n === 1),
    missing_by: maybe(z.int()),
    label: LABEL,
    state: z.enum(['open', 'met', 'ended', 'lapsed']),
    until: z.int(),
    made: z.int(),
  })
  .transform(({ missing_by: missingBy, ...same }) => ({ ...same, missingBy }) satisfies NewWant);
export type Want = z.infer<typeof WANT>;

/**
 * A row of `wants`, as MISSING gives one too; undefined when it can't be read. One whose label can't be read has the
 * writer 'unknown' and is not put before a model.
 */
export const parseWant = (row: unknown): Want | undefined => WANT.safeParse(row).data;

/**
 * Writes a wish and gives its id. Only the owner's own words may become one: no tool and no model calls this. One that
 * could not be read back is not written, since nobody would watch for it, and this throws.
 */
export function addWant(w: NewWant, now: number): number {
  return inTransaction(() => {
    const row = getDb()
      .prepare(
        `INSERT INTO wants (words, who, channel, again, missing_by, label, until, made, changed)
         VALUES (:words, :who, :channel, :again, :missingBy, :label, :until, :now, :now)
         RETURNING *`,
      )
      .get({
        words: w.words,
        who: w.who ?? null,
        channel: w.channel,
        again: Number(w.again),
        missingBy: w.missingBy ?? null,
        label: JSON.stringify(w.label),
        until: w.until,
        now,
      });
    const written = parseWant(row);
    if (!written) throw new Error("A wish can't be read back, so it was not written.");
    return written.id;
  });
}

/** The wishes quail watches for, oldest first. */
export const openWants = (): Want[] =>
  getDb()
    .prepare("SELECT * FROM wants WHERE state = 'open' ORDER BY id")
    .all()
    .flatMap((row) => parseWant(row) ?? []);

/** Stops watching: the owner said so (`ended`), or its time is up (`lapsed`). MET ends one that was met. */
export const endWant = (id: number, state: 'ended' | 'lapsed', now: number): boolean =>
  getDb()
    .prepare("UPDATE wants SET state = :state, changed = :now WHERE id = :id AND state = 'open'")
    .run({ id, state, now }).changes > 0;

/** A word of the owner's about how loud something may be. */
export interface NewTone extends Tone {
  readonly kind: NudgeKind | '';
  /** The sentence they see, which says what now holds. */
  readonly said: string;
  /** The nudge they pressed it on. */
  readonly nudge?: number;
}
export interface LiveTone extends NewTone {
  readonly id: number;
  readonly made: number;
}

/** Somebody who writes mail: an address, or all of a domain. */
const isByMail = (person: string): boolean => /^(?:mail:|domain:|@)/.test(person);

/**
 * Mail addresses and domains are kept in lower case, on a nudge as in what the owner said about it, since toneFor()
 * compares the two as they are. An event's name is the calendar's own.
 */
const personAsKept = (person: string): string => (isByMail(person) ? person.toLowerCase() : person);

/**
 * Writes what the owner said and gives its id. It takes the place of what they said about the same before, and of
 * `ends`, the words that would come before it: takeToneBack() brings those back.
 */
export function addTone(t: NewTone & { ends?: readonly number[] }, now: number): number {
  const place = { kind: t.kind, person: personAsKept(t.person) };
  return inTransaction(() => {
    const replaced = getDb()
      .prepare(
        `UPDATE tones SET ended = :now WHERE ended IS NULL
           AND ((kind = :kind AND person = :person) OR id IN (SELECT value FROM json_each(:ends))) RETURNING id`,
      )
      .all({ ...place, now, ends: JSON.stringify(t.ends ?? []) })
      .map(({ id }) => Number(id));
    const { lastInsertRowid } = getDb()
      .prepare(
        `INSERT INTO tones (kind, person, say, said, nudge, made, replaced)
         VALUES (:kind, :person, :say, :said, :nudge, :now, :replaced)`,
      )
      .run({
        ...{ ...place, say: t.say, said: t.said, nudge: t.nudge ?? null, now },
        replaced: replaced.length ? JSON.stringify(replaced) : null,
      });
    return Number(lastInsertRowid);
  });
}

/**
 * All that the owner said and didn't take back, oldest first. The table lets in nothing that can't be read, and a row
 * left out here would make quail louder than they asked.
 */
export const liveTones = (): LiveTone[] =>
  getDb()
    .prepare('SELECT id, kind, person, say, said, nudge, made FROM tones WHERE ended IS NULL ORDER BY id')
    .all()
    .map((row) => ({ ...row, nudge: row.nudge ?? undefined }) as unknown as LiveTone);

/** The owner took it back. */
export const endTone = (id: number, now: number): boolean =>
  getDb().prepare('UPDATE tones SET ended = :now WHERE id = :id AND ended IS NULL').run({ id, now }).changes > 0;

/** The words that ended with the press of :id, but for one in whose place the owner has said something since. */
const GAVE_WAY = `SELECT t.id, t.say FROM tones t
WHERE t.id IN (SELECT value FROM json_each((SELECT replaced FROM tones WHERE id = :id)))
  AND NOT EXISTS (SELECT 1 FROM tones n WHERE n.kind = t.kind AND n.person = t.person AND n.ended IS NULL)`;

/**
 * The owner took it back, so what they had said before it holds again: `back`. Only at the Mac may a press have quail
 * interrupt more, and a Sooner can be taken back anywhere: so its end brings back no other one (`staysOff`). Undefined
 * when it had ended.
 */
export function takeToneBack(id: number, now: number): { back: LiveTone[]; staysOff: boolean } | undefined {
  return inTransaction(() => {
    const word = liveTones().find((t) => t.id === id);
    if (!word || !endTone(id, now)) return undefined;
    const before = getDb().prepare(GAVE_WAY).all({ id });
    const may = before.filter(({ say }) => word.say !== 'sooner' || say !== 'sooner').map((t) => Number(t.id));
    getDb()
      .prepare('UPDATE tones SET ended = NULL WHERE id IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(may));
    return { back: liveTones().filter((t) => may.includes(t.id)), staysOff: may.length < before.length };
  });
}

/** Whose mail quail never reads: addresses, and '@example.com' for all of a domain. */
export const neverRead = (): string[] =>
  liveTones()
    .filter(({ say, person }) => say === 'unread' && isByMail(person))
    .map(({ person }) => person.replace(/^mail:/, '').replace(/^domain:/, '@'));

const DIGEST = z.object({
  id: z.int(),
  slot: z.string(),
  since: z.int(),
  /** Read with the shape of DigestBody by who shows it. null: it can't be read. */
  body: jsonOf(ANY_JSON).catch(null),
  shown: z.int(),
  read: maybe(z.int()),
});
export type DigestRow = z.infer<typeof DIGEST>;

/** Writes the summary for a time ('2026-12-28 08:00') and gives its id; undefined when there is one for it already. */
export function addDigest(d: { slot: string; since: number; body: Json }, now: number): number | undefined {
  const written = getDb()
    .prepare(
      `INSERT INTO digests (slot, since, body, shown) VALUES (:slot, :since, :body, :now)
       ON CONFLICT (slot) DO NOTHING RETURNING id`,
    )
    .get({ slot: d.slot, since: d.since, body: JSON.stringify(d.body), now });
  return written && Number(written.id);
}

/** The newest summary, or the newest before the one with the id `before`. */
export const digestBefore = (before?: number): DigestRow | undefined =>
  DIGEST.safeParse(
    getDb()
      .prepare('SELECT * FROM digests WHERE id < coalesce(?, 9223372036854775807) ORDER BY id DESC LIMIT 1')
      .get(before ?? null),
  ).data;

/** The owner has seen it; whether that is new. */
export const markDigestRead = (id: number, now: number): boolean =>
  getDb().prepare('UPDATE digests SET read = :now WHERE id = :id AND read IS NULL').run({ id, now }).changes > 0;

/**
 * The row of `assistant_state` that says that the look back at the mail from before setup was done (old.ts). It is true
 * of one mail account, so it goes with the mails.
 */
export const LOOKED_BACK = 'old:done';

/** Somebody the owner has written to. */
export interface Correspondent {
  address: string;
  name?: string;
  /** How many mails the owner sent them. */
  written: number;
  last: number;
}

/**
 * Counts one mail of the owner's for each of these people. Call it in the transaction that moves the source's cursor,
 * or a batch that is read again after a crash counts twice.
 */
export function noteWritten(people: readonly { address: string; name?: string }[], at: number): void {
  const names = new Map<string, string | undefined>();
  for (const { address, name } of people) {
    const key = address.toLowerCase();
    names.set(key, name ?? names.get(key));
  }
  const note = getDb().prepare(
    `INSERT INTO correspondents (address, name, written, last) VALUES (:address, :name, 1, :at)
     ON CONFLICT (address) DO UPDATE SET written = written + 1, last = max(last, excluded.last),
       name = CASE WHEN excluded.last >= last THEN coalesce(excluded.name, name) ELSE coalesce(name, excluded.name) END`,
  );
  for (const [address, name] of names) note.run({ address, name: name ?? null, at });
}

/** Whether, how often and when the owner wrote to an address. */
export function correspondent(address: string): Correspondent | undefined {
  const row = getDb().prepare('SELECT * FROM correspondents WHERE address = ?').get(address.toLowerCase());
  return row && ({ ...row, name: row.name ?? undefined } as unknown as Correspondent);
}

/** Whom the owner has written to since then, whom they wrote to most first. */
export const mostWritten = (since: number, most: number): string[] =>
  getDb()
    .prepare('SELECT address FROM correspondents WHERE last > ? ORDER BY written DESC, last DESC LIMIT ?')
    .all(since, most)
    .map(({ address }) => String(address));
