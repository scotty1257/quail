import type { EffectView } from '../interaction/assistant';
import { becauseOf, jobRow } from '../keeper/earlier';
import { isMailAddress } from '../mail/address';
import { grantRecord, parseEffect, parseRun, readGrants, UNREADABLE } from '../store/assistant';
import { EMPTIED } from '../store/assistant-schema';
import { getDb } from '../store/db';
import { correspondent } from '../store/nudges';
import { EDITABLE, type EditField } from '../tools/assistant/effecttools';
import { countOf } from '../util/count';
import { fromRow, isAllowable, isAllowedAt, isReplaced, type Look } from './allowable';
import type { EffectRow, EffectState } from './effect';
import type { Kind } from './kinds';
import { type DataKind, join } from './label';
import { MONTHS } from './said';

/** A card, a held act or a receipt, as every surface draws it. Nothing here changes a row. */

type Can = EffectView['can'][number];
type Fields = NonNullable<EffectView['fields']>;

/** What the owner may change on this card: only what the saved call has. */
export function fieldsOf({ kind, args }: Pick<EffectRow, 'kind' | 'args'>): Fields {
  const editable: readonly EditField[] = Object.hasOwn(EDITABLE, kind) ? (EDITABLE[kind as Kind] ?? []) : [];
  return editable.flatMap(({ name, label, type }) => {
    const value = Object.hasOwn(args, name) ? args[name] : null;
    if (value === null) return [];
    return [{ name, label, type, value: typeof value === 'string' ? value : JSON.stringify(value) }];
  });
}

/** What a look needs beside Look to say what can be done with a row. */
export interface LookAtRows extends Look {
  /** Whether what is done of this kind can be put back. */
  canUndo(kind: string): boolean;
}

/** The standing yes a card or a receipt could give, as its view has it. */
type Offered = Pick<EffectView, 'offer' | 'stillAsks' | 'noOffer'>;

/**
 * What a row offers. A card that can't give a standing yes says why; a receipt has no button for one then, so it needs no
 * reason. A receipt of a mission, or from a place where a standing yes is in force, has none either.
 */
function offeredBy(row: EffectRow, look: LookAtRows): Offered {
  const isCard = row.state === 'waiting';
  const isReceipt = row.state === 'done' && row.mission === null;
  if (!isCard && (!isReceipt || isAllowedAt(row, readGrants(look.now)))) return {};
  const offer = fromRow(row, look);
  if (isAllowable(offer)) return { offer: offer.said, stillAsks: offer.stillAsks };
  return isCard && offer.none ? { noOffer: offer.none } : {};
}

/** Whether the owner had quail throw away what it was: nothing is left to ask for again. */
export const isEmptied = ({ shown }: EffectRow): boolean => JSON.stringify(shown) === EMPTIED;

/**
 * What the owner can do with a row. One that failed, ran out or was stopped has reached nobody, so all of these can be
 * asked for again; a mail that some people got is `done` and says who didn't get it.
 */
export function canOf(row: EffectRow, { offer }: Offered, look: LookAtRows): Can[] {
  const fromNowOn: Can[] = offer === undefined ? [] : ['fromNowOn'];
  switch (row.state) {
    case 'waiting':
      return ['answer', ...(fieldsOf(row).length ? (['change'] as const) : []), ...fromNowOn];
    case 'held':
      return ['takeBack', 'sendNow'];
    case 'done':
      return [
        ...(look.canUndo(row.kind) ? (['takeBack'] as const) : []),
        ...(row.decidedBy === 'grant' && row.wrong === null ? (['wrong'] as const) : []),
        ...fromNowOn,
      ];
    case 'unknown':
      return ['settle'];
    case 'failed':
    case 'expired':
    case 'stopped':
      return isReplaced(row.id) || isEmptied(row) ? [] : ['again'];
    default:
      return [];
  }
}

/** "3 December", and with the year when that isn't this one. */
export function dayIn(at: number, now: number): string {
  const day = new Date(at);
  const said = `${day.getDate()} ${MONTHS[day.getMonth()]}`;
  return day.getFullYear() === new Date(now).getFullYear() ? said : `${said} ${day.getFullYear()}`;
}

const WHERE: Record<string, string> = {
  desktop: 'You, on the Mac',
  terminal: 'You, in a terminal',
  phone: 'You, on your iPhone',
  web: 'You, in a browser',
  passkey: 'You, in a browser',
};

/** Who said yes, or no. */
function decidedSaid({ decidedBy, decidedOn, grant }: EffectRow, now: number): string | undefined {
  if (decidedBy === 'owner') return WHERE[decidedOn ?? ''] ?? 'You';
  if (decidedBy === 'rule') return 'Your rule';
  if (decidedBy === null || grant === null) return undefined;
  const made = grantRecord(grant)?.made;
  return made === undefined ? 'Allowed by you' : `Allowed since ${dayIn(made, now)}`;
}

/** What a run was not shown, by kind: one, several, and what the switch under Sharing is about. */
const KEPT: Record<DataKind, readonly [one: string, many: string, kind: string]> = {
  calendar: ['event', 'events', 'your calendar'],
  mail: ['mail', 'mails', 'mail'],
  messages: ['message', 'messages', 'messages'],
  screenText: ['text from your screen', 'texts from your screen', 'text from your screen'],
  screenImages: ['picture of your screen', 'pictures of your screen', 'pictures of your screen'],
  audio: ['recording', 'recordings', 'audio'],
  files: ['file', 'files', 'files'],
  memory: ['thing quail remembers', 'things quail remembers', 'what quail remembers'],
  other: ['private thing', 'private things', 'what quail can’t account for'],
};

const and = (words: readonly string[]): string =>
  words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;

/** What the run that proposed it was not shown, so the owner knows what it didn't know. */
function leftOutOf({ run }: EffectRow): string | undefined {
  if (run === null) return undefined;
  const row = parseRun(getDb().prepare('SELECT * FROM runs WHERE id = ?').get(run));
  if (!row?.left_out.length) return undefined;
  const kept = row.left_out.map(({ kind, count }) => countOf(count, KEPT[kind][0], KEPT[kind][1]));
  const kinds = row.left_out.map(({ kind }) => KEPT[kind][2]);
  return `Left out: ${and(kept)}, because ${and(kinds)} may not go to ${row.model}. You can change that under Sharing.`;
}

/**
 * A mail from this address, or one the owner sent there. Not one that merely names it: whoever writes a mail also writes
 * the names in it, its Message-ID and who gets a copy.
 */
const MAIL_WITH = `SELECT 1 FROM (
    SELECT who, kind, CASE WHEN json_valid(data) THEN data ELSE '{}' END AS data FROM inbox WHERE source = 'mail')
WHERE who = 'mail:' || :address
  OR (kind <> 'mail.sent' AND json_extract(data, '$.from') = :address COLLATE NOCASE)
  OR (kind = 'mail.sent' AND EXISTS (SELECT 1 FROM json_tree(data) WHERE path IN ('$.to', '$.cc')
    AND atom = :address COLLATE NOCASE))
LIMIT 1`;

/** Whether quail has seen a mail from this address or to it. */
const hasMailWith = (address: string): boolean =>
  correspondent(address) !== undefined || getDb().prepare(MAIL_WITH).get({ address }) !== undefined;

/**
 * A word of care above the buttons of a card that writes to somebody new. A stranger's mail can ask for an answer to
 * another address, and an address can be one letter off the right one.
 */
function heedOf({ kind, recipients }: EffectRow): string | undefined {
  if (kind === 'message.send') return undefined;
  const strangers = recipients.filter((address) => isMailAddress(address) && !hasMailWith(address));
  if (!strangers.length) return undefined;
  const whom = recipients.length === 1 ? 'this address' : strangers.join(' or ');
  return `Quail has seen no mail between you and ${whom}.`;
}

/**
 * Why it asks, why it was put off, or what went wrong. What the owner said yes to keeps the news they had read by then
 * (YES in the store), and a Stop changes nothing of what stood there: neither says anything about the row as it is now.
 */
function whyOf({ state, decidedBy, why }: EffectRow): string | undefined {
  if (state === 'sending' || state === 'stopped' || (state === 'held' && decidedBy === 'owner')) return undefined;
  return why ?? undefined;
}

function viewOf(row: EffectRow, look: LookAtRows): EffectView {
  const isCard = row.state === 'waiting';
  const offered = offeredBy(row, look);
  const can = canOf(row, offered, look);
  return {
    ...{ id: row.id, digest: row.digest, kind: row.kind, shown: row.shown, state: row.state, can },
    why: whyOf(row),
    because: becauseOf(jobRow(row.job), join(row.control, row.content)),
    leftOut: leftOutOf(row),
    heed: isCard ? heedOf(row) : undefined,
    receipt: row.receipt?.text,
    decided: decidedSaid(row, look.now),
    due: row.state === 'held' ? (row.due ?? undefined) : undefined,
    at: isCard ? row.made : row.changed,
    fields: can.includes('change') ? fieldsOf(row) : undefined,
    ...offered,
    sessionUid: row.session ?? undefined,
  };
}

type Raw = Record<string, unknown>;

/** One that can't be read is in its list all the same, so that the owner knows of it. It is never done. */
const unreadable = ({ id, kind, state, changed }: Raw): EffectView => ({
  ...{ id: Number(id), digest: '', kind: String(kind), shown: { title: UNREADABLE, rows: [] } },
  ...{ state: state as EffectState, because: [], at: Number(changed), can: [] },
});

/** The rows a statement gives, as every surface draws them. */
export const viewsOf = (rows: readonly Raw[], look: LookAtRows): EffectView[] =>
  rows.map((raw) => {
    const row = parseEffect(raw);
    return row ? viewOf(row, look) : unreadable(raw);
  });

/** How many receipts are given at once. */
const RECEIPTS = 50;

/** What quail did, or would have done if the owner or the clock hadn't stopped it. What still goes on has a list each. */
const ENDED = "state IN ('done', 'undone', 'failed', 'stopped', 'expired')";

/** Text in a card or a receipt. The names of its parts and the hash of a file are nobody's words. */
const HAS_TEXT = `(EXISTS (SELECT 1 FROM json_tree(CASE WHEN json_valid(shown) THEN shown ELSE '[]' END)
    WHERE key IS NOT 'sha256' AND atom LIKE :like ESCAPE '\\')
  OR json_extract(CASE WHEN json_valid(receipt) THEN receipt ELSE '{}' END, '$.text') LIKE :like ESCAPE '\\')`;

/** `%` and `_` are what the owner typed, not wildcards. */
const likeOf = (find: string): string => `%${find.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * Receipts, the newest first. `before`: the id of the last one that was read. `ids`: these rows, whatever became of them,
 * for a conversation that shows some.
 */
export function receiptRows(o: { before?: number; find?: string; ids?: readonly number[] }): Raw[] {
  if (o.ids) {
    const sql = `SELECT * FROM effects WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id DESC LIMIT ${RECEIPTS}`;
    return getDb().prepare(sql).all(JSON.stringify(o.ids));
  }
  const find = o.find?.trim();
  const sql = `SELECT * FROM effects WHERE ${ENDED} AND id < :before ${find ? `AND ${HAS_TEXT}` : ''}
    ORDER BY id DESC LIMIT ${RECEIPTS}`;
  const before = o.before ?? Number.MAX_SAFE_INTEGER;
  return getDb()
    .prepare(sql)
    .all({ before, ...(find && { like: likeOf(find) }) });
}
