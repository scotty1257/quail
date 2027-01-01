import { askAgain } from '../autonomy/askagain';
import type { Surface, Told } from '../autonomy/desk';
import type { EffectRow } from '../autonomy/effect';
import { QUAIL_SAID } from '../autonomy/label';
import type { Config } from '../config';
import { isMailAddress } from '../mail/address';
import { addToInbox, parseDraft, parseEffect, wake } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import { addTone, liveTones } from '../store/nudges';
import { ownerKnowsOf } from '../store/planned';
import { countOf } from '../util/count';
import { throwAway } from './forget';
import { LOOK, linesAgain, lookModel, NO_MODEL_READS } from './look';
import { DRAFT_PRESSED, LOOK_AGAIN } from './pressed';
import { isAnybodys } from './wants';

/**
 * Not this person (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 1.2): quail reads no mail from an
 * address any more, and throws away the text it had. Security-sensitive: nothing brings that text back, so it is never
 * taken of more people than the owner named, and the reply promises no more than is done. What others wrote in the same
 * conversation may not vanish with it: a new look goes into their mails.
 */

const no = (text: string): Told => ({ ok: false, text });

const NO_ADDRESS = 'Write an address, such as dr@example.com, or a whole domain: @example.com.';
const OWN_ADDRESS = "That is your own address. Quail can't leave out your own mail.";
const ownDomain = (domain: string) =>
  `${domain} is the domain of your own address. Write the one address you mean, such as dr@${domain}.`;
const anybodys = (domain: string) =>
  `Anybody can have an address at ${domain}. Write the one address you mean, such as dr@${domain}.`;
const inATerminal = (who: string) =>
  `Quail asks you first about a whole domain. Type this in a terminal on your Mac: quail assistant unread ${who}`;

interface From {
  /** As a tone names it: 'mail:dr@example.com', or '@example.com' for all of a domain. */
  person: string;
  who: string;
  domain?: string;
}

/** An address, or '@example.com' for all of a domain; undefined when it is neither. */
function addressIn(typed: string): From | undefined {
  const who = typed.trim().toLowerCase();
  if (who.startsWith('@')) return isMailAddress(`a${who}`) ? { person: who, who, domain: who.slice(1) } : undefined;
  return isMailAddress(who) ? { person: `mail:${who}`, who } : undefined;
}

/** Whom the owner can't mean, or can't have thought through: themselves, and everybody at a provider. */
function notThem({ who, domain }: From, own: string): string | undefined {
  if (who === own) return OWN_ADDRESS;
  if (domain === undefined) return undefined;
  if (isAnybodys(domain)) return anybodys(domain);
  return domain === own.slice(own.lastIndexOf('@') + 1) ? ownDomain(domain) : undefined;
}

/**
 * The mails that say they are from there, proven or not: what the owner wants gone is whatever has the name on it. By
 * `who` too, since one from long ago has nothing left but its subject.
 */
const SENDERS = `CASE WHEN json_valid(i.data) THEN lower(json_extract(i.data, '$.from')) END, substr(i.who, 6)`;
const THEIRS = `SELECT i.id, i.external, i.thread, i.got, i.trimmed FROM inbox i
WHERE i.source = 'mail' AND i.kind IN ('mail.new', 'mail.old') AND EXISTS (
  SELECT 1 FROM json_each(json_array(${SENDERS})) s
  WHERE s.value = :who OR (substr(:who, 1, 1) = '@' AND substr(s.value, -length(:who)) = :who))`;

interface Theirs {
  /** Their mails, by inbox id. */
  ids: number[];
  externals: string[];
  /** The conversations they wrote in, as looks name them, and since when quail has a mail of theirs there. */
  topics: Map<string, number>;
  threads: Set<string>;
  /** How many still have a text. */
  count: number;
}

function mailsOfTheirs(who: string): Theirs {
  const rows = getDb().prepare(THEIRS).all({ who });
  const topics = new Map<string, number>();
  for (const { thread, external, got } of rows) {
    const topic = `${LOOK}${thread ?? external}`;
    topics.set(topic, Math.min(topics.get(topic) ?? Number.POSITIVE_INFINITY, Number(got)));
  }
  return {
    ids: rows.map(({ id }) => Number(id)),
    externals: rows.map(({ external }) => String(external)),
    topics,
    threads: new Set(rows.flatMap(({ thread }) => (thread === null ? [] : [String(thread)]))),
    count: rows.filter(({ trimmed }) => trimmed === null).length,
  };
}

const inList = (column: string) => `json_each(CASE WHEN json_valid(${column}) THEN ${column} ELSE '[]' END)`;
/** The rows of `t` that one of the mails :ids woke. */
const wokenBy = (t: string) =>
  `EXISTS (SELECT 1 FROM ${inList(`${t}.woke`)} w WHERE w.value IN (SELECT value FROM json_each(:ids)))`;
/** Something in a conversation of theirs from when a mail of theirs was in it. */
const among = (topic: string, when: string) =>
  `EXISTS (SELECT 1 FROM json_each(:topics) c WHERE json_extract(c.value, '$[0]') = ${topic}
     AND ${when} >= json_extract(c.value, '$[1]'))`;

/** What a model said after it may have read them: a look is given what came before in the conversation. */
const LINES = `SELECT n.id, n.topic, n.state, n.woke FROM nudges n WHERE ${wokenBy('n')}
  OR ((n.cause IS NOT NULL OR (json_valid(n.said) AND json_extract(n.said, '$.by') = 'model'))
    AND ${among('n.topic', 'n.made')})`;
/** What was woken by them, whatever did that, and the looks that may have read them as what came before. */
const LOOKS = `SELECT j.id, j.runner, j.ref, j.state, j.tries, j.woke FROM jobs j WHERE ${wokenBy('j')}
  OR (j.runner = 'initiative' AND ${among('j.ref', 'j.changed')})`;

interface Woken {
  id: number;
  /** For a job: whose it is. */
  runner?: unknown;
  topic: string;
  state: string;
  tries: number;
  woke: number[];
}

function numbersIn(woke: unknown): number[] {
  try {
    const list: unknown = JSON.parse(String(woke));
    return Array.isArray(list) ? list.filter((id) => typeof id === 'number') : [];
  } catch {
    return [];
  }
}

const wokenIn = (sql: string, { ids, topics }: Theirs): Woken[] =>
  getDb()
    .prepare(sql)
    .all({ ids: JSON.stringify(ids), topics: JSON.stringify([...topics]) })
    .map(({ id, runner, topic, ref, state, tries, woke }) => ({
      ...{ id: Number(id), runner, topic: String(topic ?? ref), state: String(state) },
      ...{ tries: Number(tries ?? 0), woke: numbersIn(woke) },
    }));

// What others wrote

const isOpen = ({ state }: Woken): boolean => ['new', 'ready', 'shown'].includes(state);
/** A look that has begun, also one that waits to be tried again: it read theirs, so another has to take its place. */
const hasBegun = ({ state, tries }: Woken): boolean => state === 'running' || (state === 'waiting' && tries > 0);

const wokeOf = (sql: string, topic: string): number[] =>
  getDb()
    .prepare(sql)
    .all(topic)
    .flatMap(({ woke }) => numbersIn(woke));
/** Lines that gave way to a later one, which the owner never answered. */
const GAVE_WAY = "SELECT woke FROM nudges WHERE topic = ? AND state = 'ended' AND ended_why = 'withdrawn'";
const NOT_BEGUN = "SELECT woke FROM jobs WHERE runner = 'initiative' AND ref = ? AND state = 'waiting' AND tries = 0";
const OPEN_LINES = "SELECT id, woke FROM nudges WHERE topic = ? AND state IN ('new', 'ready', 'shown')";

/**
 * Mails that still have something to say: new, not put away, and none the owner has written after. The plus keeps SQLite
 * off the index on `source`, which would read the whole inbox for each conversation (15 s with 50,000 rows), all of it
 * inside one transaction.
 */
export const STILL_ASKS = `SELECT i.id, i.source FROM inbox i WHERE i.id IN (SELECT value FROM json_each(:ids))
  AND i.trimmed IS NULL
  AND ((+i.source = 'quail' AND i.kind = '${DRAFT_PRESSED}') OR (+i.source = 'mail' AND i.kind = 'mail.new'
    AND NOT EXISTS (SELECT 1 FROM inbox g WHERE g.source = 'mail' AND g.external = i.external AND g.rev = 'gone')
    AND NOT EXISTS (SELECT 1 FROM inbox o WHERE o.source = 'mail' AND o.thread = i.thread AND o.kind = 'mail.sent'
      AND o.id > i.id)))
ORDER BY i.id`;

/** The mails of others, by conversation, whose line or look goes because theirs are in it too. */
function othersIn(theirs: Theirs, lines: readonly Woken[], looks: readonly Woken[]): Map<string, number[]> {
  const going = new Set(lines.map(({ id }) => id));
  const found = new Map<string, number[]>();
  for (const topic of theirs.topics.keys()) {
    const open = lines.filter((line) => line.topic === topic && isOpen(line));
    const begun = looks.filter((look) => look.topic === topic && hasBegun(look));
    const stays = getDb()
      .prepare(OPEN_LINES)
      .all(topic)
      .filter(({ id }) => !going.has(Number(id)))
      .flatMap(({ woke }) => numbersIn(woke));
    const ofLines = open.length ? [...open.flatMap(({ woke }) => woke), ...wokeOf(GAVE_WAY, topic)] : [];
    const needed = [...ofLines.filter((id) => !stays.includes(id)), ...begun.flatMap(({ woke }) => woke)];
    const not = new Set([...theirs.ids, ...wokeOf(NOT_BEGUN, topic)]);
    const ids = JSON.stringify(needed.filter((id) => !not.has(id)));
    const asks = getDb().prepare(STILL_ASKS).all({ ids });
    if (asks.some(({ source }) => source === 'mail'))
      found.set(
        topic,
        asks.map(({ id }) => Number(id)),
      );
  }
  return found;
}

/**
 * Has a new look go into the mails of others. A row of its own wakes it with them, so that it isn't taken for the look
 * that read them first, whose line can't be written twice. Without a model that may read them, code writes their lines.
 */
function lookAgain(others: ReadonlyMap<string, number[]>, config: Config, now: number): void {
  const { on, initiative } = config.assistant;
  const isOn = on && initiative;
  const mayLook = isOn && lookModel(config) !== undefined;
  for (const [topic, mails] of others) {
    if (!mayLook) {
      linesAgain(mails, now, isOn ? NO_MODEL_READS : undefined);
      continue;
    }
    const row = { source: 'quail', external: `unread:${topic}`, rev: String(now), kind: LOOK_AGAIN } as const;
    addToInbox(
      { ...row, at: now, title: 'You had quail read no more mail from somebody here', label: QUAIL_SAID },
      now,
    );
    const marker = getDb()
      .prepare("SELECT id FROM inbox WHERE source = 'quail' AND external = ? AND rev = ?")
      .get(row.external, row.rev);
    for (const inbox of [Number(marker?.id), ...mails]) wake('initiative', topic, { due: now, inbox }, now);
  }
}

// What was to go to them

/** The conversation a held mail answers. */
function threadOf({ args }: EffectRow): unknown {
  const { thread, draft } = args as { thread?: unknown; draft?: unknown };
  if (typeof draft !== 'number') return typeof thread === 'string' ? thread.trim() : undefined;
  const from = parseDraft(getDb().prepare('SELECT * FROM drafts WHERE id = ?').get(draft));
  return (from?.args as { thread?: unknown } | undefined)?.thread;
}

/**
 * Makes cards again of the answers that are held in their conversations: before one goes, quail looks whether somebody
 * has written again, and from now on it can't see that they have. The reply says so, so no notice does. Gives how many.
 */
function askAboutHeld({ threads }: Theirs, whom: string, now: number): number {
  const why = `Quail no longer reads mail from ${whom}, so it can't tell whether they have written again.`;
  const held = getDb()
    .prepare("SELECT * FROM effects WHERE state = 'held' AND kind LIKE 'mail.%' ORDER BY id")
    .all()
    .flatMap((row) => parseEffect(row) ?? [])
    .filter((row) => threads.has(String(threadOf(row))));
  return held.filter(({ id }) => {
    const asks = askAgain(id, why, now);
    ownerKnowsOf(id, now);
    return asks;
  }).length;
}

/** Empties their mails, and the rows that say what the owner did with those, which copy the subject. */
function emptyMails({ ids, externals }: Theirs, title: string, now: number): void {
  getDb()
    .prepare(
      `UPDATE inbox SET title = :title, body = NULL, data = NULL, trimmed = :now
       WHERE id IN (SELECT value FROM json_each(:ids)) OR (source = 'mail' AND rev IN ('read', 'gone')
         AND external IN (SELECT value FROM json_each(:externals)))`,
    )
    .run({ title, now, ids: JSON.stringify(ids), externals: JSON.stringify(externals) });
}

/** Throws away what quail had from them. Gives how many answers ask again, and whether a look still has to end. */
function forget(from: From, whom: string, config: Config, now: number): { asks: number; isLooking: boolean } {
  const theirs = mailsOfTheirs(from.who);
  const lines = wokenIn(LINES, theirs);
  const looks = wokenIn(LOOKS, theirs);
  const others = othersIn(theirs, lines, looks);
  const title = `Mail from ${whom}`;
  const ids = (rows: readonly Woken[]) => rows.map(({ id }) => id);
  const isOwn = ({ runner }: Woken) => runner === 'initiative';
  const read = ids(looks.filter((job) => !isOwn(job)));
  throwAway({ looks: ids(looks.filter(isOwn)), lines: ids(lines), read, title }, now);
  const asks = askAboutHeld(theirs, whom, now);
  emptyMails(theirs, title, now);
  endTries(looks.filter(({ state }) => state === 'waiting'));
  lookAgain(others, config, now);
  return { asks, isLooking: looks.some(({ state }) => state === 'running') };
}

/** A look that waits to be tried again is over: the one into what others wrote takes its place. */
function endTries(looks: readonly Woken[]): void {
  getDb()
    .prepare(
      `UPDATE jobs SET state = 'done' WHERE id IN (SELECT value FROM json_each(?))
       AND runner = 'initiative' AND ref LIKE '${LOOK}%' AND state = 'waiting' AND tries > 0`,
    )
    .run(JSON.stringify(looks.map(({ id }) => id)));
}

/** What the owner reads before a whole domain goes. */
function askDomain(domain: string, count: number): string {
  const none = `Quail would read no mail from anyone at ${domain} any more.`;
  if (!count) return `${none} It has none from there now.`;
  const mails = countOf(count, 'mail');
  return `${none.slice(0, -1)}, and throw away the text of the ${mails} it has from there. That text doesn't come back.`;
}

const STAYS = 'What you or others wrote stays, and so do your chats and what was sent or done.';
const TAKEN_BACK = "Taking this back has quail read their mail again. It doesn't bring the text back.";

/**
 * Quail reads no mail from there any more (neverRead), and throws away the text it had. One address goes from anywhere.
 * A whole domain goes only from a terminal, once the owner `read` how much that takes: the sentence this refuses with.
 */
export function neverReadFrom(typed: string, config: Config, o: { on: Surface; read?: string }, now: number): Told {
  const from = addressIn(typed);
  if (!from) return no(NO_ADDRESS);
  const not = notThem(from, config.mail.address.trim().toLowerCase());
  if (not) return no(not);
  const { domain } = from;
  const whom = domain === undefined ? from.who : `anyone at ${domain}`;
  return inTransaction((): Told => {
    if (domain !== undefined) {
      if (o.on !== 'terminal') return { ...no(inATerminal(from.who)), ...(o.on !== 'desktop' && { atTheMac: true }) };
      const said = askDomain(domain, mailsOfTheirs(from.who).count);
      if (o.read !== said) return { ok: false, text: said, said };
    }
    const isSaid = liveTones().some((t) => t.say === 'unread' && t.person === from.person);
    const said = `Quail doesn't read mail from ${whom}.`;
    const tone = isSaid ? undefined : addTone({ kind: '', person: from.person, say: 'unread', said }, now);
    const { asks, isLooking } = forget(from, whom, config, now);
    const text = [
      `Quail doesn't read mail from ${whom} any more, and has thrown away the text of what it had from ${domain === undefined ? 'them' : 'there'}.`,
      STAYS,
      isLooking && 'It is looking into some of it right now, and throws that away when it ends.',
      asks &&
        `${countOf(asks, 'answer you had said yes to waits', 'answers you had said yes to wait')} for your yes again.`,
      TAKEN_BACK,
    ];
    return { ok: true, text: text.filter(Boolean).join(' '), ...(tone !== undefined && { tone }) };
  });
}
