import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { type Config, readConfig } from '../config';
import { setTomlValue, type TomlScalar } from '../config/edit';
import { deviceName, type ServerPasskey } from '../doorbell/mac';
import { pressNudge } from '../initiative/deliver';
import { askDraft } from '../initiative/draft';
import {
  GONE,
  pressQuiet,
  pressSooner,
  type Quieter,
  takeBack as takeWordBack,
  type Whose,
  whyNothing,
} from '../initiative/tones';
import { neverReadFrom } from '../initiative/unread';
import { digestView, initiativeNow, nudgeView } from '../initiative/view';
import { readWish, unfit } from '../initiative/wants';
import { endWish, keepRead, keepWatching, unwatched } from '../initiative/watch';
import type { AssistantView, DigestView, EffectView, NudgeView, WishForm } from '../interaction/assistant';
import { lapse } from '../keeper/news';
import type { KeeperState, NewItem } from '../keeper/types';
import { configPath } from '../paths';
import { writePrivateFile } from '../privatefs';
import {
  ASKS_BECAUSE,
  addGrant,
  addToInbox,
  END,
  END_GRANTS,
  type GrantRecord,
  grantRecord,
  HELD_TO_NEW,
  noteEffect,
  PUT_OFF,
  parseQuestion,
  proposeRow,
  putStateRow,
  REPLY,
  readEffect,
  SEND_NOW,
  startRunning,
  stopHeld,
  stopRunning,
  TURN_DOWN,
  UNDONE,
  UNREADABLE,
  WRONG,
  withdraw,
  YES,
} from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import { liveTones, markDigestRead, react as reactTo, readNudge } from '../store/nudges';
import { effectTool } from '../tools/assistant/effecttools';
import { ASSISTANT_OFF, onSameClock, TIME_PASSED } from '../tools/assistant/mail';
import { plainLine } from '../util/text';
import {
  type Allowable,
  AROUND_ITS_END_MS,
  ASKS_EACH_TIME,
  allowsAll,
  areInForce,
  endOf,
  forMission,
  fromOutcome,
  fromRow,
  fromStarter,
  isAllowable,
  isReplaced,
  linesOf,
  liveAt,
  type NotAllowable,
  onceMore,
  ownPlaces,
  sentenceOf,
  startersNow,
  usualEnd,
} from './allowable';
import { askedNow, goOnRow, hasModelHere, isSentAway, outcomeRow, viewNow } from './deskview';
import { digestOf, hasSameFiles, type Json, keyAfter } from './digest';
import type { EffectDraft, EffectRow, EffectState, Receipt } from './effect';
import { fieldsOf, isEmptied, type LookAtRows, receiptRows, viewsOf } from './effectview';
import { checkEpoch, checkEpochOnce, startEpoch } from './epoch';
import type { Need } from './grant';
import { type Kind, specOf } from './kinds';
import { join, OWNER_SAID, UNLABELLED } from './label';
import { NUMBERS } from './numbers';
import type { GrantDraft } from './offer';
import { OUTCOMES, type Outcome } from './outcomes';
import { performerOf } from './perform';
import { endsGrant } from './record';
import {
  actTakes,
  asSentence,
  inOrdinaryLine,
  isTimeOver,
  runEffect,
  saysGoesNow,
  settleUnfinished,
  TIME_IS_OVER,
} from './run';
import { clockSaid, LOOKS_LATER, waitSaid } from './said';
import { askTool, rulesNow, rulesOn, type SavedCall } from './savedcall';
import { readState } from './state';
import { daySaid, doesSaid } from './words';

/**
 * The one door for everything the owner does about the assistant (docs/superpowers/specs/2026-12-27-assistant/01-core.md,
 * 7). Security-sensitive: this is the only place where a standing yes is given, and where quail is started. Both need the
 * owner in front of this Mac or, to go on after a pause, signed in. A model, a mail, a page and a notification have no
 * way in here (test/layering.test.ts), and whatever goes wrong gives nothing.
 */

/** Where the owner is. `passkey`: a page on the web, within 5 minutes of a passkey check. `phone`: through the doorbell. */
export type Surface = 'desktop' | 'terminal' | 'passkey' | 'web' | 'phone';
/** May give quail standing authority: only at the Mac itself, where the grants are. */
export const mayGrant = (on: Surface): boolean => on === 'desktop' || on === 'terminal';
/** May change what the assistant does, looks at and sends on the machine it is connected to. */
export const isStrong = (on: Surface): boolean => mayGrant(on) || on === 'passkey';

/**
 * What came of it. `text` is ready to show. `said`: what the owner has to read first, for the caller to show and to send
 * back with the next press. `tone`: the word about how loud something is that this wrote, by which it is taken back.
 * `atTheMac`: refused because of where the owner is.
 */
export type Told =
  | { ok: true; text: string; tone?: number }
  | { ok: false; text: string; needsPasskey?: true; atTheMac?: true; said?: string };

/** `form`: with `said`, what quail understood. */
export type WishTold = Told & { form?: WishForm };

/** What the owner can press on something quail said. `opened` is only noted. */
export type Reaction = 'opened' | 'done' | 'later' | 'quiet' | 'sooner';

/**
 * What the owner answers a card with. A yes counts for what they read, and only the caller knows what it drew: another
 * window can have been shown something newer. So it sends that back, and a yes without it is refused.
 */
export interface Answer {
  answer: 'yes' | 'no';
  /** For a yes: why it asks, as the card said it (EffectView.why). */
  why?: string;
  edit?: { readonly [name: string]: Json };
  fromNowOn?: boolean;
  /** With `fromNowOn`: the sentence of the standing yes, as the card said it (EffectView.offer). */
  said?: string;
}

/** What a standing yes is made from. `grant`: one that ended less than 14 days ago, once more. */
export type AllowFrom = { effect: number } | { starter: string; place?: string } | { grant: number };

/** Everything the owner can do about the assistant. Every surface calls this and nothing below it. */
export interface Desk {
  view(): AssistantView;
  receipts(o: { before?: number; find?: string; ids?: readonly number[] }): EffectView[];
  answer(id: number, digest: string, o: Answer, on: Surface): Promise<Told>;
  reply(question: number, answer: string, on: Surface): Told;
  /** Held: stops it. Done: undoes it. */
  takeBack(id: number, on: Surface): Promise<Told>;
  sendNow(id: number, on: Surface): Promise<Told>;
  /**
   * How long doing this one may take, or undoing it, in ms: up to 30 minutes for a command. answer(), takeBack() and
   * sendNow() wait for its end, and a quail that quits meanwhile stops it halfway, so the owner has to hear that it goes on.
   */
  takes(id: number): number;
  /** For `unknown`: whether it happened, by the owner's own look. */
  settle(id: number, happened: boolean, on: Surface): Told;
  /** A new card for one that failed, expired or was stopped. */
  again(id: number, on: Surface): Told;
  wrong(id: number, on: Surface): Told;
  /**
   * `onlyLonger`: for whoever may not resume, such as a script. Quail goes on by itself at the end of a pause, so one that
   * ends sooner than the pause there is would be a Resume.
   */
  pause(o: { until?: number; onlyLonger?: boolean }): Told;
  resume(on: Surface): Told;
  /**
   * One answer of setup: sets the source, the switch, the model and the starters together, or nothing (16.4). `said`: what
   * the owner read, a line for each thing: the sentences of what it gives (OutcomeView.gives), and for a yes the question
   * (OutcomeView.asks), which says where their data goes when the model isn't on this Mac.
   */
  setUp(
    outcome: Outcome['name'],
    say: 'yes' | 'here' | 'no',
    on: Surface,
    travel?: { from: string; by: 'car' | 'bike' | 'foot' },
    said?: string,
  ): Told;
  /**
   * `said`: as in Answer, a line for each standing yes it gives. Where no view has the sentence, as for a starter with a
   * place, the first call is refused with it.
   */
  allow(from: AllowFrom, on: Surface, said?: string): Told;
  /** Puts an offer away, for 30 days or for good. */
  notNow(effect: number, forGood: boolean): Told;
  /** Called by the missions runner's own desk part when the owner approves a plan. All or none. */
  allowMission(mission: string, needs: readonly Need[], until: number, on: Surface): Told;
  renew(grant: number, on: Surface): Told;
  end(grant: number): Told;
  /** Ends its grants, sets its waiting and held rows `expired` and its open questions `lapsed`, in one transaction. */
  endMission(mission: string, why: string): void;
  /** The owner was asked about a standing yes they often take back, and wants it to go on. Gives nothing new. */
  goOn(grant: number): Told;
  /**
   * Believes a yes from this passkey on the phone, through the doorbell (core 12.6). Only at the Mac, after the owner
   * read which passkey it is: from then on what it signs is the owner's own answer to a card.
   */
  believe(key: ServerPasskey, on: Surface): Told;
  /** Believes a yes from it no more. It only takes away. */
  forget(passkey: string): Told;

  // What quail said by itself (spec-initiative.md, 11.3). Quieter goes from anywhere. What has quail speak more, or has
  // a model read a mail, goes only from the Mac, as a standing yes does.

  /** One thing quail said, or kept to itself, whatever became of it. */
  said(nudge: number): NudgeView | undefined;
  /** What the owner pressed on something quail said. `sooner` lets quail interrupt them. */
  react(nudge: number, reaction: Reaction, on: Surface): Told;
  /** Has quail draft an answer for it now. The draft waits on a card. */
  draft(nudge: number, on: Surface): Told;
  /** How loud what is like this nudge may be, from this person or anyone. */
  tone(nudge: number, whose: Whose, say: Quieter | 'sooner', on: Surface): Told;
  /**
   * Reads no mail from an address, or '@example.com', any more, and throws away the text there was. A whole domain goes
   * only from a terminal, and only with `said`, the sentence it is refused with first: how much that takes.
   */
  neverRead(address: string, on: Surface, said?: string): Told;
  /** Takes back a word about how loud something is, for the one before it. That makes quail louder, but for a Sooner. */
  endTone(id: number, on: Surface): Told;
  /**
   * Watches the mail for what the owner typed. Without `yes` nothing is stored: it is refused with what quail would
   * watch for (`said`) and what it understood (`form`). Both come back with the yes.
   */
  watch(
    words: string,
    on: Surface,
    o: { yes?: { form: WishForm; said?: string }; signal: AbortSignal },
  ): Promise<WishTold>;
  unwatch(wish: number): Told;
  /** Watches for a wish for longer. */
  keepWatching(wish: number, on: Surface): Told;
  /** The last summary, or the last before `before`, which the owner has then read. `problem`: why it can't be shown. */
  digest(before?: number): { digest?: DigestView; problem?: string };
}

const ok = (text: string): Told => ({ ok: true, text });
const no = (text: string): Told => ({ ok: false, text });
const notFromHere = (): Told => ({ ok: false, text: 'You can do that in Quail on your Mac.', atTheMac: true });

const NOT_WHAT_WAS_SHOWN = 'This is no longer what you were shown, so nothing was done.';
const NOT_PERMITTED = "Your permissions don't allow this any more.";
const TOO_LATE = 'Its time had passed, so nothing was done.';
const ANSWERED_ALREADY = 'That was already answered, or it is too late for it.';
const WAITS_ALREADY = 'The same is waiting for you already.';
const REASON_CHANGED = 'The reason it asks has changed. Read it again.';
const NOT_FOUND = "Quail can't find that any more.";
const ALLOW_ON_THE_MAC = 'You can allow that in Quail on your Mac.';
const FROM_NOW_ON_ON_THE_MAC = `${ALLOW_ON_THE_MAC} Press Do it for this one.`;
const ASKS_FROM_NOW_ON = 'Quail asks each time from now on.';
const BY_ITSELF = 'Quail now does this by itself.';
const ASKS_ALWAYS = 'Quail always asks before this.';
const PAUSED_FOR_LONGER =
  'Quail is paused for longer than that already. Only you can have it go on sooner: type this in a terminal yourself.';
const KEEPS_ITS_TIME =
  'A mail with a time needs one, and one without goes out at once. Say No, and ask quail for the other.';
const MAY_COME_YET = "It may still be done later: press Stop if you don't want that.";

/** Why the owner can't say yet whether something happened. */
const NO_END_YET: Partial<Record<EffectState, string>> = {
  waiting: 'It needs your answer first.',
  held: 'Quail has not done this yet.',
  sending: `Quail can't note that yet. ${LOOKS_LATER}`,
};

const DAY = 24 * 3_600_000;
/** How long Not now lasts. */
const NOT_NOW_MS = 30 * DAY;
/** When an offer comes back that was put away for good. */
const NEVER = Date.UTC(9999, 0, 1);
/** The longest answer to a question. */
const LONGEST_ANSWER = 4_000;

/** Ends what is done here, with what the owner is told. In a transaction of the desk's own, nothing of that stays. */
class Refused extends Error {
  constructor(readonly told: Told) {
    super(told.text);
  }
}
function refuse(text: string): never {
  throw new Refused(no(text));
}

/**
 * Refuses what the owner agrees to while there is a line of it that they haven't read, and gives them all there is to
 * read now. That they read more is no matter: pressed twice, the first press has done some of it.
 */
function checkRead(now: readonly string[], said: string | undefined, first: string): void {
  const read = said?.split('\n') ?? [];
  if (now.every((line) => read.includes(line))) return;
  const all = now.join('\n');
  throw new Refused({ ok: false, text: `${first}: ${all}`, said: all });
}

/** The performer of a kind that isn't one: the one that does nothing. */
const NOBODY = performerOf('' as Kind);
const performerFor = (kind: string) => performerOf(kind as Kind);

/** The settings the assistant goes by: what the file says now, since a terminal or an editor may have changed it. */
function settingsNow(config: Config): Config {
  try {
    const { assistant, sources, share, mail, permissions, models } = readConfig(configPath());
    const now = { assistant, sources, share, mail, permissions };
    return { ...config, ...now, models: { ...config.models, assistant: models.assistant } };
  } catch {
    return config;
  }
}

/** What `read` gives, read when somebody first asks for it. */
function once<T>(read: () => T): () => T {
  let kept: { value: T } | undefined;
  return () => {
    kept ??= { value: read() };
    return kept.value;
  };
}

/** Compares the records with the mark beside the settings. A page is drawn all the same when that can't be read. */
function noticeOtherRecords(): void {
  try {
    checkEpochOnce();
  } catch {}
}

/** How many rows this process has written, to know whether there is anything to tell. */
const writtenSoFar = (): number => Number(getDb().prepare('SELECT total_changes() AS n').get()?.n);

/** Changes when any quail writes in the database. */
const versionNow = (): string => `${writtenSoFar()} ${getDb().prepare('PRAGMA data_version').get()?.data_version}`;

const rowOf = (id: number): EffectRow => readEffect(id) ?? refuse(isThere(id) ? UNREADABLE : NOT_FOUND);

const isThere = (id: number): boolean => getDb().prepare('SELECT 1 FROM effects WHERE id = ?').get(id) !== undefined;

/** What a standing yes can be judged by, also in a row of which the rest can't be read. */
const PLACE_OF = 'SELECT kind, scope, state, decided_by AS "by" FROM effects WHERE id = ?';
function placeOf(id: number): { kind: string; scope: string; state: string; by: string | null } {
  const found = getDb().prepare(PLACE_OF).get(id);
  return found ? (found as unknown as ReturnType<typeof placeOf>) : refuse(NOT_FOUND);
}

const waitsLike = (digest: string): boolean =>
  getDb().prepare("SELECT 1 FROM effects WHERE state = 'waiting' AND digest = ?").get(digest) !== undefined;

const digestFor = ({ draft, tool, kept }: SavedCall): string => {
  const { kind, scope, recipients, shown } = draft;
  return digestOf({ tool: tool.name, args: kept, kind, scope, recipients, shown: shown as unknown as Json });
};

/** What the owner's rules say of it, with the reason as a card keeps it. */
function judged(call: SavedCall): { denied: boolean; asks?: string } {
  const { denied, asks } = rulesOn(call);
  return { denied, asks: asks === undefined ? undefined : inOrdinaryLine(asks) };
}

/** Whether it lands at the same place, before the same people. Anything else is another act, with another answer. */
const isSamePlace = (draft: EffectDraft, { kind, scope, recipients }: EffectRow): boolean =>
  draft.kind === kind &&
  draft.scope === scope &&
  JSON.stringify([...draft.recipients].sort()) === JSON.stringify([...recipients].sort());

/** What the owner changed, with a new time on the clock their card names and not on the one the Mac has by now. */
function onTheCardsClock(edit: NonNullable<Answer['edit']>, { args }: EffectRow): NonNullable<Answer['edit']> {
  if (typeof edit.at !== 'string' || typeof args.at !== 'string') return edit;
  return { ...edit, at: onSameClock(edit.at, args.at) };
}

/** Where a row came from, for the one that takes its place: whose words led to it doesn't change. */
const originsOf = (row: EffectRow) => ({
  ...{ tool: row.tool, cause: row.cause, control: row.control, content: row.content, model: row.model },
  ...{ origin: row.origin, mission: row.mission ?? undefined, job: row.job ?? undefined, run: row.run ?? undefined },
  ...{ session: row.session ?? undefined, after: row.id },
});

/** Writes the card that takes the place of `row`: the owner's own version of it, or the same once more. */
function writeCard(row: EffectRow, call: SavedCall, as: 'edit' | 'again', why: string | undefined, now: number) {
  const digest = digestFor(call);
  if (waitsLike(digest)) refuse(WAITS_ALREADY);
  const key = keyAfter(row.key, as, digest);
  return proposeRow(call.draft, { ...originsOf(row), args: call.kept, key, state: 'waiting', why }, now);
}

/** What the owner is told of a row they had done just now. */
function cameOf({ state, receipt, shown, why, due }: EffectRow, now: number): Told {
  switch (state) {
    case 'done':
      return ok(receipt?.text ?? `Done: ${shown.title}.`);
    case 'held':
      return ok(due !== null && due > now ? `It goes out at ${clockSaid(due, now)}.` : 'Quail does it in a moment.');
    case 'sending':
      return ok('Quail is doing it now.');
    case 'waiting':
      return no(`${why ?? REASON_CHANGED} Read it again.`);
    default:
      return no(why ?? ANSWERED_ALREADY);
  }
}

/** Does a row that is due now, and says what came of it. `ifNot`: what becomes of one that couldn't be begun. */
async function carryOut(id: number, ifNot: (why: string) => string): Promise<Told> {
  try {
    const after = await runEffect(id, { now: Date.now, signal: new AbortController().signal, byOwner: true });
    return cameOf(after, Date.now());
  } catch (e) {
    return no(ifNot(`Quail couldn't begin this: ${asSentence(e)}`)); // it throws only when nothing was done
  }
}

/** Takes back what the owner said yes to and could not be begun, so that the keeper doesn't do it when they are gone. */
function notBegun(id: number, why: string): string {
  try {
    withdraw(id, why);
    return why;
  } catch {
    return `${why} ${MAY_COME_YET}`;
  }
}

/** "sends mail to ana@example.com": what a standing yes for this place did, after "it". */
function itDoes(place: Pick<GrantDraft, 'kind' | 'scope'>): string {
  const [verb, ...rest] = doesSaid(place, homedir()).split(' ');
  return [`${verb.toLowerCase()}s`, ...rest].join(' ');
}

/** Quail's answer to a standing yes that was given. What is sent waits first, so the owner knows they can stop it. */
function givenSaid(all: readonly { kind: string }[]): string {
  const isSending = all.some(({ kind }) => specOf(kind)?.tier === 'hold');
  return isSending ? `${BY_ITSELF} The first ones wait ${waitSaid(NUMBERS.holdMs.trial)} each.` : BY_ITSELF;
}

/** A standing yes to write, with the sentence the owner agreed to. */
interface Given {
  draft: GrantDraft;
  replaces?: Allowable['replaces'];
}

const END_AT = `UPDATE grants SET ended = :now, ended_why = 'Another one took its place.'
WHERE kind = :kind AND scope = :scope AND mission IS :mission AND ended IS NULL`;

/**
 * The only way to a standing yes. Call it in a transaction, with what was read in the same one. The one it takes the
 * place of ends by its place and not by its id, since one that can't be read is in the way as well. What that held goes
 * on when the new one allows all of it.
 */
function give({ draft, replaces }: Given, on: Surface, now: number): void {
  if (on !== 'desktop' && on !== 'terminal') refuse(ALLOW_ON_THE_MAC);
  const { kind, scope, mission } = draft;
  getDb().prepare(END_AT).run({ now, kind, scope, mission });
  const id = addGrant(draft, { said: sentenceOf(draft), on, now });
  if (replaces && allowsAll(draft, replaces)) getDb().prepare(HELD_TO_NEW).run({ old: replaces.id, new: id });
}

/** Whether a pause until then ends before the one there is, if there is one. A pause without a time has no end. */
const endsSooner = (until = Number.POSITIVE_INFINITY, paused?: AssistantView['paused']): boolean =>
  paused !== undefined && until < (paused.until ?? Number.POSITIVE_INFINITY);

type Setting = readonly [table: 'sources' | 'share' | 'assistant', key: string, value: TomlScalar];

/** Writes settings together with rows, all of it or nothing: the file goes last, and back when the rows can't stay. */
function withSettings(settings: readonly Setting[], writeRows: () => void): void {
  const path = configPath();
  const before = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  const after = settings.reduce((text, [table, key, value]) => setTomlValue(text, table, key, value), before ?? '');
  let isWritten = false;
  try {
    inTransaction(() => {
      writeRows();
      if (after === (before ?? '')) return;
      isWritten = true;
      writePrivateFile(path, after);
    });
  } catch (e) {
    if (isWritten && before !== undefined) writePrivateFile(path, before);
    else if (isWritten) rmSync(path, { force: true });
    throw e;
  }
}

/** The standing yeses the owner agrees to, when they read the sentence of each, a line for each. */
const checkSentence = (all: readonly Allowable[], said: string | undefined): void =>
  checkRead(linesOf(all), said, 'Read what you would allow now, then press it again');

/** An answer to a question as it is kept, with whose words it is. One to a question that can't be read is nobody's. */
function answerTo(question: number, text: string): Pick<NewItem, 'who' | 'label'> & { body: string } {
  const asked = parseQuestion(getDb().prepare('SELECT * FROM questions WHERE id = ?').get(question));
  if (!asked) return { body: text, label: UNLABELLED };
  const words = plainLine(text); // what the owner could see of a choice is all they chose
  const isChoice = asked.choices.some((choice) => plainLine(choice) === words);
  return isChoice
    ? { body: words, label: join(asked.label, OWNER_SAID) }
    : { body: text, who: 'owner', label: OWNER_SAID };
}

/** What setup is told to do, as the settings it changes. A model on this Mac needs no leave to send anything. */
function settingsFor(outcome: Outcome, say: 'yes' | 'here', config: Config): Setting[] {
  const { sources, shows } = outcome;
  const isSent = say === 'yes' && isSentAway(config);
  return [
    ...sources.map((name): Setting => ['sources', name, true]),
    ...(isSent ? shows.map((kind): Setting => ['share', kind, true]) : []),
  ];
}

class OwnersDesk implements Desk {
  /** Goes up over a restart too, since it starts at the time. */
  private rev = Date.now();
  private seen = '';

  constructor(
    private readonly config: Config,
    private readonly changed: () => void,
    private readonly keeper: () => KeeperState | undefined,
  ) {}

  // Reading

  private look(): LookAtRows {
    const config = settingsNow(this.config);
    return {
      ...{ now: Date.now(), config, own: ownPlaces(), rules: once(() => rulesNow(config)) },
      canDo: (kind) => performerFor(kind) !== NOBODY && !ASKS_EACH_TIME.has(kind),
      canUndo: (kind) => performerFor(kind).undo !== undefined,
    };
  }

  view(): AssistantView {
    noticeOtherRecords();
    const look = this.look();
    const initiative = initiativeNow(look);
    const view = { ...viewNow(look, this.keeper()), ...(initiative && { initiative }) };
    // The time alone changes it too, as when a card runs out. What only the receipts show is in the version.
    const seen = JSON.stringify([versionNow(), { ...view, now: 0 }]);
    if (seen !== this.seen) this.rev++;
    this.seen = seen;
    return { ...view, rev: this.rev };
  }

  receipts(o: { before?: number; find?: string; ids?: readonly number[] }): EffectView[] {
    return viewsOf(receiptRows(o), this.look());
  }

  // How everything here ends

  /** What an error is to the owner. In a caller's transaction it goes on, so that all of that is undone. */
  private toldOf(e: unknown, wasInside: boolean): Told {
    if (e instanceof Refused) return e.told;
    if (wasInside) throw e;
    return no(`Nothing was done: ${asSentence(e)}`);
  }

  /** Does what the owner asked for, and tells whoever listens when something was written. */
  private act(work: () => Told): Told {
    const [wasInside, before] = [getDb().isTransaction, writtenSoFar()];
    try {
      return work();
    } catch (e) {
      return this.toldOf(e, wasInside);
    } finally {
      if (writtenSoFar() !== before) this.changed();
    }
  }

  private async during(work: () => Promise<Told>): Promise<Told> {
    const [wasInside, before] = [getDb().isTransaction, writtenSoFar()];
    try {
      return await work();
    } catch (e) {
      return this.toldOf(e, wasInside);
    } finally {
      if (writtenSoFar() !== before) this.changed();
    }
  }

  // Cards

  async answer(id: number, digest: string, o: Answer, on: Surface): Promise<Told> {
    if (o.answer === 'no') return this.act(() => this.turnDown(id, digest, on));
    if (o.answer !== 'yes') return no('Answer it with yes or no.');
    if (o.fromNowOn && !mayGrant(on)) return no(FROM_NOW_ON_ON_THE_MAC);
    if (o.edit && on === 'phone') return no('You can change it in Quail on your Mac.');
    return this.during(() => this.sayYes(id, digest, o, on));
  }

  private turnDown(id: number, digest: string, on: Surface): Told {
    const now = Date.now();
    return inTransaction(() => {
      const turned = getDb().prepare(TURN_DOWN).run({ id, digest, state: 'declined', on, now });
      if (!turned.changes) return no(ANSWERED_ALREADY);
      noteEffect(id, now);
      return ok("Quail won't do that.");
    });
  }

  private async sayYes(id: number, digest: string, o: Answer, on: Surface): Promise<Told> {
    checkEpochOnce();
    const card = this.cardOf(id, digest, o.why);
    if (o.fromNowOn) this.allowableFrom(card, o.said); // before their own version is written
    const row = o.edit ? await this.ownVersion(card, o.edit, on) : card;
    const news = await this.checkAgain(row);
    this.writeYes(row, o, on, news);
    this.changed();
    const told = await carryOut(row.id, (why) => notBegun(row.id, why));
    return o.fromNowOn ? { ...told, text: `${told.text} ${givenSaid([row])}` } : told;
  }

  /** The card the owner read. One whose time is over can still be there for two minutes, and ends here. */
  private cardOf(id: number, digest: string, why: string | undefined): EffectRow {
    const row = rowOf(id);
    if (row.state !== 'waiting' || row.digest !== digest) refuse(ANSWERED_ALREADY);
    if (row.expires <= Date.now()) this.over(id, TOO_LATE);
    if ((why ?? null) !== row.why) refuse(REASON_CHANGED);
    return row;
  }

  /** Takes a card back that can't be done any more, and says why. */
  private over(id: number, why: string): never {
    withdraw(id, why);
    return refuse(why);
  }

  /**
   * The saved call of a card, when it is still what the card shows and the rules allow it. A card can wait for a week, and
   * what is done is what the tool makes of the call today.
   */
  private asShown(row: EffectRow): SavedCall {
    if (!effectTool(row.tool)) refuse("This quail can't do that. A newer one wrote it.");
    const call = askTool(row);
    if ('problem' in call) return this.over(row.id, inOrdinaryLine(call.problem));
    if (digestFor(call) !== row.digest) this.over(row.id, NOT_WHAT_WAS_SHOWN);
    if (judged(call).denied) this.over(row.id, NOT_PERMITTED);
    return call;
  }

  /**
   * Leaves a card with all the reasons it has by now, when the owner has to read them first. Else it gives what is on
   * the card that their yes has to answer, which they have read: the news, or that its time is over.
   */
  private newsRead(row: EffectRow, call: SavedCall): string | undefined {
    const now = Date.now();
    const { asks } = judged(call);
    const news = performerFor(row.kind).stale?.(row);
    if (isTimeOver(row, now)) return this.overTimeRead(row, [asks && asSentence(asks), news], now);
    const why = asks && news ? `${asSentence(asks)} ${news}` : (asks ?? news);
    if (why === undefined || why === row.why) return news;
    getDb().prepare(ASKS_BECAUSE).run({ id: row.id, why, now });
    return refuse(news ? `${news} Read it again.` : REASON_CHANGED);
  }

  /**
   * newsRead() for a card whose time came and went. A yes sends it at once then, which is not what its rows say, so the
   * owner reads that first. The keeper can have said it in other words already.
   */
  private overTimeRead(row: EffectRow, reasons: readonly (string | undefined)[], now: number): string | undefined {
    const all = reasons.filter((reason) => reason !== undefined);
    if (saysGoesNow(row) && all.every((reason) => row.why?.includes(reason))) return row.why ?? undefined;
    const why = [...all, TIME_IS_OVER].join(' ');
    getDb().prepare(ASKS_BECAUSE).run({ id: row.id, why, now });
    return refuse(why);
  }

  /** What the tool has against the call, but for a time that is over and was so on the card: newsRead() says that. */
  private async refusalOf({ tool, args, ctx, draft }: SavedCall, row: EffectRow) {
    const refusal = await tool.refusal?.(args as never, ctx);
    const isOwnTime = row.notBefore !== null && draft.notBefore === row.notBefore;
    return refusal?.summary === TIME_PASSED && isOwnTime ? undefined : refusal;
  }

  /** Whether a yes to this card can count now. Gives the news on it, as newsRead() does. */
  private async checkAgain(row: EffectRow): Promise<string | undefined> {
    const call = this.asShown(row);
    const refusal = await this.refusalOf(call, row);
    if (refusal?.summary === ASSISTANT_OFF) refuse(inOrdinaryLine(refusal.output)); // the card can be answered later
    if (refusal) this.over(row.id, inOrdinaryLine(refusal.output));
    return this.newsRead(row, call);
  }

  /**
   * The yes, and the standing yes with it: both or neither. The yes is first, so that the second of two quick presses
   * hears that the card was answered, and not that there is something new to read.
   */
  private writeYes(row: EffectRow, { fromNowOn, said }: Answer, on: Surface, news: string | undefined): void {
    inTransaction(() => {
      const now = Date.now();
      const yes = { id: row.id, digest: row.digest, news: news ?? null, now, on };
      if (!getDb().prepare(YES).run(yes).changes) refuse(row.expires <= now ? TOO_LATE : ANSWERED_ALREADY);
      if (!fromNowOn) return;
      const { whole, replaces } = this.allowableFrom(row, said);
      give({ draft: whole, replaces }, on, now);
    });
  }

  /**
   * The owner's own version of a card, as a card that takes its place. They read all of the card and not only what they
   * changed, so it has to be as they read it. Nothing is written when a value is no good. The new one keeps the labels:
   * their words around a stranger's don't make it theirs. It keeps the reason too, so checkAgain() finds one that came
   * with the change.
   */
  private async ownVersion(row: EffectRow, edit: NonNullable<Answer['edit']>, on: Surface): Promise<EffectRow> {
    const names = fieldsOf(row).map(({ name }) => name);
    const other = Object.keys(edit).find((name) => !names.includes(name));
    if (other !== undefined) refuse(`${inOrdinaryLine(other)} can't be changed here. Press No, and ask for it.`);
    this.newsRead(row, this.asShown(row));
    const call = askTool(row, { ...row.args, ...onTheCardsClock(edit, row) });
    if ('problem' in call) return refuse(inOrdinaryLine(call.problem));
    if ((call.draft.notBefore === undefined) !== (row.notBefore === null)) refuse(KEEPS_ITS_TIME);
    if (!isSamePlace(call.draft, row)) refuse('That would go somewhere else. Press No, and ask for it.');
    if (!hasSameFiles(call.draft.shown, row.shown)) this.over(row.id, NOT_WHAT_WAS_SHOWN);
    if (digestFor(call) === row.digest) return row;
    const refusal = await this.refusalOf(call, row);
    if (refusal) refuse(inOrdinaryLine(refusal.output));
    // "Say yes and it goes now" is not so of a new time. Whatever else there was to read is found again.
    const hasNewTime = call.draft.notBefore !== (row.notBefore ?? undefined);
    const why = hasNewTime && saysGoesNow(row) ? undefined : (row.why ?? undefined);
    return inTransaction(() => {
      const now = Date.now();
      const { id, digest } = row;
      if (!getDb().prepare(TURN_DOWN).run({ id, digest, state: 'edited', on, now }).changes) refuse(ANSWERED_ALREADY);
      noteEffect(id, now);
      return writeCard(row, call, 'edit', why, now);
    });
  }

  /**
   * What the owner typed is theirs. A choice isn't, though they tapped it: a model wrote it after it had read what the
   * question's label says, and a stranger's words may not come back as the owner's.
   */
  reply(question: number, answer: string, on: Surface): Told {
    const text = answer.trim();
    if (!text) return no('Write an answer first.');
    if (text.length > LONGEST_ANSWER)
      return no(`Keep the answer under ${LONGEST_ANSWER.toLocaleString('en')} characters.`);
    const now = Date.now();
    return this.act(() =>
      inTransaction(() => {
        const { body, ...whose } = answerTo(question, text);
        if (!getDb().prepare(REPLY).get({ id: question, answer: body, on, now })) return no(ANSWERED_ALREADY);
        // The title is quail's own: the question can hold a stranger's words, and this one is on the owner's answer.
        const item = { external: `question:${question}`, kind: 'question.answered', title: 'You answered a question' };
        addToInbox({ ...item, ...whose, source: 'quail', at: now, body }, now);
        return ok('Quail has your answer.');
      }),
    );
  }

  again(id: number, _on: Surface): Told {
    return this.act(() =>
      inTransaction(() => {
        const now = Date.now();
        const row = rowOf(id);
        if (!['failed', 'expired', 'stopped'].includes(row.state))
          refuse('Quail can only ask again for what was not done.');
        if (isReplaced(id)) refuse('You have asked for this again already.');
        if (isEmptied(row)) refuse('Quail has thrown away what this was.');
        const call = askTool(row);
        if ('problem' in call) return no(inOrdinaryLine(call.problem));
        if (!isSamePlace(call.draft, row)) refuse('It would go somewhere else now, so ask quail for it.');
        if (call.draft.until !== undefined && call.draft.until <= now) refuse('It is too late for this one.');
        const { denied, asks } = judged(call);
        if (denied) refuse(NOT_PERMITTED);
        const why = asks ?? 'You asked for it again.';
        const isOver = (call.draft.notBefore ?? now) < now;
        writeCard(row, call, 'again', isOver ? `${asSentence(why)} ${TIME_IS_OVER}` : why, now);
        return ok('It waits for your answer again.');
      }),
    );
  }

  // What goes out, and what is done

  async sendNow(id: number, _on: Surface): Promise<Told> {
    return this.during(async () => {
      const row = rowOf(id);
      if (row.state !== 'held')
        refuse(row.state === 'waiting' ? 'It needs your answer first.' : 'It had already gone out.');
      if (row.decidedBy === 'grant' && !readState().running)
        refuse('Quail is paused, so it does nothing by itself. Press Resume first.');
      if (!getDb().prepare(SEND_NOW).run({ id, now: Date.now() }).changes) refuse('It had already gone out.');
      return carryOut(id, (why) => `${why} ${MAY_COME_YET}`);
    });
  }

  takes(id: number): number {
    const row = readEffect(id);
    return row ? actTakes(row) : 0;
  }

  async takeBack(id: number, _on: Surface): Promise<Told> {
    return this.during(async () => {
      if (stopHeld(id)) return ok(this.stoppedSaid(id));
      const row = rowOf(id);
      switch (row.state) {
        case 'done':
          return this.undo(row);
        case 'expired':
          return no("This didn't go out: its time was over.");
        case 'undone':
          return ok(`Put back: ${row.shown.title}.`);
        case 'stopped':
          return ok(this.stoppedSaid(id));
        case 'waiting':
          return no('Quail has not done this. Press No to turn it down.');
        case 'sending':
        case 'unknown':
          return no('It had already gone out.');
        default:
          return no('Nothing was done, so there is nothing to take back.');
      }
    });
  }

  /** What the owner said yes to themselves asks each time anyway. */
  private stoppedSaid(id: number): string {
    return placeOf(id).by === 'grant' ? 'Stopped. Quail asks before the next one for a day.' : 'Stopped.';
  }

  private async undo(row: EffectRow): Promise<Told> {
    const performer = performerFor(row.kind);
    if (!performer.undo) return no("This can't be undone.");
    let came: 'undone' | 'changed';
    try {
      came = await performer.undo(row);
    } catch (e) {
      return no(`Quail couldn't put it back: ${asSentence(e)} Look there to see how it is.`);
    }
    const putBack = `Put back: ${row.shown.title}.`;
    // Pressed twice at once, the second one finds nothing to put back.
    if (came === 'changed' && readEffect(row.id)?.state !== 'undone')
      return no('You have changed it since, so quail left it as it is.');
    try {
      inTransaction(() => {
        const now = Date.now();
        if (getDb().prepare(UNDONE).run({ id: row.id, now }).changes) noteEffect(row.id, now);
      });
      return ok(putBack);
    } catch (e) {
      return ok(`${putBack} Quail couldn't note that: ${asSentence(e)}`);
    }
  }

  settle(id: number, happened: boolean, _on: Surface): Told {
    return this.act(() =>
      inTransaction(() => {
        const now = Date.now();
        const row = rowOf(id);
        if (row.state !== 'unknown') return no(NO_END_YET[row.state] ?? 'Quail knows by now what came of this.');
        const found = performerFor(row.kind).settled?.(row, happened);
        const receipt: Receipt | undefined =
          found ?? (happened ? { text: `${row.shown.title}: done, you said.` } : undefined);
        const said = receipt
          ? { state: 'done', receipt: JSON.stringify(receipt), why: null }
          : { state: 'failed', receipt: null, why: 'You looked, and it was not done.' };
        getDb()
          .prepare(END)
          .run({ id, now, ...said });
        noteEffect(id, now);
        return ok(receipt ? 'Noted: it was done.' : 'Noted: it was not done. You can have quail ask again.');
      }),
    );
  }

  wrong(id: number, _on: Surface): Told {
    return this.act(() =>
      inTransaction(() => {
        const now = Date.now();
        const { kind, scope, state, by } = placeOf(id);
        if (by !== 'grant') refuse('You said yes to this one yourself.');
        if (!['done', 'undone', 'failed', 'unknown'].includes(state))
          refuse('Quail has not done this yet. Press Stop.');
        getDb().prepare(WRONG).run({ id, now });
        const why = endsGrant({ wrong: true, unknownInARow: 0 }) ?? '';
        getDb().prepare(END_GRANTS).run({ now, why, kind, scope });
        if (specOf(kind)?.tier === 'hold')
          return ok(
            `Noted. Quail asks again before it ${itDoes({ kind, scope })}. What went out can't be called back.`,
          );
        const isThereStill = state === 'done' && performerFor(kind).undo !== undefined;
        return ok(`Noted. Quail asks again from now on.${isThereStill ? ' Press Undo to take this one back.' : ''}`);
      }),
    );
  }

  // Whether it runs

  pause({ until, onlyLonger = false }: { until?: number; onlyLonger?: boolean }): Told {
    const now = Date.now();
    if (until !== undefined && until <= now) return no('Choose a time that is still to come.');
    return this.act(() =>
      inTransaction(() => {
        if (onlyLonger && endsSooner(until, readState().paused)) return no(PAUSED_FOR_LONGER);
        if (!stopRunning(now, until)) return no('Quail was not started, so there is nothing to pause.');
        return ok(
          until === undefined
            ? 'Paused. Nothing is watched, recorded or sent.'
            : `Paused until ${clockSaid(until, now)}.`,
        );
      }),
    );
  }

  /** It gives nothing that wasn't given before, so whoever is signed in may. The phone can't show what it would start. */
  resume(on: Surface): Told {
    if (on === 'phone') return no('Press Resume in Quail on your Mac.');
    return this.act(() => {
      if (!readConfig(configPath()).assistant.on) return no('The assistant is switched off. Turn it on first.');
      checkEpoch(); // it ends the standing yeses of other records, which the new mark would let pass
      const now = Date.now();
      inTransaction(() => {
        startRunning(now);
        startEpoch(now);
      });
      return ok('Quail goes on.');
    });
  }

  setUp(...[name, say, on, travel, said]: Parameters<Desk['setUp']>): Told {
    if (!mayGrant(on)) return no('You can set this up in Quail on your Mac.');
    return this.act(() => {
      const outcome = OUTCOMES.find((o) => o.name === name) ?? refuse(NOT_FOUND);
      const now = Date.now();
      if (say === 'no') {
        putStateRow(outcomeRow(name), say, now);
        return ok('Quail leaves that alone.');
      }
      if (say !== 'yes' && say !== 'here') return no('Answer it with yes, here or no.');
      checkEpochOnce();
      const look = this.look();
      if (say === 'here' && !hasModelHere(look.config))
        refuse('There is no model on this Mac to do it with. Choose one under Models.');
      const question = say === 'yes' && isSentAway(look.config) ? [askedNow(outcome, look.config)] : [];
      const settings = [...settingsFor(outcome, say, look.config), ...travelSettings(travel)];
      withSettings(settings, () => {
        const given = fromOutcome(outcome, look);
        if ('problem' in given) return refuse(given.problem);
        checkRead([...question, ...linesOf(given.all)], said, 'Read what you would allow now, then answer again');
        for (const { whole, replaces } of given.all) give({ draft: whole, replaces }, on, now);
        putStateRow(outcomeRow(name), say, now);
      });
      return ok('Quail is set up for that.');
    });
  }

  // Standing yeses

  /**
   * What a row can give, when the owner has read the sentence of it. Else it refuses and shows that: the live standing
   * yes there can have changed since the card was drawn, and the new one has all of it.
   */
  private allowableFrom(row: EffectRow, said: string | undefined): Allowable {
    const offer = this.orRefuse(fromRow(row, this.look()));
    checkSentence([offer], said);
    return offer;
  }

  private orRefuse(offer: Allowable | NotAllowable): Allowable {
    return isAllowable(offer) ? offer : refuse(offer.none ?? ASKS_ALWAYS);
  }

  allow(from: AllowFrom, on: Surface, said?: string): Told {
    if (!mayGrant(on)) return no(ALLOW_ON_THE_MAC);
    return this.act(() => {
      checkEpochOnce();
      return inTransaction(() => {
        const all = this.askedFor(from);
        if (areInForce(all)) return ok('Quail does this by itself already.');
        checkSentence(all, said);
        const now = Date.now();
        for (const { whole, replaces } of all) give({ draft: whole, replaces }, on, now);
        return ok(givenSaid(all.map((one) => one.whole)));
      });
    });
  }

  private askedFor(from: AllowFrom): Allowable[] {
    const look = this.look();
    if ('effect' in from) {
      const row = rowOf(from.effect);
      if (row.state !== 'done') refuse(row.state === 'waiting' ? 'It needs your answer first.' : ASKS_ALWAYS);
      if (row.mission !== null) refuse('Its mission has standing yeses of its own.');
      return [this.orRefuse(fromRow(row, look))];
    }
    if ('grant' in from) {
      const grant = grantRecord(from.grant) ?? refuse(NOT_FOUND);
      const end = endOf(grant, look.now);
      if (!end || grant.mission !== null) refuse('Only one that has ended can be allowed again.');
      if (end.at <= look.now - AROUND_ITS_END_MS) refuse('That one ended too long ago. Allow it anew.');
      return [this.orRefuse(onceMore(grant, look))];
    }
    const starter = startersNow(look).find(({ name }) => name === from.starter) ?? refuse("Quail can't do that yet.");
    const given = fromStarter(starter, from.place, look);
    return 'problem' in given ? refuse(given.problem) : given.all;
  }

  notNow(effect: number, forGood: boolean): Told {
    return this.act(() => {
      const now = Date.now();
      const { kind, scope } = placeOf(effect);
      getDb()
        .prepare(PUT_OFF)
        .run({ kind, scope, until: forGood ? NEVER : now + NOT_NOW_MS, now });
      return ok(forGood ? "Quail doesn't offer this again." : "Quail doesn't offer this for 30 days.");
    });
  }

  /** The plan shows the owner each of these, so each is given as it stands there and not widened. */
  allowMission(mission: string, needs: readonly Need[], until: number, on: Surface): Told {
    if (!mayGrant(on)) return no('You can start a mission in Quail on your Mac.');
    return this.act(() => {
      checkEpochOnce();
      return inTransaction(() => {
        const look = this.look();
        if (!mission || until <= look.now) refuse('The last day of this mission is over.');
        const drafts = needs.map((need) => this.orRefuse(forMission({ ...need, mission, expires: until }, look)).draft);
        if (new Set(drafts.map(({ kind, scope }) => `${kind} ${scope}`)).size < drafts.length)
          refuse('The plan asks for the same thing twice.');
        for (const draft of drafts) give({ draft, replaces: liveAt(draft, look.now) }, on, look.now);
        return ok('Quail may do what the plan needs.');
      });
    });
  }

  renew(grant: number, on: Surface): Told {
    if (!mayGrant(on)) return no(ALLOW_ON_THE_MAC);
    return this.act(() => {
      checkEpochOnce();
      return inTransaction(() => {
        const look = this.look();
        const live = this.liveOne(grant, look.now);
        if (live.mission !== null) refuse('It ends with its mission.');
        if (live.expires > look.now + AROUND_ITS_END_MS) refuse(`It lasts until ${daySaid(live.expires)}.`);
        this.orRefuse(onceMore(live, look));
        const kept = { ...live, expires: usualEnd(live.kind, look.now) };
        getDb()
          .prepare('UPDATE grants SET expires = ?, said = ? WHERE id = ?')
          .run(kept.expires, sentenceOf(kept), grant);
        return ok(`Quail goes on with this until ${daySaid(kept.expires)}.`);
      });
    });
  }

  private liveOne(id: number, now: number): GrantRecord {
    const grant = grantRecord(id) ?? refuse(NOT_FOUND);
    return endOf(grant, now) ? refuse('That one has ended.') : grant;
  }

  /** By its id alone, so that one which can't be read ends too. Pressed twice, it says the same. */
  end(grant: number): Told {
    return this.act(() => {
      getDb()
        .prepare("UPDATE grants SET ended = ?, ended_why = 'You ended it.' WHERE id = ? AND ended IS NULL")
        .run(Date.now(), grant);
      return ok(ASKS_FROM_NOW_ON);
    });
  }

  // The phone

  believe(key: ServerPasskey, on: Surface): Told {
    if (!mayGrant(on)) return no(ALLOW_ON_THE_MAC);
    const publicKey = Buffer.from(key.publicKey, 'base64url');
    if (!/^[\w-]{1,1400}$/.test(key.id) || !publicKey.length || publicKey.length > 1024)
      return no("Quail can't read that passkey. Make it again on the phone.");
    const device = deviceName(key.device);
    return this.act(() => {
      getDb()
        .prepare('INSERT OR REPLACE INTO phone_keys (id, public_key, device, made) VALUES (?, ?, ?, ?)')
        .run(key.id, publicKey, device, Date.now());
      return ok(`Quail now takes a yes from ${device} for its own.`);
    });
  }

  forget(passkey: string): Told {
    return this.act(() =>
      getDb().prepare('DELETE FROM phone_keys WHERE id = ?').run(passkey).changes
        ? ok('Quail takes no yes from that passkey any more.')
        : no("Quail didn't take a yes from that passkey."),
    );
  }

  goOn(grant: number): Told {
    return this.act(() => {
      const now = Date.now();
      putStateRow(goOnRow(this.liveOne(grant, now)), '1', now);
      return ok('Quail goes on, and you can still undo each one.');
    });
  }

  /** Throws when it can't, since a mission may not end while something of it goes on. */
  // What quail said by itself

  said(nudge: number): NudgeView | undefined {
    const found = readNudge(nudge);
    return found && nudgeView(found, this.look());
  }

  react(nudge: number, reaction: Reaction, on: Surface): Told {
    if (reaction === 'sooner') return this.tone(nudge, 'person', 'sooner', on);
    return this.act(() => {
      const now = Date.now();
      if (reaction === 'later' || reaction === 'quiet')
        return pressNudge(nudge, reaction, on, settingsNow(this.config), now);
      const about = readNudge(nudge);
      if (!about) return no(GONE);
      if (!reactTo(nudge, reaction, on, now)) return no(whyNothing(about));
      return ok(reaction === 'done' ? 'Done.' : 'Noted.');
    });
  }

  draft(nudge: number, on: Surface): Told {
    if (!mayGrant(on)) return notFromHere();
    return this.act(() => {
      const about = readNudge(nudge);
      return about ? askDraft(about, settingsNow(this.config), Date.now()) : no(GONE);
    });
  }

  tone(nudge: number, whose: Whose, say: Quieter | 'sooner', on: Surface): Told {
    if (say === 'sooner' && !mayGrant(on)) return notFromHere();
    return this.act(() => {
      const about = readNudge(nudge);
      if (!about) return no(GONE);
      const now = Date.now();
      if (say !== 'sooner') return pressQuiet(about, { whose, say, on, again: true }, now);
      if (whose === 'anyone') return no('Quail can tell you sooner of one person or event, not of anyone.');
      return pressSooner(about, on, now);
    });
  }

  neverRead(address: string, on: Surface, said?: string): Told {
    return this.act(() => neverReadFrom(address, settingsNow(this.config), { on, read: said }, Date.now()));
  }

  endTone(id: number, on: Surface): Told {
    return this.act(() => {
      const tone = liveTones().find((t) => t.id === id);
      if (!tone) return no('You have said nothing of that number, or took it back already.');
      if (tone.say !== 'sooner' && !mayGrant(on)) return notFromHere();
      return takeWordBack(tone, Date.now());
    });
  }

  async watch(
    words: string,
    on: Surface,
    { yes, signal }: { yes?: { form: WishForm; said?: string }; signal: AbortSignal },
  ): Promise<WishTold> {
    if (!mayGrant(on)) return notFromHere();
    const config = settingsNow(this.config);
    if (yes) {
      const { form, said: read } = yes;
      return this.act(() => keepRead({ words, form: { ...form, about: 'mail' }, read }, config, Date.now()));
    }
    const why = unfit(words) ?? unwatched(config);
    if (why) return no(why);
    const found = await readWish(config, words, { now: Date.now, signal });
    if ('problem' in found) return no(found.problem);
    const { about: _, ...form } = found.said;
    return { ok: false, text: 'Quail would watch your mail for this.', said: found.lines.join('\n'), form };
  }

  unwatch(wish: number): Told {
    return this.act(() => endWish(wish, Date.now()));
  }

  keepWatching(wish: number, on: Surface): Told {
    if (!mayGrant(on)) return notFromHere();
    return this.act(() => keepWatching(wish, Date.now()));
  }

  digest(before?: number): { digest?: DigestView; problem?: string } {
    const digest = digestView(before, this.look());
    if (digest === 'unreadable') return { problem: "Quail can't read that summary any more." };
    if (!digest) return {};
    if (markDigestRead(digest.id, Date.now())) this.changed();
    return { digest };
  }

  // Missions

  endMission(mission: string, why: string): void {
    const now = Date.now();
    const idsOf = (sql: string) =>
      getDb()
        .prepare(sql)
        .all(mission)
        .map(({ id }) => Number(id));
    inTransaction(() => {
      getDb()
        .prepare('UPDATE grants SET ended = ?, ended_why = ? WHERE mission = ? AND ended IS NULL')
        .run(now, why, mission);
      for (const id of idsOf("SELECT id FROM effects WHERE mission = ? AND state IN ('waiting', 'held')"))
        withdraw(id, why, now);
      for (const id of idsOf("SELECT id FROM questions WHERE runner = 'missions' AND ref = ? AND state = 'open'"))
        lapse(id, now);
      getDb()
        .prepare(
          "UPDATE waits SET state = 'dropped', changed = ? WHERE runner = 'missions' AND ref = ? AND state = 'open'",
        )
        .run(now, mission);
    });
    this.changed();
  }
}

/** Where the owner leaves from, as one line. Left empty, quail says when a thing starts and not when to leave. */
function travelSettings(travel: Parameters<Desk['setUp']>[3]): Setting[] {
  if (!travel) return [];
  return [
    ['assistant', 'travelFrom', inOrdinaryLine(travel.from)],
    ['assistant', 'travelBy', travel.by],
  ];
}

/**
 * The desk for the quail in this process. `changed` is called after each write: in the process with the keeper, its
 * poke('row'). `keeper`: what the keeper in this process says of itself, where there is one.
 */
export const createDesk = (
  config: Config,
  changed: () => void = () => {},
  keeper: () => KeeperState | undefined = () => undefined,
): Desk => new OwnersDesk(config, changed, keeper);

/**
 * Looks after what a quail left when it died. For whoever starts one, a while after. `changed`: something has its end
 * now. `isLeft`: an act has none yet, since it may take longer than that, or another quail is at it.
 */
export async function settleAfterStart(now: number): Promise<{ changed: boolean; isLeft: boolean }> {
  const before = writtenSoFar();
  await settleUnfinished(now);
  const left = getDb().prepare("SELECT 1 FROM effects WHERE state = 'sending' LIMIT 1").get();
  return { changed: writtenSoFar() !== before, isLeft: left !== undefined };
}
