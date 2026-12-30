import { UNLABELLED } from '../autonomy/label';
import {
  addToInbox,
  CURSOR_ON,
  CURSORS_OFF,
  parseInbox,
  parseQuestion,
  parseWait,
  parseWaiter,
  UNREADABLE,
  type Waiter,
  wake,
} from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import type { Troubles } from './troubles';
import type { InboxItem, KeeperParts, Match, NewWait, Runner } from './types';

/** What came in, and whoever waited for it: steps 6 and 7 of a pass (12.3 of the assistant's core spec). */

/** As many rows as a feature is given at once. The keeper goes on with the next at once. */
const AT_ONCE = 200;

const NEXT_ROWS = `SELECT * FROM inbox WHERE id > (SELECT upto FROM inbox_readers WHERE runner = :runner)
ORDER BY id LIMIT ${AT_ONCE}`;

/** Text is left out: no wait is met by what a mail says. */
const ROWS_AFTER = `SELECT id, source, external, rev, kind, at, got, who, thread, title, NULL AS body, data, label
FROM inbox WHERE id > ? ORDER BY id`;

const rowsAfter = (id: number): InboxItem[] =>
  getDb()
    .prepare(ROWS_AFTER)
    .all(id)
    .flatMap((row) => parseInbox(row) ?? []);

const MOVE_CURSOR = 'UPDATE inbox_readers SET upto = :upto WHERE runner = :runner';

/** The id of the newest row of the inbox, 0 when it is empty. */
export const newestRow = (): number =>
  Number(getDb().prepare('SELECT coalesce(max(id), 0) AS id FROM inbox').get()?.id);

/** The fields of a mail that say what it answers and whether a machine sent it. Anything else is no answer. */
interface MailData {
  inReplyTo?: unknown;
  references?: unknown;
  auto?: unknown;
}
const mailData = ({ data }: InboxItem): MailData =>
  typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as MailData) : {};

/** Whether somebody else wrote it, just now: not the owner, and not a mail from before. */
const isFromSomebody = (item: InboxItem): boolean => item.kind.endsWith('.new') && item.who !== 'owner';

function answers({ messageIds, thread }: Extract<Match, { is: 'reply' }>, item: InboxItem): boolean {
  if (!isFromSomebody(item)) return false;
  if (thread !== undefined && item.thread === thread) return true;
  const { inReplyTo, references } = mailData(item);
  return [inReplyTo, ...(Array.isArray(references) ? references : [])].some(
    (id) => typeof id === 'string' && messageIds.includes(id),
  );
}

/** Whether this row is what a wait is for. No row meets one for a time, and no wait is for a machine that is away. */
export function meets(match: Match, item: InboxItem): boolean {
  if (item.source === 'mail' && mailData(item).auto) return false;
  const isAbout = (what: string, id: number) => item.source === 'quail' && item.external === `${what}:${id}`;
  switch (match.is) {
    case 'reply':
      return answers(match, item);
    case 'from':
      return item.source === match.source && item.who === match.who && isFromSomebody(item);
    case 'changed':
      // An event that is only soon is as it was.
      return item.source === match.source && item.external === match.external && item.kind !== 'event.soon';
    case 'effect':
      return isAbout('effect', match.id);
    case 'question':
      return isAbout('question', match.id);
    case 'time':
      return false;
  }
}

/** What met a wait: a row of the inbox, and who waits for the job that comes of it. */
interface MetBy {
  inbox: number;
  who?: 'owner' | 'person';
}

/** Who waits for the job that a met wait makes: a person who wrote, or the owner who answered. */
function whoWaits(match: Match, item: InboxItem): MetBy['who'] {
  if (match.is === 'reply' || match.is === 'from') return 'person';
  return item.kind === 'question.answered' ? 'owner' : undefined;
}

type Wait = NewWait & { id: number };

/** Whether nothing that comes in can say that a wait isn't over, so it needn't be held up for the sources. */
const isAlarm = ({ match, group }: Wait): boolean => match.is === 'time' && !group;

const notEnded = (id: number) => `The wait ${id} could not be ended`;

const openWaits = (): Wait[] =>
  getDb()
    .prepare("SELECT * FROM waits WHERE state = 'open' ORDER BY id")
    .all()
    .flatMap((row) => parseWait(row) ?? []);

/** Closes an open wait: `met`, or `passed` when nothing met it. False when it, or its group, has ended before. */
const closeWait = (id: number, now: number, by?: MetBy): boolean =>
  getDb()
    .prepare("UPDATE waits SET state = :state, met_by = :by, changed = :now WHERE id = :id AND state = 'open'")
    .run({ id, state: by ? 'met' : 'passed', by: by?.inbox ?? null, now }).changes > 0;

/** Ends the others of its group. A wait without one ends alone. */
function dropGroupOf({ id, runner, ref, group }: Waiter, now: number): void {
  if (!group) return;
  getDb()
    .prepare(
      `UPDATE waits SET state = 'dropped', changed = :now
       WHERE state = 'open' AND runner = :runner AND ref = :ref AND grp = :group AND id <> :id`,
    )
    .run({ id, runner, ref, group, now });
}

/** Ends a wait and wakes whoever waited, in one. */
function endWait(waiter: Waiter, now: number, by?: MetBy): void {
  inTransaction(() => {
    if (!closeWait(waiter.id, now, by)) return;
    dropGroupOf(waiter, now);
    wake(waiter.runner, waiter.ref, { due: now, ...by }, now);
  });
}

export class News {
  /** The newest row each open wait was compared with. A wait that isn't here is compared from its `since`. */
  private compared = new Map<number, number>();

  constructor(
    private readonly parts: Pick<KeeperParts, 'log'>,
    private readonly o: { troubles: Troubles },
  ) {}

  /**
   * Gives every feature that is on the rows it hasn't seen. Each has a transaction of its own, so that one that fails is
   * given its rows again and holds up no other. True when there may be more.
   */
  handOut(runners: readonly Runner[], now: number): boolean {
    const names = JSON.stringify(runners.map((r) => r.name));
    getDb().prepare(CURSORS_OFF).run({ on: names });
    const isMore = (runner: Runner) => {
      const about = `The feature ${runner.name} could not read what came in`;
      try {
        const rows = inTransaction(() => this.handTo(runner, now));
        this.o.troubles.over(about);
        return rows === AT_ONCE;
      } catch (e) {
        this.o.troubles.note(about, e);
        return false;
      }
    };
    return runners.map(isMore).includes(true);
  }

  /** How many rows there were for it. */
  private handTo(runner: Runner, now: number): number {
    const { name } = runner;
    getDb()
      .prepare(CURSOR_ON)
      .run({ runner: name, since: runner.since?.() ?? null });
    const move = (upto: number) => getDb().prepare(MOVE_CURSOR).run({ runner: name, upto });
    if (!runner.onInbox) {
      move(newestRow());
      return 0;
    }
    const rows = getDb().prepare(NEXT_ROWS).all({ runner: name });
    if (!rows.length) return 0;
    const items = rows.flatMap((row) => parseInbox(row) ?? []);
    runner.onInbox(items, ({ ref, inbox, due = now, who }) => wake(name, ref, { due, who, inbox }, now));
    move(Number(rows.at(-1)?.id));
    return rows.length;
  }

  /** Compares each open wait with the rows it hasn't been compared with, the oldest first. */
  meetWaits(now: number): void {
    const waits = openWaits();
    const from = (wait: Wait) => this.compared.get(wait.id) ?? wait.since;
    const newest = newestRow();
    const first = Math.min(...waits.map(from));
    const items = first < newest ? rowsAfter(first) : [];
    const met = waits
      .flatMap((wait) => {
        const by = items.find((item) => item.id > from(wait) && meets(wait.match, item));
        return by ? [{ wait, by }] : [];
      })
      .sort((a, b) => a.by.id - b.by.id);
    this.compared = new Map(waits.map((wait) => [wait.id, Math.max(newest, from(wait))]));
    this.o.troubles.forEach(
      met,
      ({ wait }) => notEnded(wait.id),
      ({ wait, by }) => {
        // One that can't be ended now is compared with the same row again.
        this.compared.set(wait.id, by.id - 1);
        endWait(wait, now, { inbox: by.id, who: whoWaits(wait.match, by) });
      },
    );
  }

  /**
   * Ends the waits whose time is up. While the sources catch up only those end that nothing they bring could meet: an
   * answer may have come in time. One that can't be read ends like the others: that its time is up is all that whoever
   * waited hears of any of them.
   */
  passWaits(now: number, isCatchingUp: boolean): void {
    this.o.troubles.forEach(
      getDb().prepare("SELECT * FROM waits WHERE state = 'open' AND until <= ? ORDER BY id").all(now),
      (row) => notEnded(Number(row.id)),
      (row) => {
        const wait = parseWait(row);
        if (isCatchingUp && !(wait && isAlarm(wait))) return;
        const waiter = parseWaiter(row);
        if (waiter) endWait(waiter, now);
        else if (closeWait(Number(row.id), now))
          this.parts.log(`The wait ${row.id} was over, and quail can't read who waited for it.`);
      },
    );
  }

  /** Ends the questions nobody answered in time, which whoever asked hears of. True when there were any. */
  lapseQuestions(now: number): boolean {
    let isAny = false;
    this.o.troubles.forEach(
      getDb().prepare("SELECT id FROM questions WHERE state = 'open' AND until <= ? ORDER BY id").all(now),
      ({ id }) => `The question ${id} could not be ended`,
      ({ id }) => {
        if (lapse(Number(id), now)) isAny = true;
      },
    );
    return isAny;
  }
}

/** Ends a question and says so in the inbox, in one. False when the owner has answered it by now. */
export function lapse(id: number, now: number): boolean {
  return inTransaction(() => {
    const row = getDb()
      .prepare("UPDATE questions SET state = 'lapsed', changed = :now WHERE id = :id AND state = 'open' RETURNING *")
      .get({ id, now });
    if (!row) return false;
    const { text = UNREADABLE, label = UNLABELLED } = parseQuestion(row) ?? {};
    addToInbox(
      { source: 'quail', external: `question:${id}`, kind: 'question.lapsed', at: now, title: text, label },
      now,
    );
    return true;
  });
}
