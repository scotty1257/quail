import { others, type Writer } from '../autonomy/label';
import { limitSaid } from '../background/budget';
import { type NotSorted, type Sorted, triaged } from '../background/triage';
import type { Config } from '../config';
import { shortModel } from '../custom/agents';
import { type InboxItem, isOld, type Job, type KeeperParts, type Runner, type Wake } from '../keeper/types';
import { type MailIn, mailIn, mailOut } from '../mail/data';
import { fastModel } from '../models/providerstart';
import { dropStateRow, ofLiveMission, parseInbox, putStateRow, stateRows, wake } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import {
  addNudge,
  correspondent,
  liveTones,
  type NewNudge,
  type NudgeSaid,
  openWants,
  type Want,
} from '../store/nudges';
import { headText, plainLine } from '../util/text';
import type { NudgeKind } from './kinds';
import {
  beforeSorting,
  codeSays,
  isKnown,
  LOOKS_PER_DAY,
  type MailFacts,
  type Next,
  nextFor,
  SORT_DELAY_MS,
  SORT_TROUBLE_ROW,
  type SortedCount,
  type WishFacts,
  withoutSorting,
} from './sort';
import type { Tone } from './weigh';
import type { Sender } from './whose';

/**
 * The runner `initiative` (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 5 and 10): the part of what
 * quail says by itself that needs a model. `sort` sorts new mail (5.1) and writes what came of it into the mail's row
 * (`inbox.data.sorted`) and a line for each into `nudges`, made by code and never louder than the summary. What is
 * worth more wakes `mail:<thread>`, the look into that conversation, which comes with another item: until then that
 * job writes a line by code for what has none. Security-sensitive: everything a mail says goes to the model inside
 * triage's packet, its answer is words from a list, and code has the last word (sort.ts).
 */

/** The ref of sorting. A look into a conversation is `mail:<thread>`. */
export const SORT = 'sort';
const LOOK = 'mail:';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** How long after a try that no model answered sorting tries again what waits. */
export const RETRY_MS = 10 * MINUTE;
/** How long the page says that the model didn't answer, when nothing has tried since. */
const TROUBLE_SHOWN_MS = 2 * 60 * MINUTE;
/** As long as a line by code may be: the subject is somebody else's. */
const TITLE_MOST = 120;

/** What sorting writes into a line: it is no reason to interrupt, whatever the mail said (weigh). */
const SAID: Record<'drop' | 'digest', NudgeSaid> = {
  // Lost to nobody, so the line stays silent.
  drop: { by: 'sort', welcome: 'unlikely', loss: 'nothing', fades: 'days' },
  // Worth a line in the summary, and no more.
  digest: { by: 'sort', welcome: 'maybe', loss: 'small', fades: 'days' },
};

const isNewMail = ({ source, kind }: InboxItem): boolean => source === 'mail' && kind === 'mail.new';

/** The conversation a mail belongs to, as nudges and looks name it. */
const topicOf = (item: InboxItem): string => `${LOOK}${item.thread ?? item.external}`;

/** A new mail as sorting reads it: its row, what it says of itself, and what code can stand behind. */
interface Came {
  item: InboxItem;
  data: MailIn;
  facts: MailFacts;
  /** The sender as the owner's server proved them: this very address, or only its domain. */
  person?: Writer;
}

/**
 * The sender as far as code can stand behind them. `who` says only that the server proved the domain; the label names
 * the address itself only where nobody else at that domain could have written the From.
 */
function personOf(item: InboxItem, data: MailIn): Writer | undefined {
  const from = data.from.toLowerCase();
  if (!data.proven || !from || item.who !== `mail:${from}`) return undefined;
  return item.label.writers.includes(`mail:${from}`)
    ? `mail:${from}`
    : `domain:${from.slice(from.lastIndexOf('@') + 1)}`;
}

/**
 * What code knows of who wrote a mail. Known only for an address proven as itself that the owner has written to, or
 * said quail may tell them sooner of: a proven domain lets anyone there write any From.
 */
function senderOf(item: InboxItem, data: MailIn, tones: readonly Tone[]): Sender {
  const address = data.from.toLowerCase();
  const isPerson = personOf(item, data) === `mail:${address}`;
  const sooner = tones.some((t) => t.say === 'sooner' && t.person === `mail:${address}`);
  return {
    ...{ address, ...(data.name && { name: data.name }), proven: data.proven },
    known: isPerson && (sooner || correspondent(address) !== undefined),
  };
}

/** A mail that waits for sorting, or undefined: none whose data can't be read, a mission's, or one sorted already. */
function cameOf(item: InboxItem, tones: readonly Tone[]): Came | undefined {
  const data = mailIn.safeParse(item.data).data;
  if (!isNewMail(item) || !data || data.sorted !== undefined || ofLiveMission(item.id)) return undefined;
  const sender = senderOf(item, data, tones);
  const person = personOf(item, data);
  return {
    ...{ item, data },
    facts: {
      ...{ sender, auto: data.auto === true, bulk: data.bulk === true, list: data.list === true },
      ...{ bounced: data.bounced !== undefined, old: isOld(item), words: item.body ?? '' },
    },
    ...(person && { person }),
  };
}

/**
 * Mails that an earlier sorting was woken for and couldn't sort, from the last day: what came while no model answered.
 * Not those of a job that still waits, which sorts them itself.
 */
const LEFTOVERS = `SELECT i.* FROM inbox i WHERE i.source = 'mail' AND i.kind = 'mail.new' AND i.trimmed IS NULL
  AND i.got > :since AND json_valid(i.data) AND json_extract(i.data, '$.sorted') IS NULL
  AND json_extract(i.data, '$.bounced') IS NULL
  AND EXISTS (SELECT 1 FROM jobs j, json_each(CASE WHEN json_valid(j.woke) THEN j.woke ELSE '[]' END) w
    WHERE j.runner = 'initiative' AND j.ref = '${SORT}' AND j.state <> 'waiting' AND w.value = i.id)
ORDER BY i.id LIMIT 200`;

const leftovers = (now: number): InboxItem[] =>
  getDb()
    .prepare(LEFTOVERS)
    .all({ since: now - DAY })
    .flatMap((row) => parseInbox(row) ?? []);

/** Only the owner's own words may be put before a model as a wish: one whose label can't be read is left out. */
const isOwners = (w: Want): boolean => !others(w.label).length;

const wishFacts = (wishes: readonly Want[]): WishFacts[] => wishes.map(({ id, who }) => ({ id, ...(who && { who }) }));

/** "Ana: Lunch?", by code: what the sender calls themselves, which anyone can choose, and the subject. */
function titleOf({ item, data }: Pick<Came, 'item' | 'data'>): string {
  const from = plainLine(data.name || data.from) || 'Somebody';
  return headText(`${from}: ${plainLine(item.title) || 'No subject'}`, TITLE_MOST);
}

/** The line sorting writes for a mail. One key for each mail, so sorting it twice writes it once. */
function lineOf(
  c: Pick<Came, 'item' | 'data' | 'person'>,
  o: { kind: NudgeKind; worth: 'drop' | 'digest'; why?: string },
): NewNudge {
  return {
    ...{ key: `sort|${c.item.external}`, topic: topicOf(c.item), kind: o.kind },
    ...(c.person && { person: c.person }),
    ...{ title: titleOf(c), ...(o.why && { body: o.why }), label: c.item.label, woke: [c.item.id] },
    ...{ said: SAID[o.worth], at: c.item.at },
  };
}

const SET_SORTED = `UPDATE inbox SET data = json_set(data, '$.sorted', :sorted) WHERE id = :id AND json_valid(data)`;

const LOOKED_TODAY = `SELECT count(*) AS n FROM jobs WHERE runner = 'initiative' AND ref LIKE '${LOOK}%' AND made >= ?`;
const HAS_LOOK = `SELECT 1 FROM jobs j, json_each(CASE WHEN json_valid(j.woke) THEN j.woke ELSE '[]' END) w
WHERE j.runner = 'initiative' AND j.ref = :ref AND w.value = :inbox LIMIT 1`;

/** How many looks into a conversation were woken since midnight, on this Mac's clock. */
const lookedToday = (now: number): number =>
  Number(
    getDb()
      .prepare(LOOKED_TODAY)
      .get(new Date(now).setHours(0, 0, 0, 0))?.n ?? 0,
  );

/** Wakes the look into a mail's conversation, once for each mail. True when it is a new one. */
function lookInto(c: Came, look: NonNullable<Next['look']>, now: number): boolean {
  const ref = topicOf(c.item);
  if (getDb().prepare(HAS_LOOK).get({ ref, inbox: c.item.id })) return false;
  wake('initiative', ref, { due: now, who: look.who, inbox: c.item.id }, now);
  return true;
}

/** Writes what sorting made of a mail, its line and its look in one, so a crash leaves all of it or none. */
function keep(c: Came, worth: Sorted['worth'], line: NewNudge, now: number, look?: Next['look']): boolean {
  return inTransaction(() => {
    addNudge(line, now);
    getDb().prepare(SET_SORTED).run({ id: c.item.id, sorted: worth });
    return look !== undefined && lookInto(c, look, now);
  });
}

/** What the page says of the last try, or nothing when a model answered it. */
function noteTrouble(config: Config, left: ReadonlyMap<number, NotSorted>, now: number): void {
  const why = new Set(left.values());
  if (why.has('down'))
    putStateRow(
      SORT_TROUBLE_ROW,
      `${shortModel(fastModel(config))} doesn't answer. Quail goes on with what it can do without it.`,
      now,
    );
  else if (why.has('limit')) putStateRow(SORT_TROUBLE_ROW, limitSaid(config.assistant.spendPerDay), now);
  else dropStateRow(SORT_TROUBLE_ROW);
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** A mail that could not be written, for the log. */
const failedSaid = (item: InboxItem, e: unknown): string => `${item.id}: ${e instanceof Error ? e.message : String(e)}`;

/** The line for the log: what one sorting did. */
function sortedLine(counts: SortedCount, left: number, failed: readonly string[]): string {
  const all = counts.now + counts.digest + counts.drop;
  return [
    `Sorted ${plural(all, 'mail')}: ${counts.now} now, ${counts.digest} for the summary, ${counts.drop} dropped.`,
    left ? `${plural(left, 'mail')} not sorted yet.` : '',
    failed.length ? `Not written: ${failed.join('; ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The job `sort`: everything that waits, rules first, then the model, then what comes of each. */
async function sortMail(config: Config, job: Job, now: () => number, signal: AbortSignal): Promise<string> {
  const tones = liveTones();
  const rows = new Map([...job.woke, ...leftovers(now())].map((item) => [item.id, item]));
  const came = [...rows.values()].flatMap((item) => cameOf(item, tones) ?? []);
  // A try that a time woke always says how it went, so that it is not woken again for what can't be sent.
  const isRetry = !job.woke.length;
  if (!came.length) {
    if (isRetry) noteTrouble(config, new Map(), now());
    return 'No mail waits to be sorted.';
  }
  const wishes = openWants().filter(isOwners);
  const facts = wishFacts(wishes);
  const counts: SortedCount = { now: 0, digest: 0, drop: 0 };
  const failed: string[] = [];
  // One mail that can't be written, such as one whose sender can't be kept, holds up none of the others.
  const each = (c: Came, work: () => void) => {
    try {
      work();
    } catch (e) {
      failed.push(failedSaid(c.item, e));
    }
  };
  const toSort: Came[] = [];
  for (const c of came) {
    const before = beforeSorting(c.facts, facts);
    if (before.do === 'sort') toSort.push(c);
    if (before.do !== 'drop') continue;
    each(c, () => {
      keep(c, 'drop', lineOf(c, { kind: 'news', worth: 'drop', why: before.why }), now());
      counts.drop++;
    });
  }
  const asked = wishes.map(({ id, words }) => ({ id, words }));
  const { said, left } = await triaged(
    config,
    toSort.map((c) => c.item),
    asked,
    signal,
  );
  let looked = lookedToday(now());
  for (const c of toSort) {
    const sorted = said.get(c.item.id);
    const o = { looked, tones, ...(c.person && { person: c.person }) };
    each(c, () => {
      if (!sorted) {
        const look = withoutSorting(c.facts, facts, o);
        if (look && lookInto(c, look, now())) looked++;
        return;
      }
      const final = codeSays(sorted, c.facts, facts);
      const next = nextFor(final, c.facts, o);
      const line = lineOf(c, { kind: next.kind, worth: final.worth === 'drop' ? 'drop' : 'digest' });
      if (keep(c, final.worth, line, now(), next.look)) looked++;
      counts[final.worth]++;
    });
  }
  if (toSort.length || isRetry) noteTrouble(config, left, now());
  return sortedLine(counts, left.size, failed);
}

/** The mails of a thread before this one. */
const EARLIER_IN_THREAD = `SELECT * FROM inbox WHERE source = 'mail' AND thread = :thread AND id < :id
  AND kind IN ('mail.new', 'mail.old', 'mail.sent') ORDER BY id`;

/**
 * Who is part of a conversation, as code can stand behind it: whom the owner wrote to in it, and who wrote in it as an
 * address proven as itself that the owner knows. Not whom another mail says it went to: anyone can write that.
 */
function peopleOf(earlier: readonly InboxItem[], tones: readonly Tone[]): Set<string> {
  const people = new Set<string>();
  for (const item of earlier) {
    if (item.kind === 'mail.sent') {
      const out = item.who === 'owner' ? mailOut.safeParse(item.data).data : undefined;
      for (const address of [...(out?.to ?? []), ...(out?.cc ?? [])]) people.add(address.toLowerCase());
      continue;
    }
    const data = mailIn.safeParse(item.data).data;
    if (data && isKnown(senderOf(item, data, tones))) people.add(data.from.toLowerCase());
  }
  return people;
}

/**
 * The look a mail wakes at once, skipping sorting, when it goes on with a conversation quail has something to say
 * about (5.1): from a proven sender who is part of it, since anyone can write a `References` header, and within the
 * day's looks. Only a known person goes first.
 */
function goesOnWith(item: InboxItem, now: number): { ref: string; who?: 'person' } | undefined {
  const data = mailIn.safeParse(item.data).data;
  if (!item.thread || !data || !personOf(item, data)) return undefined;
  const ref = topicOf(item);
  const open = getDb()
    .prepare("SELECT 1 FROM nudges WHERE topic = ? AND state IN ('new', 'ready', 'shown') LIMIT 1")
    .get(ref);
  if (!open || lookedToday(now) >= LOOKS_PER_DAY) return undefined;
  const tones = liveTones();
  const earlier = getDb()
    .prepare(EARLIER_IN_THREAD)
    .all({ thread: item.thread, id: item.id })
    .flatMap((row) => parseInbox(row) ?? []);
  if (!peopleOf(earlier, tones).has(data.from.toLowerCase())) return undefined;
  return isKnown(senderOf(item, data, tones)) ? { ref, who: 'person' } : { ref };
}

/**
 * The job `mail:<thread>` until the look is there: each mail it was woken for gets the line code writes when no model
 * could look (5.2), unless sorting wrote one already. So no mail waits unseen.
 */
function lineWithoutLook(job: Job, now: number): string {
  let written = 0;
  const failed: string[] = [];
  for (const item of job.woke) {
    const data = mailIn.safeParse(item.data).data;
    if (!isNewMail(item) || !data || ofLiveMission(item.id)) continue;
    const person = personOf(item, data);
    const line = lineOf({ item, data, ...(person && { person }) }, { kind: 'news', worth: 'digest' });
    if (getDb().prepare('SELECT 1 FROM nudges WHERE key = ?').get(line.key)) continue;
    // One mail that can't be written holds up none of the others.
    try {
      if (addNudge(line, now) !== undefined) written++;
    } catch (e) {
      failed.push(failedSaid(item, e));
    }
  }
  const said = `Quail doesn't look into mail yet: ${plural(written, 'line')} for the summary.`;
  return failed.length ? `${said} Not written: ${failed.join('; ')}.` : said;
}

/** Whether sorting should try again what waits: the last try found no model, and a while has passed. */
function isRetryDue(now: number): boolean {
  const trouble = stateRows([SORT_TROUBLE_ROW]).get(SORT_TROUBLE_ROW);
  if (!trouble || now - trouble.changed < RETRY_MS) return false;
  return leftovers(now).some((item) => !ofLiveMission(item.id));
}

/** What sorting found since midnight, for `quail assistant did`. */
export function sortedToday(now: number): SortedCount {
  const rows = getDb()
    .prepare(
      `SELECT json_extract(data, '$.sorted') AS worth, count(*) AS n FROM inbox
       WHERE source = 'mail' AND kind = 'mail.new' AND got >= ? AND json_valid(data) GROUP BY worth`,
    )
    .all(new Date(now).setHours(0, 0, 0, 0));
  const counts: SortedCount = { now: 0, digest: 0, drop: 0 };
  for (const { worth, n } of rows)
    if (worth === 'now' || worth === 'digest' || worth === 'drop') counts[worth] = Number(n);
  return counts;
}

/** What the page says about sorting while it can't happen: why, and what to do about it. */
export function sortingTrouble(now: number): string | undefined {
  const trouble = stateRows([SORT_TROUBLE_ROW]).get(SORT_TROUBLE_ROW);
  return trouble && now - trouble.changed < TROUBLE_SHOWN_MS ? trouble.value : undefined;
}

export function initiativeRunner(config: Config, parts: Pick<KeeperParts, 'now' | 'presence'>): Runner {
  const now = () => parts.now();
  return {
    name: 'initiative',
    usesModel: true,
    on: () => config.assistant.on && config.assistant.initiative,
    onInbox: (items: readonly InboxItem[], wake: Wake) => {
      for (const item of items) {
        if (!isNewMail(item) || ofLiveMission(item.id)) continue;
        const look = goesOnWith(item, now());
        if (look) wake({ ...look, inbox: item.id });
        else wake({ ref: SORT, inbox: item.id, due: item.got + SORT_DELAY_MS });
      }
    },
    // While the sources catch up, what came meanwhile wakes sorting by itself.
    due: (at, { catchingUp } = { catchingUp: false }) => (!catchingUp && isRetryDue(at) ? [SORT] : []),
    run: async (job, { signal }) => {
      if (job.ref === SORT) return sortMail(config, job, now, signal);
      if (job.ref.startsWith(LOOK)) return lineWithoutLook(job, now());
      return `Nothing is done for ${job.ref} yet.`;
    },
  };
}
