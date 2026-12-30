import type { Json } from '../autonomy/digest';
import { type Holds, type Label, OWNER_SAID, savable, UNLABELLED, type Writer } from '../autonomy/label';
import type { NewItem } from '../keeper/types';
import { shortHash } from '../util/hash';
import { headText, plainLine } from '../util/text';
import { isMailAddress, PINS_FROM } from './address';
import type { MailIn, MailOut } from './data';
import type { Fetched } from './imap';

/**
 * What a mail becomes in the inbox (6.3 of docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md): who sent it,
 * whose words are in it, and whom it is known to. All of it was written by a stranger until the owner's own server says
 * otherwise, so whatever can't be read here makes a mail one that proves nobody.
 */

type Header = [name: string, value: string];

/** The header lines of a mail, unfolded, in order: the server that took it in last put its own on top. */
export function headerLines(raw: string): Header[] {
  const lines = raw
    .replace(/\r\n/g, '\n')
    .replace(/\n[ \t]+/g, ' ')
    .split('\n');
  return lines.flatMap((line) => {
    const at = line.indexOf(':');
    return at > 0 ? [[line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim()] as Header] : [];
  });
}

const valuesOf = (headers: readonly Header[], name: string): string[] =>
  headers.filter(([n]) => n === name).map(([, value]) => value);

/** One word of a header that isn't plain ASCII (RFC 2047): the character set, base64 or quoted, and the text. */
const ENCODED = String.raw`=\?[^?\s]{1,60}\?[bq]\?[^?\s]*\?=`;
const ENCODED_RUN = new RegExp(`${ENCODED}(?:\\s+${ENCODED})*`, 'gi');

function bytesOf(way: string, text: string): Buffer {
  if (way.toLowerCase() === 'b') return Buffer.from(text, 'base64');
  const bytes = text.replaceAll('_', ' ').replace(/=([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(+`0x${hex}`));
  return Buffer.from(bytes, 'latin1');
}

/** Some encoded words that follow each other. A program may cut one character in two, so equal ones are read as one. */
function decodedRun(run: string): string {
  const parts: { charset: string; bytes: Buffer[] }[] = [];
  for (const word of run.split(/\s+/)) {
    const [, charsetAndLanguage, way, text] = word.split('?');
    const [charset] = charsetAndLanguage.toLowerCase().split('*');
    const last = parts.at(-1);
    if (last?.charset === charset) last.bytes.push(bytesOf(way, text));
    else parts.push({ charset, bytes: [bytesOf(way, text)] });
  }
  try {
    return parts.map(({ charset, bytes }) => new TextDecoder(charset).decode(Buffer.concat(bytes))).join('');
  } catch {
    return run; // A character set nobody knows: better the word as it came than none.
  }
}

/** Text of a header as its sender meant it, on one line: `=?utf-8?Q?Gr=C3=BC=C3=9Fe?=` is "Grüße". */
export const headerText = (value: string): string => plainLine(value.replace(ENCODED_RUN, decodedRun));

export interface Person {
  address: string;
  name?: string;
}

/** What stands between two commas of an address list. */
interface Entry {
  /** What is in no quotes, angle brackets or comment. */
  bare: string;
  quoted: string;
  comment: string;
  /** What stands in angle brackets: an address, and in a mail that means no harm only one. */
  inAngles: string[];
  /** Something stands behind the angle brackets, or the entry is part of a group. */
  isOdd: boolean;
}

/** An address list as its entries, and whether everything that was opened in it was closed. */
function entriesIn(list: string): { entries: Entry[]; isWhole: boolean } {
  const blank = (): Entry => ({ bare: '', quoted: '', comment: '', inAngles: [], isOdd: false });
  const entries: Entry[] = [];
  let entry = blank();
  let [isQuoted, depth] = [false, 0];
  let angle: string | undefined;
  const add = (c: string) => {
    if (depth) entry.comment += c;
    else if (angle !== undefined) angle += c;
    else if (isQuoted) entry.quoted += c;
    else entry.bare += c;
    if (!depth && angle === undefined && entry.inAngles.length && c.trim()) entry.isOdd = true;
  };
  const next = () => {
    if (entry.bare.trim() || entry.quoted || entry.inAngles.length) entries.push(entry);
    entry = blank();
  };
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c === '\\' && (isQuoted || depth)) add(list[++i] ?? '');
    else if (c === '"' && !depth && angle === undefined) isQuoted = !isQuoted;
    else if (isQuoted) add(c);
    else if (c === '(') depth++;
    else if (c === ')' && depth) depth--;
    else if (depth) add(c);
    else if (c === '<' && angle === undefined) angle = '';
    else if (c === '>' && angle !== undefined) {
      entry.inAngles.push(angle.trim());
      angle = undefined;
    } else if (angle !== undefined) add(c);
    else if (c === ',' || c === ';') next();
    else if (c === ':')
      entry = { ...blank(), isOdd: true }; // "Team: ana@…, bo@…;"
    else add(c);
  }
  next();
  return { entries, isWhole: !isQuoted && !depth && angle === undefined };
}

const MOST_OF_A_NAME = 100;

function nameOf({ quoted, bare, comment, inAngles }: Entry): string | undefined {
  const name = quoted || (inAngles.length ? bare : comment);
  return headText(headerText(name), MOST_OF_A_NAME).trim() || undefined;
}

function personOf(entry: Entry): Person[] {
  const address = (entry.inAngles[0] ?? entry.bare.trim()).toLowerCase();
  const name = nameOf(entry);
  return isMailAddress(address) ? [{ address, ...(name && { name }) }] : [];
}

/** Far more than people write to. A list with more is cut, so fewer count as having seen the mail. */
const MOST_PEOPLE = 200;

/** The people an address list names, each once. What is no address that quail could write to is left out. */
export function peopleIn(lists: readonly string[]): Person[] {
  const people = lists.flatMap((list) => entriesIn(list).entries).flatMap(personOf);
  return [...new Map(people.map((person) => [person.address, person])).values()].slice(0, MOST_PEOPLE);
}

const MOST_OF_FROM = 2000;

/**
 * The one address in From, when nobody could read another in it. Two programs that read `ana@… <eve@…>` or two such
 * headers each in their way would take the mail for that of two people, and the owner's server vouches for only one.
 */
function soleSender(headers: readonly Header[]): string | undefined {
  const [from, ...more] = valuesOf(headers, 'from');
  if (from === undefined || more.length || from.length > MOST_OF_FROM) return undefined;
  const { entries, isWhole } = entriesIn(from);
  const [entry, ...others] = entries;
  if (!entry || others.length || !isWhole || entry.isOdd || entry.inAngles.length > 1) return undefined;
  const [person] = personOf(entry);
  const written = entry.inAngles.length ? entry.bare.split(/\s+/).filter((word) => word.includes('@')) : [];
  return written.every((word) => word.toLowerCase() === person?.address) ? person?.address : undefined;
}

/**
 * A header value without its comments and quoted words, which a sender can fill: `(dmarc=pass)`. Undefined when one of
 * them doesn't end. Programs don't agree on whether quotes inside a comment hide its closing bracket.
 */
function withoutAsides(value: string, quotesCount: boolean): string | undefined {
  let [kept, depth, isQuoted] = ['', 0, false];
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '\\' && (depth || isQuoted)) i++;
    else if (c === '"' && (!depth || quotesCount)) {
      isQuoted = !isQuoted;
      if (!depth) kept += c;
    } else if (isQuoted) continue;
    else if (c === '(') depth++;
    else if (c === ')') {
      if (!depth) return undefined;
      depth--;
      kept += ' ';
    } else if (!depth) kept += c;
  }
  return depth || isQuoted ? undefined : kept;
}

/** The domain that a server says passed DMARC, from its Authentication-Results. Undefined unless it says so of one. */
function passedDomain(results: string): string | undefined {
  const plain = withoutAsides(results, true);
  if (plain === undefined || plain !== withoutAsides(results, false)) return undefined;
  const [verdict, ...others] = plain.split(';').filter((part) => /^\s*dmarc\s*=/i.test(part));
  if (!verdict || others.length || !/^\s*dmarc\s*=\s*pass(?:\s|$)/i.test(verdict)) return undefined;
  const [domain, ...more] = [...verdict.matchAll(/\bheader\.from\s*=\s*([^\s;]+)/gi)].map(([, name]) => name);
  return more.length || !domain?.includes('.') ? undefined : domain.toLowerCase();
}

/** The Authentication-Results under the name `trust`, or under any when that is empty. The first was written last. */
function wordsOf(headers: readonly Header[], trust: string): string[] {
  const name = trust.trim().toLowerCase();
  return valuesOf(headers, 'authentication-results').filter((value) => {
    const server = /^\s*([^\s;(]+)/.exec(value)?.[1].toLowerCase() ?? '';
    return !name || server === name || server.endsWith(`.${name}`);
  });
}

/**
 * Whether the owner's own server proved that the mail comes from `from`: the topmost Authentication-Results it wrote
 * (`trust`, its name) says dmarc=pass for the domain in From. Anyone can write such a header into a mail, so one under
 * another name counts for nothing, and only the first under this one is read. A mail with two senders proves neither.
 */
export function isProven(headers: readonly Header[], from: string, trust: string): boolean {
  if (!trust.trim() || soleSender(headers) !== from.toLowerCase()) return false;
  const [own] = wordsOf(headers, trust);
  const passed = own === undefined ? undefined : passedDomain(own);
  const domain = domainOf(from);
  return passed !== undefined && (domain === passed || domain.endsWith(`.${passed}`));
}

/**
 * Whether the owner wrote a mail that lies in Sent. A rule, a slip or a shared mailbox can put anybody's there, so it has
 * to be from their address, and without the word of their server on its sender: that is for what came in from outside.
 */
export const isOwners = ({ headers }: Fetched, { address, trust }: { address: string; trust: string }): boolean =>
  soleSender(headers) === address.toLowerCase() && !wordsOf(headers, trust).length;

const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1).toLowerCase();

/** What programs write above a quote: "On … Eve wrote:". The name in it is one that Eve chose. */
const WROTE = [
  /^\s*On .+ wrote:\s*$/i,
  /^\s*Am .+ schrieb .+:\s*$/i,
  /^\s*Le .+ a écrit\s*:\s*$/i,
  /^\s*El .+ escribió:\s*$/i,
  /^\s*Den .+ skrev .+:\s*$/i,
];
/** A line they draw there instead. Nobody's words are in it. */
const RULE =
  /^\s*(?:-{2,}\s*(?:Original Message|Ursprüngliche Nachricht|Message d'origine|Mensaje original)\s*-{2,}|_{20,})\s*$/i;
/** Outlook puts the headers of the earlier mail there, and nothing above them that a text would keep. */
const FROM_LINE = /^[\s*]{0,3}(?:From|Von|De|Från)\s?:/i;
const SENT_LINE = /^[\s*]{0,3}(?:Sent|Date|Gesendet|Datum|Envoyé|Enviado|Fecha|Skickat)\s?:/i;
/** "---------- Forwarded message ---------", in whatever language: words between two rows of dashes. */
const FORWARDED = /^\s*(?:-{4,}\s*[^\s-].{0,80}?-{4,}\s*$|Begin forwarded message:)/i;
/** How long such a mark may be, and on how many lines: the patterns take their time with a long one. */
const LONGEST_MARK = 500;
const MOST_LINES = 6;

const isQuoted = (line: string): boolean => /^\s{0,3}>/.test(line);
const isEmpty = (line: string): boolean => !line.trim();
const isRule = (line: string): boolean => line.length <= LONGEST_MARK && RULE.test(line);

/** How many lines at `i` say that a quote follows. 0: none does. A long "On … wrote:" is wrapped onto a few. */
function quoteStartsAt(lines: readonly string[], i: number): number {
  if (isRule(lines[i])) return 1;
  if (FROM_LINE.test(lines[i]) && lines.slice(i + 1, i + 4).some((line) => SENT_LINE.test(line))) return 1;
  let said = '';
  for (const [n, line] of lines.slice(i, i + MOST_LINES).entries()) {
    said += ` ${line}`;
    if (isEmpty(line) || said.length > LONGEST_MARK) return 0;
    if (WROTE.some((wrote) => wrote.test(said))) return n + 1;
  }
  return 0;
}

/** The lines without the quote they end with. */
function withoutLastQuote(lines: readonly string[]): string[] {
  const end = lines.findLastIndex((line) => !isQuoted(line) && !isEmpty(line));
  return lines.slice(0, end + 1);
}

/*
 * What can't be cut is found by what programs do in every language: they say who wrote and when, and end that in a
 * colon, or they give the headers of the earlier mail. Its name and its subject are a stranger's words.
 */
const ENDS_IN_COLON = /[:：][^\p{L}\p{N}]{0,10}$/u;
/** "Sendt: …", "送信日時: …": the beginning of a header. */
const HAS_NAME = /^[\s*]{0,3}\p{L}[\p{L}\p{M} .'’-]{0,30}\*?\s?[:：]/u;
/** An address as it stands behind a name, or a day and a time. The `E: ana@…` below somebody's own name is neither. */
const tellsOfMail = (line: string): boolean =>
  /<[^\s<>:]+@|\[mailto:/.test(line) || (/\p{Nd}{4}/u.test(line) && /\p{Nd}[:.]\p{Nd}{2}/u.test(line));

const isHeader = (line: string | undefined): boolean => line !== undefined && HAS_NAME.test(line);

/** "Fra:", with nothing behind it. */
const isBare = (line: string): boolean => isHeader(line) && !/[\p{L}\p{N}]/u.test(line.replace(HAS_NAME, ''));

/** The lines, with a header and its value on one: in a table each has a cell, and so a line of its own. */
function withValues(lines: readonly string[]): string[] {
  const isValue = (i: number) => i > 0 && i < lines.length && isBare(lines[i - 1]) && !isHeader(lines[i]);
  return lines.flatMap((line, i) => {
    if (isValue(i)) return [];
    return isValue(i + 1) ? [`${line} ${lines[i + 1]}`] : [line];
  });
}

/** Whether a line, or two headers in a row, say whose words follow them. */
function namesAnother(lines: readonly string[]): boolean {
  const said = withValues(lines.filter((line) => !isEmpty(line)));
  return said.some((line, i) => {
    if (FROM_LINE.test(line)) return true;
    const isNear = isHeader(line) && (isHeader(said[i - 1]) || isHeader(said[i + 1]));
    return (isNear || ENDS_IN_COLON.test(line)) && tellsOfMail(line);
  });
}

/** Whether the last paragraph of `own`, which stood right above a quote, can be what a program wrote there. */
function endsInMark(own: readonly string[]): boolean {
  const last = own.slice(own.findLastIndex(isEmpty) + 1);
  return ENDS_IN_COLON.test(last.at(-1) ?? '') || last.some(tellsOfMail);
}

/** A line of an earlier mail that is long enough for nobody to write it by chance. */
const LONG_LINE = 40;

/** Whether one of these lines stands in an earlier mail too, so that a quote was left in which nothing marks. */
function repeats(lines: readonly string[], before: readonly string[]): boolean {
  const known = new Set(before.flatMap((text) => text.split('\n')).map((line) => line.trim()));
  const said = lines.map((line) => line.replace(/^[>\s]+/, '').trim());
  return said.some((line) => line.length >= LONG_LINE && known.has(line));
}

/**
 * The sender's own words, and whether they are sure to be only theirs. In an answer what it quotes is cut off. A mail
 * that passes another one on keeps it, since that is what it is about, and is not sure. `before` are the earlier texts
 * of its thread.
 */
export function ownWords(text: string, before: readonly string[], isReply: boolean): { text: string; sure: boolean } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const said = (own: readonly string[], sure: boolean) => ({ text: own.join('\n').trim(), sure });
  const start = lines.findIndex((_, i) => quoteStartsAt(lines, i) > 0);
  const isForward = (line: string) => line.length <= LONGEST_MARK && FORWARDED.test(line);
  const forward = lines.findIndex((line, i) => isForward(line) && i !== start);
  const passesOn = forward >= 0 && (start < 0 || forward < start);
  if (passesOn || (!isReply && start >= 0)) return said(lines, false);

  const above = start < 0 ? lines : lines.slice(0, start);
  const quote = start < 0 ? [] : lines.slice(start + quoteStartsAt(lines, start));
  // Who answers below a quote, or in the middle of it, leaves the marks on the lines that aren't theirs.
  const below = quote.some(isQuoted) ? quote.filter((line) => !isQuoted(line)) : [];
  if (!below.every(isEmpty)) return said([...above, ...below], false);

  const own = isReply ? withoutLastQuote(above) : above;
  const isCut = above.slice(own.length).some(isQuoted);
  // A name can be so long that only the end of the sentence with it was found, on a line which begins as one does.
  const isTorn = start > 0 && !isRule(lines[start]) && !isEmpty(lines[start - 1]);
  const isOthers = own.some(isQuoted) || namesAnother(own) || (isCut && endsInMark(own)) || isTorn;
  return said(own, !isOthers && !repeats(own, before));
}

/**
 * The mail that came back, by its Message-ID without the angle brackets, or undefined when this isn't a report that one
 * did. `report` is the message/delivery-status part, `returned` the headers of the mail it is about. A delay is no failure.
 */
export function bouncedOf(type: string, report: string, returned: string): string | undefined {
  if (!/^multipart\/report\b/i.test(type.trim()) || !/\breport-type\s*=\s*"?delivery-status\b/i.test(type))
    return undefined;
  if (!headerLines(report).some(([name, value]) => name === 'action' && /^failed\b/i.test(value))) return undefined;
  return idsIn(valuesOf(headerLines(returned), 'message-id'))[0];
}

/**
 * Whom a delivery report says it couldn't reach (RFC 3464): the Final-Recipient, else the Original-Recipient, of each
 * block that says `Action: failed`, in lower case. Empty when it names nobody.
 */
export function bouncedTo(report: string): string[] {
  const failed: string[] = [];
  let recipient: { final?: string; original?: string } = {};
  for (const [name, value] of headerLines(report)) {
    // `rfc822; ana@example.com`, which some servers write in angle brackets.
    const address = value
      .slice(value.indexOf(';') + 1)
      .trim()
      .replace(/^<(.*)>$/, '$1')
      .toLowerCase();
    if (name === 'final-recipient') recipient = { ...recipient, final: address };
    else if (name === 'original-recipient') recipient = { ...recipient, original: address };
    else if (name === 'action') {
      const who = recipient.final ?? recipient.original;
      if (/^failed\b/i.test(value) && who?.includes('@')) failed.push(who);
      recipient = {};
    }
  }
  return [...new Set(failed)];
}

/** Whether a program sent it (RFC 3834), or it is one of many. */
export function sentBy(headers: readonly Header[]): Pick<MailIn, 'auto' | 'bulk' | 'list'> {
  const of = (name: string) => valuesOf(headers, name)[0]?.trim().toLowerCase();
  const auto = of('auto-submitted');
  return {
    ...(auto !== undefined && !/^no\b/.test(auto) ? { auto: true as const } : {}),
    ...(of('list-unsubscribe') !== undefined || /^(?:bulk|junk)\b/.test(of('precedence') ?? '')
      ? { bulk: true as const }
      : {}),
    ...(of('list-id') !== undefined ? { list: true as const } : {}),
  };
}

/** The Message-IDs in some headers, without their angle brackets, each once. Those that no mail could name are left out. */
function idsIn(values: readonly string[]): string[] {
  const ids = values.flatMap((value) => {
    const bare = /^[^\s<>\p{Cc}]{3,250}$/u.test(value) ? [value] : [];
    return [...value.matchAll(/<([^\s<>\p{Cc}]{3,250})>/gu)].map(([, id]) => id).concat(bare);
  });
  return [...new Set(ids)];
}

/** A long conversation names every mail before it. The first says which it is, and the last ones what it answers. */
const MOST_IDS = 50;
const fewer = (ids: readonly string[]): string[] =>
  ids.length <= MOST_IDS ? [...ids] : [ids[0], ...ids.slice(1 - MOST_IDS)];

const MOST_OF_A_SUBJECT = 500;
/** What programs write before the subject of a mail that is passed on, "Fwd: Invoice", and of one that is answered. */
const [FORWARD, ANSWER] = ['fwd?|wg|tr|rv|vb|vs', 're|aw|sv|antw|res'];
/** Such marks at the beginning of a subject: "AW: Re[2]: ". */
const marksOf = (which: string) => new RegExp(`^(?:(?:${which})(?:\\[\\d{1,3}\\])?\\s*:\\s*)+`, 'i');
const [PASSED_ON, ANSWERED, MARKED] = [FORWARD, ANSWER, `${FORWARD}|${ANSWER}`].map(marksOf);

/** What a mail that came and one that was sent have alike. */
interface Read {
  subject: string;
  messageId: string;
  /** Its id, or where it has none what it is known by instead. */
  name: string;
  thread: string;
  /** What it answers, for `data`. */
  answers: Pick<MailIn, 'inReplyTo' | 'references'>;
  isReply: boolean;
  to: Person[];
  cc: Person[];
}

function readHeaders({ headers }: Fetched): Read {
  const all = (name: string) => valuesOf(headers, name);
  const subject = headText(headerText(all('subject')[0] ?? ''), MOST_OF_A_SUBJECT);
  const [messageId = ''] = idsIn(all('message-id'));
  const [inReplyTo] = idsIn(all('in-reply-to'));
  const references = fewer(idsIn(all('references')));
  const name = messageId || shortHash(['date', 'from', 'subject'].flatMap(all).join('\n'), 32);
  return {
    ...{ subject, messageId, name, thread: references[0] ?? inReplyTo ?? name },
    answers: { ...(inReplyTo && { inReplyTo }), references },
    isReply: !PASSED_ON.test(subject) && (!!inReplyTo || references.length > 0 || ANSWERED.test(subject)),
    ...{ to: peopleIn(all('to')), cc: peopleIn(all('cc')) },
  };
}

/** Whom a mail in Sent went to. */
export const sentPeople = ({ headers }: Fetched): Person[] =>
  peopleIn([...valuesOf(headers, 'to'), ...valuesOf(headers, 'cc')]);

const addressesOf = (people: readonly Person[]): string[] => people.map(({ address }) => address);

/** What quail has of a mail that came or went before, in the same thread. */
export interface Earlier {
  title: string;
  body: string;
  writers: readonly Writer[];
}

/** What quail knows beside the mail itself. */
interface Around {
  now: number;
  /** It was there before quail first looked, so it is no news. */
  isOld: boolean;
  /** The name the owner's server vouches for senders under. */
  trust: string;
  /** The earlier mails quail has of a thread, the oldest first. */
  before(thread: string): readonly Earlier[];
}

/**
 * Who else wrote what the row of a mail says. The subject of an answer is still that of who began the conversation, and
 * so is that of a mail which is passed on: it is known whose only when quail has a mail with the same one.
 */
function othersIn({ subject, isReply }: Read, before: readonly Earlier[], isSure: boolean): readonly Writer[] {
  const bare = (title: string) => title.replace(MARKED, '').trim();
  const isTheirOwn = !bare(subject) || !(isReply || MARKED.test(subject));
  const first = before.find(({ title }) => bare(title) === bare(subject));
  const ofSubject = isTheirOwn ? [] : (first?.writers ?? UNLABELLED.writers);
  return isSure ? ofSubject : [...ofSubject, ...UNLABELLED.writers];
}

const textsOf = (mails: readonly Earlier[]): string[] => mails.map(({ body }) => body);

const MOST_FILES = 50;
const MOST_OF_A_FILE_NAME = 200;

const filesOf = ({ files }: Fetched): MailIn['files'] =>
  files.slice(0, MOST_FILES).map(({ name, type, bytes }) => ({
    name: headText(plainLine(name), MOST_OF_A_FILE_NAME),
    type: headText(plainLine(type), MOST_OF_A_NAME),
    bytes: Math.max(0, Math.round(bytes)) || 0,
  }));

/**
 * Who wrote a mail that came, for its label (3.2 of the core spec). A proven domain proves the person only where the
 * domain lets nobody send as somebody else, or where the mail answers one that the owner sent to this address.
 */
const writerOf = (from: string, isTheirs: boolean): Writer => (isTheirs ? `mail:${from}` : `domain:${domainOf(from)}`);

/**
 * The row of a mail in the Inbox. `sentTo` says whom the owner sent the mail with a Message-ID, where quail knows of it.
 */
export function receivedRow(
  mail: Fetched,
  o: Around & { validity: number; sentTo(id: string): readonly string[] },
): NewItem {
  const read = readHeaders(mail);
  const { subject, messageId, name, thread, answers, isReply, to, cc } = read;
  const [sender] = peopleIn(valuesOf(mail.headers, 'from'));
  const from = sender?.address ?? '';
  const proven = from !== '' && isProven(mail.headers, from, o.trust);
  const ids = [...(answers.inReplyTo ? [answers.inReplyTo] : []), ...answers.references];
  const isTheirs = PINS_FROM.includes(domainOf(from)) || ids.some((id) => o.sentTo(id).includes(from));
  const before = o.before(thread);
  const { text, sure } = ownWords(mail.text, textsOf(before), isReply);
  // A mail that is attached has its subject for a name.
  const isSure = sure && !mail.files.some(({ type }) => type === 'message/rfc822');
  const bounced =
    mail.report && bouncedOf(valuesOf(mail.headers, 'content-type')[0] ?? '', mail.report.text, mail.report.returned);
  const unreached = bounced && mail.report ? bouncedTo(mail.report.text) : [];
  const data: MailIn = {
    ...{ uid: mail.uid, validity: o.validity, from },
    ...(sender?.name && { name: sender.name }),
    ...{ to: addressesOf(to), cc: addressesOf(cc), messageId, ...answers, files: filesOf(mail), proven },
    ...(mail.cut && { cut: true }),
    ...(mail.read && { read: true }),
    ...sentBy(mail.headers),
    ...(bounced && { bounced }),
    ...(unreached.length > 0 && { bouncedTo: unreached }),
  };
  const readers = new Set([...(from ? [from] : []), ...data.to, ...data.cc]);
  const label: Label = {
    writers: proven ? [...new Set([writerOf(from, isTheirs), ...othersIn(read, before, isSure)])] : ['unknown'],
    holds: { mail: [...readers] },
  };
  return {
    ...{ source: 'mail', external: `in:${name}`, kind: o.isOld ? 'mail.old' : 'mail.new' },
    // The server's clock is not this Mac's: a mail can't have come after quail saw it.
    ...{ at: Math.min(mail.at, o.now), thread, title: subject, body: text, data: data as Json, label: savable(label) },
    ...(proven && { who: `mail:${from}` as const }),
  };
}

/** Who has seen the private things in a mail: whoever got it, and those who had seen them before. */
function seenBy(readers: readonly string[], made: Label | undefined): Holds {
  const before = Object.entries(made?.holds ?? {});
  return { ...Object.fromEntries(before.map(([kind, r]) => [kind, [...new Set([...r, ...readers])]])), mail: readers };
}

/**
 * The row of a mail in Sent. `address` is the owner's: one that isn't from them has no `who`. `madeOf` is the label of
 * one that quail sent for the owner, by its Message-ID: what others had written went into it, and that it lies in Sent
 * makes it no words of the owner's.
 */
export function sentRow(
  mail: Fetched,
  o: Around & { address: string; madeOf(messageId: string): Label | undefined },
): NewItem {
  const read = readHeaders(mail);
  const { subject, messageId, name, thread, answers, isReply, to, cc } = read;
  const before = o.before(thread);
  const { text, sure } = ownWords(mail.text, textsOf(before), isReply);
  const isTheirs = isOwners(mail, o);
  const [sender] = isTheirs ? peopleIn(valuesOf(mail.headers, 'from')) : [];
  const data: MailOut = {
    ...{ to: addressesOf(to), cc: addressesOf(cc) },
    ...(sender?.name && { name: sender.name }),
    ...{ messageId, ...answers },
    ...(o.isOld && { old: true }),
  };
  const made = o.madeOf(messageId);
  const writers = isTheirs ? [...(made ?? OWNER_SAID).writers, ...othersIn(read, before, sure)] : UNLABELLED.writers;
  const label: Label = { writers: [...new Set(writers)], holds: seenBy([...new Set([...data.to, ...data.cc])], made) };
  return {
    ...{ source: 'mail', external: `out:${name}`, kind: 'mail.sent', ...(isTheirs && { who: 'owner' as const }) },
    ...{ at: Math.min(mail.at, o.now), thread, title: subject, body: text, data: data as Json, label: savable(label) },
  };
}
