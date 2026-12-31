import type { Writer } from '../autonomy/label';
import { NUDGE_KINDS, type NudgeKind } from './kinds';
import { type Channel, type Choice, type Fades, gladOf, type Loss, quieter, type Weighed, type Welcome } from './when';
import { fitOf, type Sender, type WishChannel, wishMay } from './whose';

/** What the model, the sorting or a rule of quail's own said about a row. */
export interface Said {
  readonly by: 'model' | 'rule' | 'sort';
  readonly welcome: Welcome;
  readonly loss: Loss;
  readonly fades: Fades;
  /** The owner pressed for it and waits: code sets it, from the press. */
  readonly asked?: true;
  readonly model?: string;
}

/** What weigh() needs of a row of the table `nudges`. */
export interface Row {
  /** For a row made by a rule it begins with the rule's name: `bounce|<messageId>`, `want|3|missing`. */
  readonly key: string;
  readonly kind: NudgeKind;
  /**
   * Who it is from, as far as code can stand behind it. For `domain:<domain>` only what the owner said about the whole
   * domain is found, not what they said about one address there.
   */
  readonly person?: Writer;
  readonly said: Said;
  readonly at: number;
  readonly by?: number;
  /** Already shown once: the owner pressed Later, and it comes back. */
  readonly shown?: number;
}

/** What the owner said about how loud something may be, by a press they can take back (the table `tones`). */
export interface Tone {
  /** '': of any kind. */
  readonly kind: string;
  /** '': from anyone. Else a Writer, or '@<domain>'. */
  readonly person: string;
  readonly say: 'unread' | 'never' | 'digest' | 'sooner';
}

/**
 * What code looked up about a row, right before it is weighed. Without `sender`, or `accepted` for an event, nothing
 * says that it may interrupt, so it doesn't.
 */
export interface Facts {
  /** Who wrote the newest mail behind it. */
  readonly sender?: Sender;
  /** The owner made every event it is about, said yes to it, or pressed "Tell me when to leave" for it. */
  readonly accepted?: boolean;
  /** The wish it meets. `told` and `woken` are wishMay()'s. */
  readonly wish?: {
    readonly channel: WishChannel;
    readonly who?: string;
    readonly told: boolean;
    readonly woken: number;
  };
  /** The mail came a day or more after it was sent (isOld). */
  readonly old?: boolean;
  /** What the owner did with the mail on another device. */
  readonly elsewhere?: 'read' | 'gone';
  /** A standing yes already did all that it proposed. */
  readonly did?: boolean;
  /** All that the owner said and didn't take back. */
  readonly tones: readonly Tone[];
}

/** What holds something down, by name. `asked`: the owner's own wish says how loud. */
export type Held = 'asked' | 'tone' | 'stranger' | 'unproven' | 'invitation' | 'old' | 'read' | 'standing-yes';
/** Why something isn't said louder, for `why` on the page. */
export type Reason = Choice['because'] | Held;

/** A row as channelFor() reads it, and what holds it down, if anything does. */
export interface WeighedRow extends Weighed {
  readonly held?: Held;
}

/** The loudest something may be, and why no louder. */
interface Limit {
  readonly most: Channel;
  readonly held?: Held;
}
/** What it may be for where it comes from, before the owner's other words and the time count. */
interface Origin extends Limit {
  readonly least?: Channel;
  readonly pressing?: boolean;
}

/** The rows of a rule that may interrupt whoever they are about: a mail that came back, a wish whose day passed. */
const SPEAKS_UP = /^(?:bounce\|.|want\|\d+\|missing$)/;
const ABOUT_EVENTS: readonly NudgeKind[] = ['leave', 'moved', 'clash'];

/** The domain somebody's mail is proven to come from, as a tone names it: '@example.com'. */
function domainOf(person: Writer | undefined): string | undefined {
  if (person?.startsWith('domain:')) return `@${person.slice('domain:'.length)}`;
  return person?.startsWith('mail:') ? person.slice(person.lastIndexOf('@')) : undefined;
}

/**
 * What the owner said about this kind from this person. One for both counts before one for the person, and that before
 * one for the kind; the person's own address counts before their domain.
 */
export function toneFor(tones: readonly Tone[], kind: NudgeKind, person: Writer | undefined): Tone['say'] | undefined {
  const people = [person, domainOf(person)].filter((p) => p !== undefined);
  const places = [...people.map((p) => [kind, p]), ...people.map((p) => ['', p]), [kind, '']];
  for (const [ofKind, from] of places) {
    const found = tones.find((t) => t.kind === ofKind && t.person === from);
    if (found) return found.say;
  }
  return undefined;
}

/** How much quieter each word of the owner's keeps a row: the lower, the quieter. */
const QUIET: Record<Tone['say'], number> = { never: 0, unread: 0, digest: 1, sooner: 3 };
const NOTHING_SAID = 2;
const quietness = (say: Tone['say'] | undefined) => (say === undefined ? NOTHING_SAID : QUIET[say]);

/**
 * What the owner said about a row. Where only the domain of its mail is proven, what they said of the address in From
 * counts too, but only to keep it quieter: anyone at the domain can write that From, and so claim a Sooner.
 */
function toneOf(tones: readonly Tone[], n: Row, sender: Sender | undefined): Tone['say'] | undefined {
  const said = toneFor(tones, n.kind, n.person);
  if (!n.person?.startsWith('domain:') || !sender?.address) return said;
  const address = `mail:${sender.address}` as const;
  // Only what they said of this very address: one of the domain's, or of the kind, is in `said` already.
  const ofAddress = toneFor(
    tones.filter((t) => t.person === address),
    n.kind,
    address,
  );
  if (ofAddress === undefined || ofAddress === 'sooner') return said;
  return quietness(ofAddress) < quietness(said) ? ofAddress : said;
}

/** Why somebody's mail may not interrupt; undefined for a proven address the owner has written to. */
const strangeness = (s: Sender): Held | undefined => (!s.proven ? 'unproven' : !s.known ? 'stranger' : undefined);

/** How loud a wish lets the mail be that meets it. Nothing in the mail, and no model, has a say in it. */
function wishOrigin(n: Row, wish: NonNullable<Facts['wish']>, sender: Sender | undefined): Origin {
  if (!sender) return { most: 'digest' };
  const { most, pressing } = wishMay(wish.channel, fitOf(wish.who ?? '', sender), sender, wish);
  // No model could read the mail, so nobody knows yet that it is what the owner waits for: no reason to wake them.
  if (n.said.by === 'rule' && most === 'now') return { most: 'break', least: 'break' };
  return { most, least: most, pressing, held: most === wish.channel ? 'asked' : strangeness(sender) };
}

/** How loud a row may be for where it comes from. What this doesn't know is a line in the summary. */
function originOf(n: Row, f: Facts): Origin {
  // Sorting is no reason to interrupt, whoever wrote and whatever the owner said of them: a look is.
  if (n.said.by === 'sort') return { most: 'digest' };
  const isRule = n.said.by === 'rule';
  if (isRule && SPEAKS_UP.test(n.key)) return { most: 'now' };
  if (f.wish) return wishOrigin(n, f.wish, f.sender);
  if (isRule && ABOUT_EVENTS.includes(n.kind)) {
    // Anyone can send an invitation, so one the owner hasn't answered neither interrupts nor wakes them.
    if (!f.accepted) return { most: 'digest', held: 'invitation' };
    return n.kind === 'leave' ? { most: 'now', least: 'now', pressing: true } : { most: 'now' };
  }
  if (isRule || !f.sender) return { most: 'digest' };
  const held = strangeness(f.sender);
  return held ? { most: 'digest', held } : { most: 'now' };
}

/** All that keeps a row quieter. The owner's own word comes first, so it is the reason they read. */
function limitsOn(origin: Origin, tone: Tone['say'] | undefined, f: Facts): Limit[] {
  const limits: Limit[] = [origin];
  if (tone === 'digest') limits.unshift({ most: 'digest', held: 'tone' });
  if (tone === 'never' || tone === 'unread') limits.unshift({ most: 'silent', held: 'tone' });
  if (f.old) limits.push({ most: 'digest', held: 'old' });
  // Gone from the Inbox can be a filter's work, so nothing says that they read it.
  if (f.elsewhere === 'gone') limits.push({ most: 'digest' });
  // Who asked to be told is told, though they read it already or quail did something about it.
  if (f.elsewhere === 'read' && !f.wish) limits.push({ most: 'digest', held: 'read' });
  if (f.did && !f.wish) limits.push({ most: 'digest', held: 'standing-yes' });
  return limits;
}

const louder = (a: Channel, b: Channel): Channel => (quieter(a, b) === a ? b : a);

/** The quietest a row may be, as far as nothing holds it down. */
function leastOf(n: Row, origin: Origin, tone: Tone['say'] | undefined): Channel {
  const least = origin.least ?? 'silent';
  if (tone === 'sooner' || n.shown !== undefined) return louder(least, 'break');
  // The sorting says 'nothing' of what it dropped. Whatever else it kept is worth a line.
  return n.said.by === 'sort' && n.said.loss !== 'nothing' ? louder(least, 'digest') : least;
}

/**
 * What channelFor() needs to know of a row. Asked when its channel is chosen and again right before it is shown, since
 * the owner may have read the mail or said something meanwhile. Only code's own facts make anything louder: what a
 * model said about a stranger's mail never does.
 */
export function weigh(n: Row, f: Facts): WeighedRow {
  const { welcome, loss, fades } = n.said;
  const row = { glad: gladOf(welcome, NUDGE_KINDS[n.kind].start), loss, fades, at: n.at, by: n.by };
  // The owner pressed for it and waits, so nothing holds it back. The gate shows it without sound and doesn't count it.
  if (n.said.asked) return { ...row, most: 'break', least: 'break', pressing: true };
  const origin = originOf(n, f);
  const tone = toneOf(f.tones, n, f.sender);
  const { most, held } = limitsOn(origin, tone, f).reduce((a, b) => (quieter(a.most, b.most) === a.most ? a : b));
  return {
    ...row,
    most,
    least: leastOf(n, origin, tone),
    pressing: origin.pressing === true && most === 'now',
    held,
  };
}

/** Why it isn't louder, with the name of what held it down, which channelFor() doesn't know. */
export const reasonOf = (w: WeighedRow, c: Choice): Reason =>
  c.because === 'held-down' ? (w.held ?? 'held-down') : c.because;
