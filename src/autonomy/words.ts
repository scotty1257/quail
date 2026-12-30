import { inOneLine } from '../util/text';
import { named } from './decide';
import { type Kind, specOf } from './kinds';
import type { Writer } from './label';
import { NUMBERS } from './numbers';
import type { GrantDraft } from './offer';
import { enough, RECORD, type Tally } from './record';
import { MONTHS, waitSaid } from './said';

/**
 * Where a scope is, as the owner calls it: "~/Downloads", "Quail", "ana@example.com". Whoever shares a list or a calendar
 * chose its name, so what can't be seen in one is written out.
 */
export function placeSaid(scope: string, home: string): string {
  const at = inOneLine(scope.slice(scope.indexOf(':') + 1));
  if (scope.startsWith('to:')) return at.replaceAll(',', ', ');
  if (!scope.startsWith('folder:/')) return at;
  return at === home || at.startsWith(`${home}/`) ? `~${at.slice(home.length)}` : at;
}

/**
 * The name of a list, a calendar or a folder in Notes within a sentence, in quotation marks unless it is quail's own.
 * Somebody else may have chosen it, and without them it could go on as words of quail's: "Quail: up to 1 a day".
 */
export const quoted = (name: string): string => (name === NUMBERS.own ? name : `"${name.replaceAll('"', '\\"')}"`);

/** What a standing yes lets quail do, as the start of a sentence: "Add reminders to the list Quail". */
const DOES: Record<Kind, (place: string) => string> = {
  'todo.add': () => 'Add to-dos',
  'todo.done': () => 'Tick off to-dos',
  'note.add': (p) => `Write notes in the folder ${quoted(p)}`,
  'reminder.add': (p) => `Add reminders to the list ${quoted(p)}`,
  'reminder.done': (p) => `Tick off reminders in the list ${quoted(p)}`,
  'event.add': (p) => `Put events in the calendar ${quoted(p)}`,
  'event.move': (p) => `Move events without guests in the calendar ${quoted(p)}`,
  'mail.draft': () => 'Leave replies in Drafts',
  'mail.file': (p) => `Archive mail from ${p} and mark it read`,
  'mail.label': (p) => `Label mail from ${p}, or move it to a folder`,
  'file.write': (p) => `Write files in ${p}`,
  'file.move': (p) => `Move and rename files inside ${p}`,
  'mail.send': (p) => `Send mail to ${p}`,
  'message.send': (p) => `Send messages to ${p}`,
  'mail.sendFiles': (p) => `Send mail with files to ${p}`,
  'event.invite': (p) => `Invite ${p} to events`,
  'command.run': (p) => `Run commands in ${p}`,
  'memory.save': () => 'Remember things',
  'mission.start': () => 'Start missions',
  'skill.run': (p) => `Do the task ${p}`,
  'skill.finish': (p) => `Finish the task ${p}`,
};

/** "Send mail to ana@example.com": the short name of a standing yes, for lists and receipts. */
export function doesSaid(d: Pick<GrantDraft, 'kind' | 'scope'>, home: string): string {
  // A newer quail may have written the row, and one it can't name mustn't keep the owner from the rest of the list.
  if (!Object.hasOwn(DOES, d.kind)) return `Do something this quail doesn't know (${inOneLine(d.kind)})`;
  if (d.kind === 'note.add' && d.scope === 'notes') return 'Write notes'; // quail's own list of them has no folder
  return DOES[d.kind as Kind](placeSaid(d.scope, home));
}

const list = (words: readonly string[]) =>
  words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;

/** A day by this Mac's clock, "27 March 2027". */
export function daySaid(ms: number): string {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** What the sentence of a standing yes says beside what is in it. */
export interface SaidWith {
  readonly home: string;
  /** Whether a mail from this domain proves the person and not only the domain (PINS_FROM, src/mail/address.ts). */
  pins(domain: string): boolean;
  /** The day of the live standing yes that this one takes the place of. */
  readonly replaces?: number;
}

/** "ana@example.com's". An address can be one in Messages too, and a yes to her mail is none to what comes from there. */
function wordsOf(w: Writer): string {
  const name = inOneLine(named(w));
  return w.startsWith('message:') && name.includes('@') ? `${name}'s messages` : `${name}'s`;
}

function ledBySaid(from: GrantDraft['from']): string {
  if (from === 'anyone') return 'whatever led to it';
  return `when only ${list(['your words', ...from.map(wordsOf)])} led to it`;
}

/** What nobody proves about the people it names: which person at their domain wrote a mail. */
function unprovenSaid(from: GrantDraft['from'], pins: SaidWith['pins']): string | undefined {
  if (from === 'anyone') return undefined;
  const domains = from.filter((w) => w.startsWith('mail:')).map((w) => w.slice(w.lastIndexOf('@') + 1));
  const loose = [...new Set(domains)].filter((domain) => !pins(domain));
  if (!loose.length) return undefined;
  return `Quail can check that a mail comes from ${inOneLine(list(loose))}, not which person there wrote it.`;
}

/** What of the owner's it may pass on. Free times are no private kind, so whatever goes out may name them. */
function tellsSaid({ kind, mayTell }: GrantDraft): string | undefined {
  const calendar = mayTell.includes('calendar');
  if (kind === 'mail.send' || kind === 'message.send')
    return `It may say when you are free${calendar ? ', and what your calendar says' : ''}.`;
  return calendar ? 'It may also use what your calendar says.' : undefined;
}

function wayBackSaid(kind: string): string {
  if (specOf(kind)?.tier !== 'hold') return 'You can undo each one.';
  const [trial, trusted] = [waitSaid(NUMBERS.holdMs.trial), waitSaid(NUMBERS.holdMs.trusted)];
  return `Each one waits ${trial} first, or ${trusted} once quail has done it well for a while, so you can stop it.`;
}

/**
 * The whole of a standing yes in words, as the owner agrees to it. Kept in grants.said. Two that differ in whom or what
 * they allow, how often or until which day never read the same.
 */
export function grantSentence(d: GrantDraft, o: SaidWith): string {
  const said = [
    `${doesSaid(d, o.home)} by itself, ${ledBySaid(d.from)}: up to ${d.perDay} a day, until ${daySaid(d.expires)}.`,
    unprovenSaid(d.from, o.pins),
    tellsSaid(d),
    wayBackSaid(d.kind),
    o.replaces !== undefined &&
      `This takes the place of what you allowed on ${daySaid(o.replaces)}, and has all of it.`,
  ];
  return said.filter(Boolean).join(' ');
}

/** The most mails one action puts away without asking. With perDay (20) that is 100 mails a day from one sender. */
export const MOST_PUT_AWAY = 5;

/** What still asks with this standing yes in force: the line under its sentence. */
export function stillAsks(d: GrantDraft, home: string): string {
  if (d.kind === 'mail.file' || d.kind === 'mail.label')
    return `It still asks for more than ${MOST_PUT_AWAY} at once, for mail that looked urgent, and for everyone else's mail.`;
  if (specOf(d.kind)?.tier === 'undo') return `It still asks for any other place, and after ${d.perDay} in a day.`;
  return [
    "It still asks when someone else's words led to it,",
    `when it might tell ${placeSaid(d.scope, home)} something they have not seen,`,
    'when it has files, and when it goes to anyone else as well.',
  ].join(' ');
}

/** What the record of a standing yes for sending says about its stage (counted from `effects`, nothing of it is stored). */
export interface Stage {
  readonly tally: Tally;
  /** The same count for every model. */
  readonly anyModel: Tally;
  /** The newest row that set the count back, when it is this grant's. */
  readonly setBack?: { readonly state: 'stopped' | 'declined' | 'edited' | 'unknown'; readonly at: number };
  readonly model: string;
}

const SET_BACK = {
  stopped: 'you stopped one',
  declined: 'you said no to one',
  edited: 'you changed one before it went',
  unknown: 'quail could not tell whether one was done',
} as const;

/** "Trusted", or "On trial, 2 of 5", and why it is on trial again when it was not always. */
export function stageSaid(s: Stage): { stage: string; why?: string } {
  if (enough(s.tally, RECORD.trusted)) return { stage: 'Trusted' };
  const { times, days } = RECORD.trusted;
  const stage =
    s.tally.times >= times ? `On trial, ${s.tally.days} of ${days} days` : `On trial, ${s.tally.times} of ${times}`;
  if (enough(s.anyModel, RECORD.trusted)) return { stage, why: `On trial again: quail now works with ${s.model}.` };
  if (s.setBack) return { stage, why: `On trial again since ${daySaid(s.setBack.at)}: ${SET_BACK[s.setBack.state]}.` };
  return { stage };
}

/** A thing a standing yes let through, for the summary. `count`: how many mails or files it was, else 1. */
export interface Did {
  readonly id: number;
  readonly kind: string;
  readonly scope: string;
  readonly text: string;
  readonly count: number;
}

/**
 * What quail did by itself since the last summary: each thing it sent with its own line, so the owner sees all of them, and
 * the rest counted by kind and place ("Archive mail from news@shop.example and mark it read: 6").
 */
export function didLines(rows: readonly Did[], home: string): { text: string; effects: number[] }[] {
  const lines = new Map<string, { text: string; count: number; effects: number[] }>();
  for (const r of rows) {
    const isSent = specOf(r.kind)?.tier !== 'undo';
    const key = isSent ? `${r.id}` : `${r.kind} ${r.scope}`;
    const line = lines.get(key) ?? { text: isSent ? r.text : doesSaid(r, home), count: 0, effects: [] };
    line.count += isSent ? 0 : r.count;
    line.effects.push(r.id);
    lines.set(key, line);
  }
  return [...lines.values()].map((l) => ({ text: l.count ? `${l.text}: ${l.count}` : l.text, effects: l.effects }));
}
