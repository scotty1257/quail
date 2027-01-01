import { randomUUID } from 'node:crypto';
import type { BackgroundRun, RunEnd } from '../autonomy/background';
import type { EffectDraft } from '../autonomy/effect';
import { join, kindsIn, others, type Writer } from '../autonomy/label';
import { clockSaid } from '../autonomy/said';
import { runBackground } from '../background/run';
import { type Config, routeModel, sharedKinds } from '../config';
import { causeOf, jobRow, wokeOf } from '../keeper/earlier';
import type { InboxItem, Job } from '../keeper/types';
import { runsHere } from '../llm/providers';
import { mayGet } from '../llm/share';
import { type MailIn, mailIn, mailOut } from '../mail/data';
import { ofLiveMission, parseEffect, parseInbox, withdraw } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import {
  addNudge,
  answering,
  dropNudge,
  liveTones,
  type NewNudge,
  type Nudge,
  type NudgeSaid,
  oldCards,
  openWants,
  type Want,
  withdrawNudges,
} from '../store/nudges';
import { headText, plainLine } from '../util/text';
import { CARD_TOO_OLD, CARDS_WAITING } from './deliver';
import { beginAnew, clearLook, isForgotten } from './forget';
import type { NudgeKind } from './kinds';
import { piecesFor } from './pieces';
import { draftButton, isAskedFor, isLookAgain, pressedIn, pressedMails, pressedThere } from './pressed';
import { personOf } from './sender';

/**
 * The look into one conversation, the job `mail:<thread>` of the runner `initiative` (docs/superpowers/specs/
 * 2026-12-27-assistant/spec-initiative.md, 5.2 and 5.3): a background run of the purpose `initiative`, and what code
 * makes of how it ended. Also the lines code writes when no model can look, which the runner `nudges` writes as well
 * for a look the keeper gave up (`gaveup:<job>`). Security-sensitive: the model reads one mail a stranger may have
 * written, with tools. It can look things up, propose what waits for the owner, and say through `tell` what it would
 * say; code weighs that, and no job ends without a row.
 */

/** The start of the ref of a look. The rest is the thread. */
export const LOOK = 'mail:';

/** How often a look is tried while no model answers, before a line by code stands for it. */
const TRIES = 3;
/** As long as a line by code may be: the subject is somebody else's. */
const TITLE_MOST = 120;

/** Why the cards of an earlier look go: they were drafted before the newest mail. */
export const NEWER_MAIL = 'A newer mail came.';
/** Why a card goes that was proposed by a look whose model could not have the mail. */
const NOT_READ = "Quail couldn't read the mail this would answer.";
/** On the page, in a line that no model could read. */
export const NO_MODEL_READS =
  "Quail couldn't read this: your mail stays on this Mac, and no model runs here. Change it under Sharing.";

/** What code writes into a line: it is no reason to interrupt, whatever the mail said (weigh). */
export const SAID: Record<'drop' | 'digest', NudgeSaid> = {
  // Lost to nobody, so the line stays silent.
  drop: { by: 'sort', welcome: 'unlikely', loss: 'nothing', fades: 'days' },
  // Worth a line in the summary, and no more.
  digest: { by: 'sort', welcome: 'maybe', loss: 'small', fades: 'days' },
};

export const isNewMail = ({ source, kind }: InboxItem): boolean => source === 'mail' && kind === 'mail.new';

/** The conversation a mail belongs to, as nudges and looks name it. */
export const topicOf = (item: InboxItem): string => `${LOOK}${item.thread ?? item.external}`;

/** A mail as a line is made of: its row, whom it says it is from, and who code can stand behind. */
export interface Lined {
  item: InboxItem;
  data: Pick<MailIn, 'from' | 'name'>;
  person?: Writer;
}

/** A new mail that may be looked into: readable, and no running mission's. */
function linedOf(item: InboxItem): Lined | undefined {
  const data = mailIn.safeParse(item.data).data;
  if (!isNewMail(item) || !data || ofLiveMission(item.id)) return undefined;
  const person = personOf(item, data);
  return { item, data, ...(person && { person }) };
}

/**
 * The mails of a look the owner pressed for: also one from before setup, and one of their own that nobody answered. A
 * line from code is never made of one they sent, so it has nobody in it.
 */
function pressedFor(item: InboxItem): Lined | undefined {
  if (item.source !== 'mail' || ofLiveMission(item.id)) return undefined;
  if (item.kind === 'mail.sent') return mailOut.safeParse(item.data).success ? { item, data: { from: '' } } : undefined;
  const data = mailIn.safeParse(item.data).data;
  if (item.kind !== 'mail.old' || !data) return linedOf(item);
  const person = personOf(item, data);
  return { item, data, ...(person && { person }) };
}

/** "Ana: Lunch?", by code: what the sender calls themselves, which anyone can choose, and the subject. */
function titleOf({ item, data }: Pick<Lined, 'item' | 'data'>): string {
  const from = plainLine(data.name || data.from) || 'Somebody';
  return headText(`${from}: ${plainLine(item.title) || 'No subject'}`, TITLE_MOST);
}

/** The line code writes for a mail. One key for each mail, so writing it twice writes it once. */
export function lineOf(c: Lined, o: { kind: NudgeKind; worth: 'drop' | 'digest'; why?: string }): NewNudge {
  return {
    ...{ key: `sort|${c.item.external}`, topic: topicOf(c.item), kind: o.kind },
    ...(c.person && { person: c.person }),
    ...{ title: titleOf(c), ...(o.why && { body: o.why }), label: c.item.label, woke: [c.item.id] },
    ...{ said: SAID[o.worth], at: c.item.at },
  };
}

/** A mail that could not be written, for the log. */
export const failedSaid = (item: InboxItem, e: unknown): string =>
  `${item.id}: ${e instanceof Error ? e.message : String(e)}`;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Only the owner's own words may be put before a model as a wish: one whose label can't be read is left out. */
export const isOwners = (w: Want): boolean => !others(w.label).length;

/** One key is said once, so a line that ended gives up its own when its mail has to be said again. */
const MAKE_ROOM = "UPDATE nudges SET key = key || '|' || id WHERE key = :key AND state = 'ended'";

/**
 * The line by code of each mail, `digest`: one that sorting wrote already stays, unless `why` says on the page why no
 * model read it. One mail that can't be written holds up none of the others. `isAgain`: also for a mail whose line ended.
 */
function linesByCode(mails: readonly Lined[], now: number, why?: string, isAgain = false): string {
  let written = 0;
  const failed: string[] = [];
  for (const c of mails) {
    const key = `sort|${c.item.external}`;
    if (isAgain) getDb().prepare(MAKE_ROOM).run({ key });
    const before = getDb().prepare('SELECT kind FROM nudges WHERE key = ?').get(key);
    if (before && !why) continue;
    const kind = (before?.kind as NudgeKind | undefined) ?? 'news';
    try {
      if (addNudge(lineOf(c, { kind, worth: 'digest', ...(why && { why }) }), now) !== undefined) written++;
    } catch (e) {
      failed.push(failedSaid(c.item, e));
    }
  }
  const said = `${plural(written, 'line')} for the summary.`;
  return failed.length ? `${said} Not written: ${failed.join('; ')}.` : said;
}

/** The lines by code of mails whose line went for what somebody else wrote (unread.ts), by inbox id. */
export function linesAgain(mails: readonly number[], now: number, why?: string): void {
  const items = mails.flatMap((id) => parseInbox(getDb().prepare('SELECT * FROM inbox WHERE id = ?').get(id)) ?? []);
  linesByCode(
    items.flatMap((item) => linedOf(item) ?? []),
    now,
    why,
    true,
  );
}

/** The keys of the open lines of a topic that were made by `by`. */
const keysBy = (topic: string, by: NudgeSaid['by']): string[] =>
  getDb()
    .prepare(
      `SELECT key FROM nudges WHERE topic = ? AND state IN ('new', 'ready', 'shown')
       AND json_valid(said) AND json_extract(said, '$.by') = ?`,
    )
    .all(topic, by)
    .map(({ key }) => String(key));

/**
 * Ends what quail had to say about a topic but `keep`, and what a rule of quail's own said: a bounce or a wait for an
 * answer is no look's to take back. `shown`: also what the owner has seen.
 */
function endLines(topic: string, o: { keep: readonly string[]; shown: boolean; now: number }): number {
  const keep = [...o.keep, ...keysBy(topic, 'rule')];
  return withdrawNudges(topic, { now: o.now, keep, shown: o.shown, acted: false, why: NEWER_MAIL });
}

const mailsBehind = (lines: readonly Nudge[]): ReadonlySet<number> => new Set(lines.flatMap(({ woke }) => woke));

/**
 * Lines by code in place of what a model said before: what happens when no look could be had. A mail behind a line the
 * owner pressed Draft on needs none: that line stays, and they can press again.
 */
function linesInPlace(
  { ref, woke }: Pick<Job, 'ref' | 'woke'>,
  all: readonly Lined[],
  now: number,
  why?: string,
): string {
  const pressed = pressedThere(woke);
  const have = mailsBehind(pressed);
  const mails = all.filter(({ item }) => !have.has(item.id) && isNewMail(item));
  if (pressed.length && !mails.length) return 'The line the owner pressed stays.';
  endLines(ref, { keep: keysBy(ref, 'sort'), shown: false, now });
  return linesByCode(mails, now, why, isLookAgain(woke));
}

/**
 * The model that may read the mail: the assistant's, or the chat's when only that one runs on this Mac and mail may go
 * to no other (`share.mail`). None: neither may have it, and a line by code stands for the look. A model not known to run
 * here counts as one that doesn't.
 */
export function lookModel(config: Config): 'assistant' | 'chat' | undefined {
  const shared = sharedKinds(config);
  const mayRead = (model: string) => mayGet(runsHere(config.host, model), { background: true, shared }, 'mail');
  if (mayRead(routeModel(config, config.models.assistant || config.models.chat))) return 'assistant';
  return mayRead(routeModel(config, config.models.chat)) ? 'chat' : undefined;
}

/**
 * The cards of earlier looks into this conversation that still wait, or that a standing yes holds: they were drafted
 * before this mail. One the owner said yes to stays theirs: they can still stop it.
 */
const UNDECIDED = "(state = 'waiting' OR (state = 'held' AND decided_by = 'grant'))";
const EARLIER_CARDS = `SELECT id FROM effects WHERE cause <> :cause AND ${UNDECIDED}
  AND (job IN (SELECT id FROM jobs WHERE runner = 'initiative' AND ref = :ref)
    OR cause IN (SELECT cause FROM nudges WHERE topic = :ref AND cause IS NOT NULL))`;

/** This look's own cards that the owner has not said yes to, for a look whose model could not have the mail. */
function takeBackOwnCards(cause: string, now: number): void {
  for (const { id } of getDb().prepare(`SELECT id FROM effects WHERE cause = ? AND ${UNDECIDED}`).all(cause))
    withdraw(Number(id), NOT_READ, now);
}

/**
 * Whether a piece with mail in it was left out of what the model got: for any of the kinds it holds, since a count says
 * only how many pieces were held back for each kind. Fails closed: another piece left out for one of those kinds counts.
 */
function isMailLeftOut(run: BackgroundRun, end: RunEnd): boolean {
  const kinds = new Set(
    run.pieces
      .map(({ label }) => kindsIn(label))
      .filter((k) => k.includes('mail'))
      .flat(),
  );
  return end.leftOut.some(({ kind }) => kinds.has(kind));
}

function takeBackEarlierCards(job: Pick<Job, 'ref' | 'cause'>, now: number): void {
  for (const { id } of getDb().prepare(EARLIER_CARDS).all({ ref: job.ref, cause: job.cause }))
    withdraw(Number(id), NEWER_MAIL, now);
}

const ANSWERS = ['mail.send', 'mail.sendFiles', 'message.send'];

/**
 * One mail, one answer (BackgroundRun.check): a send to a place that another answer waits for, is held for, is on its
 * way to, or went to since the newest mail from there, waits for the owner. So no standing yes sends a second one.
 */
const oneAnswer =
  (cause: string, since: number) =>
  (d: EffectDraft): { ask: string } | undefined => {
    if (!ANSWERS.includes(d.kind)) return undefined;
    const other = answering(d.scope, cause, since);
    if (!other) return undefined;
    if (other.state === 'done')
      return { ask: `Quail already answered this at ${clockSaid(other.changed, Date.now())}.` };
    return { ask: 'Quail has another answer to this waiting.' };
  };

/** The newest card of this look that still waits or is held. */
function cardOf(cause: string): { title?: string; kind: string } | undefined {
  const row = getDb()
    .prepare("SELECT * FROM effects WHERE cause = ? AND state IN ('waiting', 'held') ORDER BY id DESC LIMIT 1")
    .get(cause);
  if (!row) return undefined;
  const card = parseEffect(row);
  return { ...(card && { title: card.shown.title }), kind: String(row.kind) };
}

/** What a line about a card is: an answer, a date, or other news. */
function kindOfCard(kind: string): NudgeKind {
  if (kind.startsWith('mail.') || kind.startsWith('message.')) return 'reply';
  return kind.startsWith('reminder') || kind.startsWith('event') ? 'date' : 'news';
}

/** A line from the card's title, for a look that proposed something and told nothing: no card appears unannounced. */
function cardLine(
  job: Pick<Job, 'ref' | 'cause' | 'woke'>,
  mails: readonly Lined[],
  card: { title?: string; kind: string },
): NewNudge {
  const newest = mails.at(-1) as Lined;
  const [first, ...more] = mails.map(({ item }) => item.label);
  return {
    ...{ key: job.cause, cause: job.cause, topic: job.ref, kind: kindOfCard(card.kind) },
    ...(newest.person && { person: newest.person }),
    title: card.title ? headText(plainLine(card.title), TITLE_MOST) : titleOf(newest),
    label: join(first, ...more),
    ...{ woke: mails.map(({ item }) => item.id), at: newest.item.at },
    said: { ...SAID.digest, ...(isAskedFor(job.woke) && { asked: true as const }) },
  };
}

/** Ends the lines the owner pressed Draft on: what came of it takes their place. */
function endPressed(pressed: readonly Nudge[], now: number): void {
  for (const { id } of pressed) dropNudge(id, NEWER_MAIL, now);
}

/** What code makes of how a look ended. Throws, to be tried again, while no model answered and tries are left. */
function afterLook(job: Job, run: BackgroundRun, end: RunEnd, mails: readonly Lined[], now: number): string {
  const pressed = pressedIn(job.woke);
  // What is said of another mail as well may be kept quiet, so then the line the owner pressed on stays beside it.
  const isAsked = isAskedFor(job.woke);
  const keep = [job.cause, ...(isAsked ? [] : pressed.map(({ key }) => key))];
  const giveWay = () => {
    endLines(job.ref, { keep, shown: true, now });
    if (isAsked) endPressed(pressed, now);
  };
  // The model was given the headings alone: what it said or proposed was not about the mail.
  if (isMailLeftOut(run, end)) {
    takeBackOwnCards(job.cause, now);
    return `No model may read this mail: ${linesInPlace(job, mails, now, NO_MODEL_READS)}`;
  }
  const told = getDb().prepare('SELECT 1 FROM nudges WHERE key = ? AND run = ?').get(job.cause, run.id);
  if (told) {
    giveWay();
    return `Looked into ${job.ref}, and has something to tell.`;
  }
  const card = cardOf(job.cause);
  if (card) {
    addNudge(cardLine(job, mails, card), now);
    giveWay();
    return `Looked into ${job.ref}: a card, and a line for it.`;
  }
  const problem = end.problem ?? 'no model answered';
  if (end.outage && job.tries < TRIES) throw new Error(`Quail couldn't look into it: ${problem}`);
  // Words alone may be what a small model meant to tell: only finish() says that there is nothing.
  if (end.state === 'done' && end.calledFinish) {
    // What was not shown yet ends. One that was stays, with Draft an answer in place of its card.
    endLines(job.ref, { keep: [], shown: false, now });
    return `Looked into ${job.ref}: nothing to tell. ${plainLine(end.said)}`.trim();
  }
  return `Quail couldn't look into it: ${problem} ${linesInPlace(job, mails, now)}`;
}

/** Takes back the cards of quail's own looks that lie there too long, as `deliver` does before it says anything. */
function tidyCards(now: number): void {
  for (const id of oldCards(now, CARDS_WAITING)) withdraw(id, CARD_TOO_OLD, now);
}

const TAKEN_OVER = 'A newer look took its place.';
const WAS_FORGOTTEN = 'The owner has quail read no more of somebody in it, so nothing of it was kept.';

/** A newer look into the same conversation waits, or is over already. */
const isTakenOver = ({ id, ref }: Pick<Job, 'id' | 'ref'>): boolean =>
  getDb().prepare("SELECT 1 FROM jobs WHERE runner = 'initiative' AND ref = ? AND id > ?").get(ref, id) !== undefined;

/** The mails a look is about, oldest first. The press of the owner counts for those behind its line alone. */
function mailsOf(woke: readonly InboxItem[]): Lined[] {
  const pressed = pressedMails(woke);
  return woke.flatMap((item) => (pressed.has(item.id) ? pressedFor(item) : linedOf(item)) ?? []);
}

/** The job `mail:<thread>`: looks into the new mails of a conversation, and gives the line for the log. */
export async function lookAtThread(
  config: Config,
  job: Job,
  o: { now: () => number; signal: AbortSignal },
): Promise<string> {
  if (isForgotten(job.id)) {
    // A try that was killed could clear nothing away.
    clearLook(job.id, o.now());
    beginAnew(job.id);
    if (isTakenOver(job)) return TAKEN_OVER;
  }
  const isAsked = isAskedFor(job.woke);
  const mails = mailsOf(job.woke);
  if (!mails.length) return 'No new mail to look into.';
  const pressed = pressedIn(job.woke);
  const model = lookModel(config);
  if (!model) return `No model may read this mail: ${linesInPlace(job, mails, o.now(), NO_MODEL_READS)}`;
  takeBackEarlierCards(job, o.now());
  const items = mails.map(({ item }) => item);
  const newest = Math.max(...items.map(({ got }) => got));
  const wishes = openWants().filter(isOwners);
  const run: BackgroundRun = {
    ...{ id: randomUUID(), purpose: 'initiative', job: job.id, ref: job.ref, cause: job.cause },
    ...(model === 'chat' && { model: 'chat' as const }),
    // The owner waits for it, so it isn't held to the night, nor counted as what quail does by itself.
    ...(isAsked && { asked: true as const }),
    pieces: piecesFor(job, items, { now: o.now(), wishes, tones: liveTones(), pressed: pressed.map(draftButton) }),
    ownWords: '',
    check: (d) => (isForgotten(job.id) ? { refuse: WAS_FORGOTTEN } : oneAnswer(job.cause, newest)(d)),
  };
  let end: RunEnd;
  try {
    end = await runBackground(config, run, { signal: o.signal });
  } finally {
    if (isForgotten(job.id)) clearLook(job.id, o.now());
  }
  if (o.signal.aborted) throw new Error('The look was stopped.');
  // As one write, since the owner can press it in another quail right now.
  const said = inTransaction(() => (isForgotten(job.id) ? WAS_FORGOTTEN : afterLook(job, run, end, mails, o.now())));
  tidyCards(o.now());
  return said;
}

/**
 * The lines by code of a look the keeper gave up (`gaveup:<job>` of the runner `nudges`): so no mail it was about waits
 * unseen.
 */
export function gaveUpLook(job: number, now: number): string {
  const row = jobRow(job);
  if (row?.runner !== 'initiative' || !row.ref.startsWith(LOOK)) return `The job ${job} was no look into mail.`;
  if (isForgotten(job)) clearLook(job, now);
  const woke = wokeOf(row);
  // The line the owner pressed Draft on stays.
  const have = mailsBehind(pressedThere(woke));
  const mails = woke.filter(({ id }) => !have.has(id)).flatMap((item) => linedOf(item) ?? []);
  // Only what this look said: a newer one may have told something since.
  const others = getDb()
    .prepare("SELECT key FROM nudges WHERE topic = ? AND cause IS NOT ? AND state IN ('new', 'ready', 'shown')")
    .all(row.ref, causeOf(row))
    .map(({ key }) => String(key));
  withdrawNudges(row.ref, { now, keep: others, shown: false, acted: false, why: NEWER_MAIL });
  return `Quail gave up looking into ${row.ref}: ${linesByCode(mails, now, undefined, isLookAgain(woke))}`;
}
