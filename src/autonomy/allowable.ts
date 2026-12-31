import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config';
import { isMailAddress, PINS_FROM } from '../mail/address';
import type { Rules } from '../settings';
import { type GrantRecord, grantRecord, grantRecords, readGrants, seenPlaces } from '../store/assistant';
import { getDb } from '../store/db';
import { mostWritten } from '../store/nudges';
import { displayText, plainLine } from '../util/text';
import type { EffectRow } from './effect';
import { type Grant, TELLABLE } from './grant';
import { type Kind, specOf } from './kinds';
import { NUMBERS } from './numbers';
import { type GrantDraft, isNameable, offerFor, offerInMission, widened } from './offer';
import type { Outcome } from './outcomes';
import { askTool, isFromChat, rulesOn } from './savedcall';
import { type OwnPlaces, placeProblem, whyNoOffer } from './standing';
import { STARTERS, type Starter } from './starters';
import { grantSentence, stillAsks } from './words';

/**
 * Which standing yes the owner could give, from what is there: a card or a receipt, a starter, or one that ended. Code
 * makes each from quail's own rows, and never from what a client sends. Nothing here gives one: only the desk does.
 */

const DAY = 24 * 3_600_000;

/** How long after its end a standing yes can be given once more, and how long before it can be kept. */
export const AROUND_ITS_END_MS = NUMBERS.days.around * DAY;

/** What one look goes by, read once for all of it. */
export interface Look {
  readonly now: number;
  readonly config: Config;
  readonly own: OwnPlaces;
  /** The owner's rules (rulesNow). Read when the first row asks for them, and then kept for all the others. */
  rules(): Rules;
  /** Whether quail does this kind by itself once it may. A standing yes for any other would promise what never comes. */
  canDo(kind: string): boolean;
}

/**
 * Kinds whose tool asks each time, whatever the owner allowed (EffectDraft.asks). alwaysAsks() has it from the tool for a
 * card, but there is no call yet for a starter, and none that can be read once the look-up behind it was cleaned away.
 */
export const ASKS_EACH_TIME: ReadonlySet<string> = new Set<Kind>(['reminder.done']);

/** The real path of quail's own folder. While there is none, '' refuses every folder. */
export function ownPlaces(): OwnPlaces {
  try {
    return { files: realpathSync(join(homedir(), NUMBERS.own)), folders: [] };
  } catch {
    return { files: '', folders: [] };
  }
}

/** A standing yes the owner can give, with the words they agree to. */
export interface Allowable {
  /** What it adds by itself. */
  draft: GrantDraft;
  /** That with all the live one at its place allows, which is what is given. */
  whole: GrantDraft;
  /** The sentence of `whole`, and of what it takes the place of. */
  said: string;
  stillAsks: string;
  /** The live one it takes the place of. */
  replaces?: Grant;
}

/** Why there can be none, for the owner. Without words it is nothing they would look for. */
export type NotAllowable = { none?: string };

export const isAllowable = (o: Allowable | NotAllowable): o is Allowable => 'whole' in o;

/** What the owner agrees to with all of these, a line for each. */
export const linesOf = (all: readonly Allowable[]): string[] => all.map(({ said }) => said);

type Place = Pick<GrantDraft, 'kind' | 'scope' | 'mission'>;

const isAt = (one: Place, other: Place): boolean =>
  one.kind === other.kind && one.scope === other.scope && one.mission === other.mission;

/** The standing yes in force at this place. */
export const liveAt = (place: Place, now: number): Grant | undefined => readGrants(now).find((g) => isAt(g, place));

/** Which domains prove the person who wrote a mail. Of one at any other the sentence says that quail can't tell. */
const pins = (domain: string): boolean => PINS_FROM.includes(domain);

/** The words of a standing yes. `replaces`: when the owner gave the one it takes the place of. */
export const sentenceOf = (d: GrantDraft, replaces?: number): string =>
  grantSentence(d, { home: homedir(), pins, replaces });

/** Whether `live` allows all that `d` does, leaving aside until when. */
export function allowsAll(live: GrantDraft, d: GrantDraft): boolean {
  if (!isAt(live, d) || live.perDay < d.perDay || d.mayTell.some((kind) => !live.mayTell.includes(kind))) return false;
  if (live.from === 'anyone') return true;
  return d.from !== 'anyone' && d.from.every((writer) => live.from.includes(writer));
}

const madeOf = (grant: Grant): number | undefined => grantRecord(grant.id)?.made;

/** The draft as the owner could agree to it, or why quail asks each time there. */
function allowable(draft: GrantDraft, look: Look): Allowable | NotAllowable {
  if (!look.canDo(draft.kind)) return { none: "Quail can't do this by itself yet." };
  const problem = placeProblem(draft, look.own);
  if (problem) return { none: problem };
  const replaces = liveAt(draft, look.now);
  const whole = widened(draft, replaces);
  const said = sentenceOf(whole, replaces && madeOf(replaces));
  return { draft, whole, said, stillAsks: stillAsks(whole, homedir()), replaces };
}

/** Until when a mission's standing yeses last, by those it has. 0: it has none, so it is over or nobody can tell. */
const missionEnds = (mission: string, now: number): number =>
  Math.max(0, ...readGrants(now).flatMap((g) => (g.mission === mission ? [g.expires] : [])));

/**
 * Why quail asks about this call each time, whatever the owner allows: a rule in their settings, or the tool. No standing
 * yes answers either. A tool can't say it any more of something that is done, such as a to-do that is ticked; decide()
 * still can.
 */
export function alwaysAsks(row: EffectRow, { config, rules }: Look): string | undefined {
  try {
    const call = askTool(row, row.args, { config });
    if ('problem' in call) return undefined;
    const { denied, asks } = rulesOn(call, rules());
    if (denied) return "Your permissions don't allow this.";
    const inALine = (reason: string) => plainLine(displayText(reason)); // it can name somebody's file
    if (call.draft.asks) return `Quail asks each time when ${inALine(call.draft.asks)}.`;
    return asks && `Quail asks each time: ${inALine(asks)}.`;
  } catch {
    return "Quail can't look at this again now."; // one row that breaks a tool is no reason to show none
  }
}

/** What a card of a mission gives, for that mission alone and no longer than what it has already. */
function forItsMission(row: EffectRow, mission: string, until: number, now: number): GrantDraft | undefined {
  const [address] = row.recipients;
  if (row.kind === 'mail.send' && row.recipients.length === 1 && isMailAddress(address))
    return offerInMission(address, mission, until);
  const draft = offerFor(row, now);
  return draft && { ...draft, mission, expires: Math.min(draft.expires, until) };
}

/**
 * The narrowest standing yes that would have covered this row. Not for what a chat asked: its place and its label are
 * the chat's, so it would cover nothing quail does by itself.
 */
export function fromRow(row: EffectRow, look: Look): Allowable | NotAllowable {
  if (isFromChat(row)) return {};
  const asks = alwaysAsks(row, look);
  if (asks) return { none: asks };
  const { mission } = row;
  const until = mission === null ? Number.POSITIVE_INFINITY : missionEnds(mission, look.now);
  if (!until) return { none: "Quail asks each time: it can't tell until when this mission goes on." };
  const draft = mission === null ? offerFor(row, look.now) : forItsMission(row, mission, until, look.now);
  return draft ? allowable(draft, look) : { none: whyNoOffer(row) ?? 'Quail always asks before this.' };
}

/** The usual end of one of this kind that starts now. */
export function usualEnd(kind: string, now: number): number {
  const { undoes, sends } = NUMBERS.days;
  return now + (specOf(kind)?.tier === 'undo' ? undoes : sends) * DAY;
}

/**
 * Whether a standing yes of this shape could be given today. A row of `grants` can be from another version or have been
 * written by somebody else, and it is given again only as far as an offer could give it.
 */
function isInShape({ kind, from, mayTell }: GrantDraft): boolean {
  const tier = specOf(kind)?.tier;
  if (tier === 'undo') return mayTell.length === 0;
  if (tier !== 'hold' || from === 'anyone') return false;
  return from.every(isNameable) && mayTell.every((told) => TELLABLE.includes(told));
}

/** What a mission's plan asks for, as a standing yes for that mission; or why it can't be one. */
export function forMission(draft: GrantDraft, look: Look): Allowable | NotAllowable {
  const spec = specOf(draft.kind);
  if (!isInShape(draft) || !spec || draft.perDay < 1 || draft.perDay > spec.perDay)
    return { none: 'Quail always asks before this.' };
  return allowable(draft, look);
}

/** One that has ended, or runs out, as it was, with a new end. */
export function onceMore({ kind, scope, from, mayTell, perDay }: Grant, look: Look): Allowable | NotAllowable {
  const most = specOf(kind)?.perDay ?? 0;
  const draft = { kind, scope, from, mayTell, mission: null, perDay: Math.min(perDay, most) };
  const again = { ...draft, expires: usualEnd(kind, look.now) };
  return isInShape(again) ? allowable(again, look) : { none: 'Quail always asks before this.' };
}

/** When a standing yes ended and why, for one that has. */
export function endOf({ ended, endedWhy, expires }: GrantRecord, now: number): { at: number; why: string } | undefined {
  if (ended !== undefined && ended < expires) return { at: ended, why: endedWhy ?? 'Quail did not note why.' };
  return expires <= now ? { at: expires, why: 'Its time was up.' } : undefined;
}

/** Those that ended lately and that no other took the place of. A mission's end with it, and come back with none. */
export function endedLately(now: number): GrantRecord[] {
  const live = readGrants(now);
  const newest = new Map<string, GrantRecord>();
  for (const grant of grantRecords(now - AROUND_ITS_END_MS)) {
    if (grant.mission !== null || !endOf(grant, now) || live.some((g) => isAt(g, grant))) continue;
    newest.set(JSON.stringify([grant.kind, grant.scope]), grant);
  }
  return [...newest.values()].reverse();
}

/** Somebody and somewhere, to ask a starter what it is about before the owner has chosen a place. */
const ANYBODY = 'somebody@example.com';

/** The kinds a starter allows. */
export function kindsOf(starter: Starter, now: number): string[] {
  const given = starter.grants(ANYBODY, { now, own: { files: '/', folders: [] }, address: ANYBODY });
  return 'problem' in given ? [] : given.map(({ kind }) => kind);
}

/** The starters quail has everything for. The others aren't there yet, and are refused by name as well. */
export const startersNow = (look: Look): Starter[] =>
  STARTERS.filter((starter) => {
    const kinds = kindsOf(starter, look.now);
    return kinds.length > 0 && kinds.every((kind) => look.canDo(kind));
  });

/** How many people a starter names to choose from. */
const MOST_PEOPLE = 10;

/**
 * The senders whose mail sorting said `drop` or `digest` to most often since then, proven to be from them. A yes for a
 * sender counts only for such mail (spec-autonomy 3.6), so one that never passes the check isn't offered.
 */
const SORTED_AWAY = `SELECT lower(json_extract(data, '$.from')) AS sender, count(*) AS n FROM inbox
WHERE source = 'mail' AND kind IN ('mail.new', 'mail.old') AND got > ? AND json_valid(data)
AND json_extract(data, '$.sorted') IN ('drop', 'digest') AND json_extract(data, '$.proven') = 1
AND who = 'mail:' || lower(json_extract(data, '$.from'))
GROUP BY sender ORDER BY n DESC, sender LIMIT ?`;

const mostSortedAway = (since: number, most: number): string[] =>
  getDb()
    .prepare(SORTED_AWAY)
    .all(since, most)
    .map(({ sender }) => String(sender))
    .filter(isMailAddress);

/** The places to choose from. A list or a calendar is one that a look-up showed, or quail's own. */
export function choicesFor(starter: Starter, now: number): string[] {
  if (!starter.place) return [];
  const kinds = kindsOf(starter, now);
  if (kinds.includes('mail.file') || kinds.includes('mail.label')) return mostSortedAway(now - 30 * DAY, MOST_PEOPLE);
  if (starter.place.typed) return mostWritten(now - 90 * DAY, MOST_PEOPLE);
  const what = kinds.includes('reminder.done') ? 'reminder' : 'event';
  return [...new Set([NUMBERS.own, ...seenPlaces(what)])];
}

/** All that a starter gives at a place, or why it can't be given there. */
export function fromStarter(
  starter: Starter,
  place: string | undefined,
  look: Look,
): { all: Allowable[] } | { problem: string } {
  const { now, own, config } = look;
  if (starter.place && !starter.place.typed && place && !choicesFor(starter, now).includes(place))
    return {
      problem: `Quail has not seen a ${starter.place.label.toLowerCase()} of that name. Choose one of the list.`,
    };
  const given = starter.grants(place, { now, own, address: config.mail.address || undefined });
  if ('problem' in given) return given;
  const all: Allowable[] = [];
  for (const draft of given) {
    const one = allowable(draft, look);
    if (!isAllowable(one)) return { problem: one.none ?? 'Quail asks each time here.' };
    all.push(one);
  }
  return all.length ? { all } : { problem: 'Quail asks each time here.' };
}

/** Whether all of these are allowed already. */
export const areInForce = (all: readonly Allowable[]): boolean =>
  all.every(({ draft, replaces }) => replaces !== undefined && allowsAll(replaces, draft));

/** What the starters of an outcome give that isn't allowed yet. One that isn't made yet doesn't hold up the rest. */
export function fromOutcome({ starters }: Outcome, look: Look): { all: Allowable[] } | { problem: string } {
  const all: Allowable[] = [];
  for (const starter of startersNow(look)) {
    if (!starters.includes(starter.name)) continue;
    const given = fromStarter(starter, undefined, look);
    if ('problem' in given) return given;
    all.push(...given.all.filter((one) => !areInForce([one])));
  }
  return { all };
}

/** Whether a standing yes is in force at the place of this row, of its mission or for all. */
export const isAllowedAt = ({ kind, scope, mission }: EffectRow, live: readonly Grant[]): boolean =>
  live.some((g) => g.kind === kind && g.scope === scope && (g.mission === null || g.mission === mission));

/** Whether anything replaced this row: the owner's own version, or the same asked again. */
export const isReplaced = (id: number): boolean =>
  getDb().prepare('SELECT 1 FROM effects WHERE after = ? LIMIT 1').get(id) !== undefined;
