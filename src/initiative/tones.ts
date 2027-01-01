import type { Surface, Told } from '../autonomy/desk';
import type { Writer } from '../autonomy/label';
import { isMailAddress } from '../mail/address';
import { deleteSessionsById, getDb, inTransaction } from '../store/db';
import {
  addTone,
  dropNudge,
  endTone,
  type LiveTone,
  liveTones,
  type Nudge,
  react,
  withdrawCards,
} from '../store/nudges';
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
export const IS_OVER = 'Nothing was done: it is over already.';
/** Why the card goes of what the owner pressed Not this kind on. */
const NOT_THIS_KIND = 'You said this kind can wait for the summary.';
const NOT_THIS_PERSON = "You said quail shouldn't read their mail.";
const NOBODY_PROVEN = "Quail can't check who this came from. Say it of this kind from anyone instead.";
const UNPROVEN = "Quail can't check that a mail really comes from them, so it can't interrupt you for it.";
const NOT_SOONER = 'Quail tells you about this kind as soon as it can already.';
const NO_ADDRESS = 'Write an address, such as dr@example.com, or a whole domain: @example.com.';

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

/** The live word behind what toneFor() finds for this person, for its sentence and its number. */
function holding(tones: readonly LiveTone[], kind: NudgeKind, person: Writer | undefined): LiveTone | undefined {
  const say = toneFor(tones, kind, person);
  return say && tones.findLast((t) => t.say === say && toneFor([t], kind, person) === say);
}

/** Keeps a kind quieter, for one person or anyone. What holds and is as quiet already stays, and is what is said. */
function quieten(n: Nudge, o: { whose: Whose; say: Quieter }, now: number): { said: string; tone: number } {
  const who = o.whose === 'person' ? personSaid(n.person) : undefined;
  const tones = liveTones();
  if (!who && n.person) {
    // Theirs would come before the one for anyone, and may be louder than what is asked now.
    const theirs = placeOf(tones, n.kind, n.person);
    if (theirs && LOUDNESS[theirs.say] > LOUDNESS[o.say]) endTone(theirs.id, now);
  }
  const holds = who ? holding(tones, n.kind, n.person) : placeOf(tones, n.kind, '');
  if (holds && LOUDNESS[holds.say] <= LOUDNESS[o.say]) return { said: holds.said, tone: holds.id };
  const said = quietSaid(n.kind, who, o.say);
  const tone = addTone({ kind: n.kind, person: who ? (n.person ?? '') : '', say: o.say, said, nudge: n.id }, now);
  return { said, tone };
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
    if (!react(n.id, 'quiet', o.on, now) && !o.again) return no(IS_OVER);
    const { said, tone } = quieten(n, o, now);
    if (n.cause) withdrawCards(n.cause, NOT_THIS_KIND, now);
    return { ok: true, text: said, tone };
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

/** Whether Tell me sooner has something to do. */
export function canBeSooner(n: Nudge, tones: readonly Tone[]): boolean {
  const about = isNeverSooner(n) ? undefined : soonerFor(n);
  return (
    about !== undefined && !tones.some((t) => t.say === 'sooner' && t.kind === n.kind && t.person === about.person)
  );
}

/** Tell me sooner. It lets quail interrupt, so the desk takes it only at the Mac. */
export function pressSooner(n: Nudge, on: Surface, now: number): Told {
  if (isNeverSooner(n)) return no(NOT_SOONER);
  const about = soonerFor(n);
  if (!about) return no(UNPROVEN);
  return inTransaction((): Told => {
    react(n.id, 'sooner', on, now);
    const tone = addTone({ kind: n.kind, person: about.person, say: 'sooner', said: about.said, nudge: n.id }, now);
    return { ok: true, text: about.said, tone };
  });
}

// Not this person

/** An address, or '@example.com' for all of a domain, as it is kept; undefined when it is neither. */
function addressIn(typed: string): { person: string; who: string } | undefined {
  const who = typed.trim().toLowerCase();
  if (who.startsWith('@')) return isMailAddress(`a${who}`) ? { person: who, who } : undefined;
  return isMailAddress(who) ? { person: `mail:${who}`, who } : undefined;
}

/** The mails that say they are from there, proven or not: what the owner wants gone is whatever has the name on it. */
const THEIRS = `SELECT id FROM inbox WHERE source = 'mail' AND kind IN ('mail.new', 'mail.old') AND json_valid(data)
  AND (lower(json_extract(data, '$.from')) = :who
    OR (substr(:who, 1, 1) = '@' AND substr(lower(json_extract(data, '$.from')), -length(:who)) = :who))`;
/** The rows of `t` that were woken by one of the mails :ids. */
const wokenBy = (t: string) => `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${t}.woke) THEN ${t}.woke
  ELSE '[]' END) w WHERE w.value IN (SELECT value FROM json_each(:ids)))`;

/**
 * Throws away the text of mails and what quail made of it: the lines and their cards, and the conversations of the looks
 * that read them. That something came and when stays, for the list of what quail did.
 */
function forget(who: string, now: number): void {
  const db = getDb();
  const ids = JSON.stringify(
    db
      .prepare(THEIRS)
      .all({ who })
      .map(({ id }) => Number(id)),
  );
  const about = db.prepare(`SELECT id, state FROM nudges n WHERE ${wokenBy('n')}`).all({ ids });
  for (const { id } of about) dropNudge(Number(id), NOT_THIS_PERSON, now);
  db.prepare(
    `UPDATE nudges AS n SET title = :title, body = '', about = NULL, trimmed = :now WHERE ${wokenBy('n')}`,
  ).run({ ids, now, title: `Mail from ${who}` });
  db.prepare(`DELETE FROM finds WHERE job IN (SELECT j.id FROM jobs j WHERE ${wokenBy('j')})`).run({ ids });
  const looks = db
    .prepare(
      `SELECT s.id FROM sessions s JOIN runs r ON r.session = s.uid JOIN jobs j ON j.id = r.job
       WHERE s.purpose IS NOT NULL AND ${wokenBy('j')}`,
    )
    .all({ ids });
  deleteSessionsById(looks.map(({ id }) => String(id)));
  db.prepare(
    `UPDATE inbox SET title = :title, body = NULL, data = NULL, trimmed = :now
     WHERE id IN (SELECT value FROM json_each(:ids))`,
  ).run({ ids, now, title: `Mail from ${who}` });
}

/** Not this person: quail reads no mail from there any more (neverRead), and throws away the text it had. */
export function neverReadFrom(typed: string, now: number): Told {
  const from = addressIn(typed);
  if (!from) return no(NO_ADDRESS);
  const said = `Quail doesn't read mail from ${from.who} any more, and has thrown away the text of what it had.`;
  return inTransaction((): Told => {
    const holds = liveTones().find((t) => t.say === 'unread' && t.person === from.person);
    const tone = holds?.id ?? addTone({ kind: '', person: from.person, say: 'unread', said, nudge: undefined }, now);
    forget(from.who, now);
    return { ok: true, text: said, tone };
  });
}

/** What holds once a word is taken back. */
export const BACK_SAID: Record<Tone['say'], string> = {
  unread: 'Quail reads their mail again when new mail comes.',
  never: 'Quail tells you about it again.',
  digest: 'Quail no longer keeps it for the summary.',
  sooner: 'Quail no longer tells you sooner.',
};
