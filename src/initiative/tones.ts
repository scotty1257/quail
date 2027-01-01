import type { Surface, Told } from '../autonomy/desk';
import type { Writer } from '../autonomy/label';
import { inTransaction } from '../store/db';
import { addTone, type LiveTone, liveTones, type Nudge, react, takeToneBack, withdrawCards } from '../store/nudges';
import { NUDGE_KINDS, type NudgeKind } from './kinds';
import { uidOf } from './rules';
import { type Tone, toneFor } from './weigh';

/**
 * What the owner says about how loud something may be: Not this kind, Never, Not this person and Tell me sooner
 * (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 1.2 and 4.3). Who may press which is the desk's to
 * know (src/autonomy/desk.ts). A press that is meant to keep something quiet never makes it louder: a word that holds
 * already and is as quiet stays as it is.
 */

/** Whom a press is about: who this one came from, or anyone. */
export type Whose = 'person' | 'anyone';
export type Quieter = 'digest' | 'never';

export const GONE = 'Nothing was done: quail no longer has what this was about.';
const IS_OVER = 'Nothing was done: it is over already.';
const NOT_TOLD = "Nothing was done: quail hasn't told you this yet.";
/** Why the card goes of what the owner pressed Not this kind on. */
const NOT_THIS_KIND = 'You said this kind can wait for the summary.';
const NOBODY_PROVEN = "Quail can't check who this came from. Say it of this kind from anyone instead.";
const UNPROVEN = "Quail can't check that a mail really comes from them, so it can't interrupt you for it.";
const NOT_SOONER = 'Quail tells you about this kind as soon as it can already.';

const no = (text: string): Told => ({ ok: false, text });

/**
 * The address a press is about, when code can stand behind it. A sender of whom only the domain is proven is never made
 * into all of that domain, or one press on a mail from gmail.com would be about everybody there.
 */
export const personSaid = (person: Writer | undefined): string | undefined =>
  person?.startsWith('mail:') ? person.slice('mail:'.length) : undefined;

/** How quiet each word keeps something: the lower, the quieter. */
const LOUDNESS: Record<Tone['say'], number> = { never: 0, unread: 0, digest: 1, sooner: 2 };

const placeOf = (tones: readonly LiveTone[], kind: NudgeKind, person: string): LiveTone | undefined =>
  tones.find((t) => t.kind === kind && t.person === person);

function quietSaid(kind: NudgeKind, who: string | undefined, say: Quieter): string {
  const what = who ? `mail like this from ${who}` : NUDGE_KINDS[kind].plural;
  return say === 'digest' ? `Quail keeps ${what} for the summary.` : `Quail doesn't tell you about ${what} any more.`;
}

/** Why a press on a line did nothing. */
export const whyNothing = ({ state, shown }: Nudge): string =>
  shown === undefined && state !== 'ended' ? NOT_TOLD : IS_OVER;

/** The live word behind what toneFor() finds for this person, for its sentence and its number. */
function holding(tones: readonly LiveTone[], kind: NudgeKind, person: Writer | undefined): LiveTone | undefined {
  const say = toneFor(tones, kind, person);
  return say && tones.findLast((t) => t.say === say && toneFor([t], kind, person) === say);
}

/** What holds now, in a sentence. `tone`: the word this press wrote, if it did, by which it is taken back. */
interface Holds {
  said: string;
  tone?: number;
}

/** Keeps a kind quieter for one person. What holds and is as quiet already stays, and is what is said. */
function quietenFor(who: string, n: Nudge, say: Quieter, now: number): Holds {
  const holds = holding(liveTones(), n.kind, n.person);
  if (holds && LOUDNESS[holds.say] <= LOUDNESS[say]) return { said: holds.said };
  const said = quietSaid(n.kind, who, say);
  return { said, tone: addTone({ kind: n.kind, person: n.person ?? '', say, said, nudge: n.id }, now) };
}

/**
 * The same for anyone. A louder word about who this one is from would come before it, so that ends: also when one for
 * anyone holds already, which is then written anew, so that taking the press back brings theirs back.
 */
function quietenForAll(n: Nudge, say: Quieter, now: number): Holds {
  const tones = liveTones();
  const theirs = n.person ? placeOf(tones, n.kind, n.person) : undefined;
  const isLouder = theirs !== undefined && LOUDNESS[theirs.say] > LOUDNESS[say];
  const holds = placeOf(tones, n.kind, '');
  const isQuiet = holds !== undefined && LOUDNESS[holds.say] <= LOUDNESS[say];
  if (isQuiet && !isLouder) return { said: holds.said };
  const quietest = isQuiet && holds.say === 'never' ? 'never' : say;
  const said = quietSaid(n.kind, undefined, quietest);
  const ends = isLouder ? [theirs.id] : [];
  return { said, tone: addTone({ kind: n.kind, person: '', say: quietest, said, nudge: n.id, ends }, now) };
}

function quieten(n: Nudge, { whose, say }: { whose: Whose; say: Quieter }, now: number): Holds {
  const who = whose === 'person' ? personSaid(n.person) : undefined;
  return who ? quietenFor(who, n, say, now) : quietenForAll(n, say, now);
}

/**
 * Not this kind: ends the nudge and its card, and keeps what is like it for the summary, or to quail itself. From
 * anyone, where code can't stand behind who it is from, unless it is never to be said: that much the owner says
 * themselves. `again`: the nudge may be over, since the owner says more about one they pressed already.
 */
export function pressQuiet(
  n: Nudge,
  o: { whose: Whose; say: Quieter; on: Surface; again?: boolean },
  now: number,
): Told {
  if (o.say === 'never' && o.whose === 'person' && !personSaid(n.person)) return no(NOBODY_PROVEN);
  return inTransaction((): Told => {
    if (!react(n.id, 'quiet', o.on, now) && !o.again) return no(whyNothing(n));
    const { said, ...wrote } = quieten(n, o, now);
    if (n.cause) withdrawCards(n.cause, NOT_THIS_KIND, now);
    return { ok: true, text: said, ...wrote };
  });
}

/** Whom Tell me sooner would be about: a proven address, or the one event of a nudge about the day. */
function soonerFor(n: Nudge): { person: string; said: string } | undefined {
  if (n.kind === 'leave' || n.kind === 'moved') {
    const names = new Set((n.about?.events ?? []).map(({ external }) => external.split('/')[0]));
    const [name] = names;
    return names.size === 1 && uidOf(name ?? '')
      ? { person: `event:${name}`, said: 'Quail tells you about changes to this event when they come.' }
      : undefined;
  }
  const who = n.topic.startsWith('mail:') ? personSaid(n.person) : undefined;
  return who
    ? { person: `mail:${who}`, said: `Quail tells you about mail like this from ${who} when it comes.` }
    : undefined;
}

/** What the owner can hear of no sooner: quail says it at set times, or it is no one person's or event's. */
const isNeverSooner = ({ kind }: Nudge): boolean => kind === 'clash' || kind === 'follow';

/**
 * The word for anyone that keeps an event's kind quiet, whatever is said of the one event. One about a person comes
 * before the one for anyone (toneFor), but a line about an event has no person.
 */
const quietForAll = <T extends Tone>({ kind, person }: Nudge, tones: readonly T[]): T | undefined =>
  person ? undefined : tones.find((t) => t.kind === kind && t.person === '');

/** Whether Tell me sooner has something to do. */
export function canBeSooner(n: Nudge, tones: readonly Tone[]): boolean {
  const about = isNeverSooner(n) ? undefined : soonerFor(n);
  if (!about || quietForAll(n, tones)) return false;
  return !tones.some((t) => t.say === 'sooner' && t.kind === n.kind && t.person === about.person);
}

/** Tell me sooner. It lets quail interrupt, so the desk takes it only at the Mac. */
export function pressSooner(n: Nudge, on: Surface, now: number): Told {
  if (isNeverSooner(n)) return no(NOT_SOONER);
  const about = soonerFor(n);
  if (!about) return no(UNPROVEN);
  return inTransaction((): Told => {
    const tones = liveTones();
    const quiet = quietForAll(n, tones);
    if (quiet) return no(`Nothing changed. ${quiet.said} Take that back first.`);
    react(n.id, 'sooner', on, now);
    if (placeOf(tones, n.kind, about.person)?.say === 'sooner') return { ok: true, text: about.said };
    const tone = addTone({ kind: n.kind, person: about.person, say: 'sooner', said: about.said, nudge: n.id }, now);
    return { ok: true, text: about.said, tone };
  });
}

/** What holds once a word is taken back. */
const BACK_SAID: Record<Tone['say'], string> = {
  unread: 'Quail reads their mail again when new mail comes.',
  never: 'Quail tells you about it again.',
  digest: 'Quail no longer keeps it for the summary.',
  sooner: 'Quail no longer tells you sooner.',
};

const STAYS_OFF = 'You had asked for it once before, and that stays off too: only Quail on your Mac can bring it back.';

/** Takes a word back, and says what holds then: what they had said before it, or nothing. */
export function takeBack(t: LiveTone, now: number): Told {
  const taken = takeToneBack(t.id, now);
  if (!taken) return no(IS_OVER);
  const { back, staysOff } = taken;
  const before = back.map(({ said }) => said).join(' ');
  const text = before ? `What you said before holds again. ${before}` : BACK_SAID[t.say];
  return { ok: true, text: staysOff ? `${text} ${STAYS_OFF}` : text };
}
