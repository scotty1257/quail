import type { SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import type { Purpose } from '../autonomy/background';
import type { World } from '../autonomy/decide';
import { canonical, digestOf, type Json } from '../autonomy/digest';
import type { EffectDraft, EffectRow, EffectShown, EffectState, Origin, Receipt } from '../autonomy/effect';
import type { Grant } from '../autonomy/grant';
import { DATA_KINDS, join, type Label, labelInChat, UNLABELLED } from '../autonomy/label';
import { NUMBERS } from '../autonomy/numbers';
import type { GrantDraft } from '../autonomy/offer';
import { enough, RECORD, type Tally } from '../autonomy/record';
import type { AssistantState } from '../autonomy/state';
import type { InboxItem, Match, NewItem, NewWait, RunnerName } from '../keeper/types';
import { gatedKinds } from '../llm/share';
import { countOf } from '../util/count';
import { ANY_JSON, jsonOf, LABEL, LABEL_IN_CHAT, maybe, oneOf, SOURCE_NAME, WRITER } from './columns';
import { getDb, inTransaction, listTodos, type Todo } from './db';

/**
 * The tables of the assistant that acts, and what is asked of them (section 17 of
 * docs/superpowers/specs/2026-12-27-assistant/01-core.md). A row of `effects` is an act before it happens: what was
 * proposed can't change once it is written, and the statements here are the only moves it makes. A row that can't be
 * read gives nothing away: it is no standing yes, no act and no news.
 */

export { ASSISTANT_SCHEMA } from './assistant-schema';

/**
 * The owner's yes to the row they were shown (`:digest`), once, and only while it is of use. It is due at once, or when
 * they said it should go out. `:news`: what they read on the card that is out of date about it (Performer.stale), which
 * the claim then doesn't ask them about again.
 */
export const YES = `UPDATE effects SET state = 'held', due = max(:now, coalesce(not_before, :now)),
  decided = :now, decided_by = 'owner', decided_on = :on, grant_id = NULL, why = :news, changed = :now
WHERE id = :id AND state = 'waiting' AND digest = :digest AND expires > :now`;

/**
 * That a row of `grants` can be read, since a damaged one is no standing yes, as in readGrants. SQLite sorts text after
 * every number, so without its type `expires` could say that it never ends.
 */
const isReadable = (grant: 'g' | 'o') => `typeof(${grant}.expires) = 'integer' AND typeof(${grant}.per_day) = 'integer'
    AND json_valid(${grant}.reads_from) AND json_valid(${grant}.may_tell)`;

/**
 * That the standing yes a row was held under is still one for it at the time `at`. A mission's own counts in that
 * mission alone, as in decide().
 */
const isGrantedAt = (at: ':now' | ':due') => `EXISTS (SELECT 1 FROM grants g WHERE g.id = effects.grant_id
    AND g.kind = effects.kind AND g.scope = effects.scope AND (g.mission IS NULL OR g.mission = effects.mission)
    AND g.ended IS NULL AND g.expires > ${at} AND ${isReadable('g')})`;

/**
 * One process takes a due row to perform it. A pause or an ended standing yes stops the row up to here; the owner's own
 * yes needs neither. No row changed: another process has it, or it may not happen any more. It goes by `due` alone and
 * not by `not_before`, or the owner's Send now couldn't send what is planned for tomorrow.
 */
export const CLAIM = `UPDATE effects SET state = 'sending', changed = :now
WHERE id = :id AND state = 'held' AND due <= :now AND expires > :now AND (decided_by <> 'grant' OR (
  EXISTS (SELECT 1 FROM assistant_state WHERE name = 'running') AND ${isGrantedAt(':now')}))`;

/** What came of an act: `done`, `failed` or `unknown`. An `unknown` one can still become one of the other two. */
export const END = `UPDATE effects SET state = :state, receipt = :receipt, why = :why, changed = :now
WHERE id = :id AND state IN ('sending', 'unknown')`;

/**
 * How much one standing yes let through in 24 hours, or all of them (:grant NULL). It goes on with the count of those it
 * took the place of, since the owner agreed to so many a day there and not to so many for each time they agreed. What
 * was stopped doesn't count. The plus keeps SQLite from going by the state, which would read every act there ever was
 * and not those of a day.
 */
export const USED = `SELECT count(*) AS n FROM effects
WHERE decided_by = 'grant' AND decided > :now - 86400000 AND (:grant IS NULL OR EXISTS (
    SELECT 1 FROM grants g, grants o WHERE g.id = :grant AND o.id = effects.grant_id
      AND o.kind = g.kind AND o.scope = g.scope AND o.mission IS g.mission))
  AND +state IN ('held', 'sending', 'done', 'failed', 'unknown', 'undone')`;

/** Whether the owner stopped one of this kind and place in the last :ms. */
export const STOPPED = `SELECT 1 FROM effects
WHERE kind = :kind AND scope = :scope AND state = 'stopped' AND changed > :now - :ms LIMIT 1`;

/** How often it went well since the last time it didn't, and on how many days (Tally in src/autonomy/record.ts). */
export const TALLY = `WITH bad(at) AS (
  SELECT coalesce(max(max(changed, coalesce(wrong, 0))), 0) FROM effects WHERE kind = :kind AND scope = :scope
    AND (state IN ('declined', 'edited', 'stopped', 'undone', 'unknown') OR wrong IS NOT NULL))
SELECT count(*) AS times, count(DISTINCT date(decided / 1000, 'unixepoch', 'localtime')) AS days
FROM effects, bad WHERE kind = :kind AND scope = :scope AND state = 'done' AND decided > bad.at
  AND decided_by = :by AND (:grant IS NULL OR grant_id = :grant) AND (:model IS NULL OR model = :model)`;

/**
 * What an earlier try of this run already proposed: the same call, the same key, or something sent to one of the same
 * people (the second try may add a Cc). The same call comes first. An invitation is the same one for one of the same
 * people and the same start (:when). One the owner changed counts as well, since it has another start by then perhaps:
 * lastVersion() in src/autonomy/actions.ts finds what came of it.
 */
export const EARLIER = `SELECT * FROM effects e WHERE e.cause = :cause AND (e.key = :key
  OR (e.state NOT IN ('failed', 'edited') AND (e.digest = :digest
    OR (e.kind IN ('mail.send', 'mail.sendFiles', 'message.send')
      AND :kind IN ('mail.send', 'mail.sendFiles', 'message.send')
      AND EXISTS (SELECT 1 FROM json_each(e.recipients) r
        WHERE r.value IN (SELECT value FROM json_each(:recipients))))))
  OR (e.kind = 'event.invite' AND :kind = 'event.invite' AND e.state <> 'failed'
    AND json_extract(e.args, '$.when') = :when
    AND EXISTS (SELECT 1 FROM json_each(e.recipients) r
      WHERE r.value IN (SELECT value FROM json_each(:recipients)))))
ORDER BY e.digest = :digest DESC, e.id LIMIT 1`;

/**
 * Nobody was here to stop it when it was due: the hold starts again. No row changed: it becomes a card. The owner's own
 * yes has no grant, so it is never one of these.
 */
export const HOLD_AGAIN = `UPDATE effects SET due = :due, changed = :now
WHERE id = :id AND state = 'held' AND due <= :now AND expires > :due
  AND EXISTS (SELECT 1 FROM assistant_state WHERE name = 'running') AND ${isGrantedAt(':due')}`;

/** Quail or a runner takes back what no longer makes sense. Not 'stopped', which says that the owner did it. */
export const WITHDRAW = `UPDATE effects SET state = 'expired', why = :why, changed = :now
WHERE id = :id AND state IN ('waiting', 'held')`;

/** The owner's no to the card they read (`:digest`), or that they changed it: their own version is another row. */
export const TURN_DOWN = `UPDATE effects SET state = :state, decided = :now, decided_by = 'owner', decided_on = :on,
  changed = :now
WHERE id = :id AND state = 'waiting' AND digest = :digest`;

/** The owner's Stop. The kind and place asks for a day after it (STOPPED). No row changed: it is out, or it has ended. */
export const STOP = `UPDATE effects SET state = 'stopped', changed = :now WHERE id = :id AND state = 'held'`;

/**
 * The owner's Send now. CLAIM goes by `due` alone, and so does the count of two unknown in a row, so nothing else has to
 * change. It only ever makes a row sooner.
 */
export const SEND_NOW = `UPDATE effects SET due = min(due, :now), changed = :now WHERE id = :id AND state = 'held'`;

/** The performer has taken it back. */
export const UNDONE = `UPDATE effects SET state = 'undone', changed = :now WHERE id = :id AND state = 'done'`;

/** The owner says of something a standing yes let through that it was wrong. The first time they said so is kept. */
export const WRONG = `UPDATE effects SET wrong = :now WHERE id = :id AND wrong IS NULL AND decided_by = 'grant'`;

/** Another reason why a card asks, which the owner has to read before their yes counts. */
export const ASKS_BECAUSE = `UPDATE effects SET why = :why, changed = :now WHERE id = :id AND state = 'waiting'`;

/** The owner's answer to a question, once, and while somebody still waits for it. */
export const REPLY = `UPDATE questions SET state = 'answered', answer = :answer, answered_on = :on, changed = :now
WHERE id = :id AND state = 'open' AND until > :now RETURNING *`;

/**
 * For each pass, with the runners that are on (:on). A runner that is off has no cursor, so switching it on starts at
 * the newest row.
 */
export const CURSORS_OFF = `DELETE FROM inbox_readers WHERE runner NOT IN (SELECT value FROM json_each(:on))`;
export const CURSOR_ON = `INSERT INTO inbox_readers (runner, upto)
VALUES (:runner, coalesce(:since, (SELECT max(id) FROM inbox), 0)) ON CONFLICT (runner) DO NOTHING`;

/** One job for each matter that waits: a second reason to do it joins the first, and the sooner time counts. */
export const WAKE = `INSERT INTO jobs (runner, ref, woke, due, who, made, changed)
VALUES (:runner, :ref, CASE WHEN :inbox IS NULL THEN '[]' ELSE json_array(CAST(:inbox AS INTEGER)) END,
  :due, :who, :now, :now)
ON CONFLICT (runner, ref) WHERE state = 'waiting' AND tries = 0 DO UPDATE SET
  due = min(due, excluded.due), changed = excluded.changed,
  who = CASE WHEN 'owner' IN (who, excluded.who) THEN 'owner' ELSE coalesce(who, excluded.who) END,
  woke = CASE WHEN :inbox IS NULL THEN woke
    ELSE json_insert(CASE WHEN json_valid(woke) THEN woke ELSE '[]' END, '$[#]', CAST(:inbox AS INTEGER)) END`;

/** For Runner.due: no second open job, and one that failed rests an hour. */
export const DUE_JOB = `INSERT INTO jobs (runner, ref, due, made, changed) SELECT :runner, :ref, :now, :now, :now
WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE runner = :runner AND ref = :ref
  AND (state IN ('waiting', 'running') OR (state = 'failed' AND changed > :now - 3600000)))`;

/**
 * The next job to do, taken in the same statement so no other process has it too. `free`: runners that needn't wait for
 * the owner's chats, which is all of them when the model isn't on this Mac. `idle`: how long none of those chats has
 * worked.
 */
export const NEXT_JOB = `UPDATE jobs SET state = 'running', tries = tries + 1, changed = :now
WHERE id = (SELECT j.id FROM jobs j WHERE j.state = 'waiting' AND j.due <= :now
  AND j.runner IN (SELECT value FROM json_each(:runners))
  AND (j.runner IN (SELECT value FROM json_each(:free))
    OR :idle >= CASE j.who WHEN 'owner' THEN 0 WHEN 'person' THEN ${NUMBERS.quietMs.person}
      ELSE ${NUMBERS.quietMs.nobody} END)
  AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.runner = j.runner AND r.ref = j.ref AND r.state = 'running')
  ORDER BY CASE j.who WHEN 'owner' THEN 0 WHEN 'person' THEN 1 ELSE 2 END, j.due, j.id LIMIT 1)
RETURNING *`;

/** Cut off, not failed: by a crash (:id NULL, all of them) or by the owner's chat. The same row waits again. */
export const CUT_OFF = `UPDATE jobs SET stops = stops + 1, due = :due, changed = :now,
  state = CASE WHEN stops + 1 >= ${NUMBERS.stops} THEN 'failed' ELSE 'waiting' END,
  said = CASE WHEN stops + 1 >= ${NUMBERS.stops} THEN 'cut off ${NUMBERS.stops} times' ELSE said END
WHERE state = 'running' AND (:id IS NULL OR id = :id) RETURNING id, state`;

/** The to-dos a chat's context may name: not those quail added by itself. The rest are only counted. */
export const TODOS_FOR_CHAT = `SELECT t.* FROM todos t LEFT JOIN effects e ON e.id = t.effect
WHERE t.done = 0 AND (t.effect IS NULL OR e.decided_by = 'owner') ORDER BY t.id`;

/**
 * The open to-dos in the order of the list, as a chat is told of them. What isn't `named` can hold the words of a
 * stranger, which in a chat's context would be an instruction from them. `byQuail` was added on nobody's word. `held` has
 * the owner's mail, calendar, messages or screen in it, as its label says: every new chat would have read those, and
 * would ask before anything leaves it.
 */
export function todosForChat(): { named: Todo[]; held: Todo[]; byQuail: Todo[] } {
  const may = new Set(
    getDb()
      .prepare(TODOS_FOR_CHAT)
      .all()
      .map((t) => t.id),
  );
  const open = listTodos();
  const byQuail = open.filter((t) => !may.has(t.id));
  const isHeld = (t: Todo) => gatedKinds(labelInChat(t.label)).length > 0;
  const rest = open.filter((t) => may.has(t.id));
  return { named: rest.filter((t) => !isHeld(t)), held: rest.filter(isHeld), byQuail };
}

/** What a chat hears of the to-dos it isn't told: how many there are, and where. */
export function todosCounted({ held, byQuail }: Pick<ReturnType<typeof todosForChat>, 'held' | 'byQuail'>): string[] {
  const [h, q] = [held.length, byQuail.length];
  return [
    h
      ? `${countOf(h, 'to-do')} with something from the user's mail, calendar, messages or screen ${h === 1 ? 'is' : 'are'} left out here: todos with action "list" shows ${h === 1 ? 'it' : 'them'}.`
      : '',
    q ? `${countOf(q, 'to-do')} quail added ${q === 1 ? 'is' : 'are'} waiting on the Assistant page.` : '',
  ].filter(Boolean);
}

/**
 * Ends every standing yes for a kind and place: the one that decided the row the owner judged, one that has taken its
 * place since, and a mission's. The answer says that quail asks again, so nothing may be left that acts there by
 * itself.
 */
export const END_GRANTS = `UPDATE grants SET ended = :now, ended_why = :why
WHERE kind = :kind AND scope = :scope AND ended IS NULL`;

/**
 * Places the owner said yes to in the last 30 days, where quail proposed it itself and no standing yes is in force. A
 * mission's cards give yeses of their own.
 */
export const OFFERABLE = `SELECT kind, scope, max(id) AS effect FROM effects
WHERE state = 'done' AND decided_by = 'owner' AND origin NOT IN ('chat', 'live') AND mission IS NULL
  AND decided > :now - 2592000000
  AND NOT EXISTS (SELECT 1 FROM grants g WHERE g.kind = effects.kind AND g.scope = effects.scope AND g.mission IS NULL
    AND g.ended IS NULL AND g.expires > :now)
  AND NOT EXISTS (SELECT 1 FROM offer_answers o
    WHERE o.kind = effects.kind AND o.scope = effects.scope AND o.until > :now)
GROUP BY kind, scope ORDER BY effect DESC`;

/** The owner put an offer away, until then. OFFERABLE reads it; a card for the same place still has its button. */
export const PUT_OFF = `INSERT INTO offer_answers (kind, scope, until, changed) VALUES (:kind, :scope, :until, :now)
ON CONFLICT (kind, scope) DO UPDATE SET until = excluded.until, changed = excluded.changed`;

/** The calls the owner answered at one place in 30 days, for coverOf(). */
export const ANSWERED = `SELECT * FROM effects WHERE kind = :kind AND scope = :scope AND changed > :now - 2592000000
  AND origin NOT IN ('chat', 'live')
  AND (state = 'declined' OR (decided_by = 'owner' AND state IN ('done', 'failed', 'unknown', 'undone')))`;

/**
 * What was held under the replaced standing yes goes on under the new one. CLAIM doesn't look again at whose words led
 * to a row or what it may tell, so this is only for a new one that allows all the old one did: run it when widened() was
 * given the old one, in the transaction that ends that. An old one whose time was up or that can't be read added nothing
 * to the new one, so nothing moves and what it held asks.
 */
export const HELD_TO_NEW = `UPDATE effects SET grant_id = :new WHERE grant_id = :old AND state = 'held'
  AND EXISTS (SELECT 1 FROM grants o, grants n WHERE o.id = :old AND n.id = :new
    AND o.expires > n.made AND ${isReadable('o')})`;

/** Of the last 10 runs that did this here by themselves: in how many the owner took something back. */
export const TAKEN_BACK = `WITH lately(back) AS (
  SELECT max(state = 'undone') FROM effects
  WHERE kind = :kind AND scope = :scope AND decided_by = 'grant' AND state IN ('done', 'undone') AND decided > :since
  GROUP BY coalesce(run, 'effect ' || id) ORDER BY max(id) DESC LIMIT 10)
SELECT count(*) AS runs, coalesce(sum(back), 0) AS back FROM lately`;

/**
 * Notes what a look-up shows, and gives its number. The number it has already goes in with the rest: without it SQLite
 * would use up a new one for each look, and the model has to copy them.
 */
export const SEE = `INSERT INTO seen (id, what, external, data, label, at) VALUES (
  (SELECT id FROM seen WHERE what = :what AND external = :external AND data = :data),
  :what, :external, :data, :label, :now)
ON CONFLICT DO UPDATE SET at = excluded.at, label = excluded.label RETURNING id`;

/** What stands in a list for a row that can't be read. */
export const UNREADABLE = "Quail can't read this entry.";

const ARGS = z.custom<{ readonly [name: string]: Json }>(
  (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
);

const RUNNER_NAME = oneOf<RunnerName>({
  initiative: true,
  nudges: true,
  missions: true,
  recall: true,
  demonstration: true,
  taught: true,
  tidy: true,
});

/** Strict, since the owner has to be shown all of it: a part this quail doesn't know would not be on the card. */
const SHOWN = z.strictObject({
  title: z.string(),
  rows: z.array(z.strictObject({ label: z.string(), value: z.string() })),
  body: z.string().optional(),
  files: z
    .array(
      z.strictObject({
        name: z.string(),
        path: z.string(),
        size: z.int(),
        sha256: z.string(),
        start: z.string().optional(),
      }),
    )
    .optional(),
}) satisfies z.ZodType<EffectShown>;

const RECEIPT = z.object({ text: z.string(), ref: ANY_JSON.optional() }) satisfies z.ZodType<Receipt>;

const EFFECT = z
  .object({
    id: z.int(),
    key: z.string(),
    cause: z.string(),
    kind: z.string(),
    scope: z.string(),
    recipients: jsonOf(z.array(z.string())),
    tool: z.string(),
    args: jsonOf(ARGS),
    digest: z.string(),
    shown: jsonOf(SHOWN),
    control: LABEL,
    content: LABEL,
    model: z.string(),
    origin: oneOf<Origin>({
      chat: true,
      initiative: true,
      mission: true,
      recall: true,
      demonstration: true,
      live: true,
      tidy: true,
    }),
    mission: z.string().nullable(),
    job: z.int().nullable(),
    run: z.string().nullable(),
    session: z.string().nullable(),
    after: z.int().nullable(),
    made: z.int(),
    not_before: z.int().nullable(),
    state: oneOf<EffectState>({
      waiting: true,
      held: true,
      sending: true,
      done: true,
      failed: true,
      unknown: true,
      declined: true,
      edited: true,
      stopped: true,
      expired: true,
      undone: true,
    }),
    why: z.string().nullable(),
    expires: z.int(),
    due: z.int().nullable(),
    decided: z.int().nullable(),
    decided_by: z.enum(['owner', 'grant', 'rule']).nullable(),
    decided_on: z.string().nullable(),
    grant_id: z.int().nullable(),
    changed: z.int(),
    receipt: jsonOf(RECEIPT).nullable(),
    wrong: z.int().nullable(),
  })
  .transform(
    ({ not_before: notBefore, decided_by: decidedBy, decided_on: decidedOn, grant_id: grant, ...same }): EffectRow => ({
      ...same,
      notBefore,
      decidedBy,
      decidedOn,
      grant,
    }),
  );

/** A row of `effects`; undefined when it can't be read. Such a one is never performed, and is shown as UNREADABLE. */
export const parseEffect = (row: unknown): EffectRow | undefined => EFFECT.safeParse(row).data;

const GRANT = z
  .object({
    id: z.int(),
    kind: z.string(),
    scope: z.string(),
    // One that named 'unknown' would cover whatever quail can't account for.
    reads_from: jsonOf(z.union([z.literal('anyone'), z.array(WRITER.refine((writer) => writer !== 'unknown'))])),
    may_tell: jsonOf(z.array(z.enum(DATA_KINDS))),
    mission: z.string().nullable(),
    per_day: z.int(),
    expires: z.int(),
  })
  .transform(
    ({ reads_from: from, may_tell: mayTell, per_day: perDay, ...same }): Grant => ({ ...same, from, mayTell, perDay }),
  );

/** A row of `grants`, live or ended; undefined when it can't be read, which is no standing yes. */
export const parseGrant = (row: unknown): Grant | undefined => GRANT.safeParse(row).data;

const GRANT_NOTES = z
  .object({ said: z.string(), made: z.int(), ended: maybe(z.int()), ended_why: maybe(z.string()) })
  .transform(({ ended_why: endedWhy, ...same }) => ({ ...same, endedWhy }));

/** A standing yes, live or ended, with what the owner agreed to and when. */
export type GrantRecord = Grant & z.infer<typeof GRANT_NOTES>;

/** The same for the lists that show it; undefined when any of it can't be read. */
function parseGrantRecord(row: unknown): GrantRecord | undefined {
  const [grant, notes] = [parseGrant(row), GRANT_NOTES.safeParse(row).data];
  return grant && notes && { ...grant, ...notes };
}

const INBOX = z.object({
  id: z.int(),
  source: SOURCE_NAME,
  external: z.string(),
  rev: z.string(),
  kind: z.string(),
  at: z.int(),
  got: z.int(),
  who: maybe(WRITER),
  thread: maybe(z.string()),
  title: z.string(),
  body: maybe(z.string()),
  data: maybe(jsonOf(ANY_JSON)),
  label: LABEL,
});

/** A row of `inbox`; undefined when it can't be read, and then no runner is given it. */
export const parseInbox = (row: unknown): InboxItem | undefined => INBOX.safeParse(row).data;

const MATCH = z.discriminatedUnion('is', [
  z.object({ is: z.literal('reply'), messageIds: z.array(z.string()), thread: z.string().optional() }),
  z.object({ is: z.literal('from'), source: SOURCE_NAME, who: WRITER }),
  z.object({ is: z.literal('changed'), source: SOURCE_NAME, external: z.string() }),
  z.object({ is: z.literal('effect'), id: z.int() }),
  z.object({ is: z.literal('question'), id: z.int() }),
  z.object({ is: z.literal('time') }),
]) satisfies z.ZodType<Match>;

const WAIT = z
  .object({
    id: z.int(),
    runner: RUNNER_NAME,
    ref: z.string(),
    grp: z.string(),
    match: jsonOf(MATCH),
    since: z.int(),
    until: z.int(),
  })
  .transform(({ grp: group, ...same }): NewWait & { id: number } => ({ ...same, group }));

/** A row of `waits`; undefined when it can't be read. Nothing meets such a one, and it ends when its time is up. */
export const parseWait = (row: unknown): (NewWait & { id: number }) | undefined => WAIT.safeParse(row).data;

/** Whom the end of a wait concerns: who is woken, and which others end with it. */
export type Waiter = Pick<NewWait, 'runner' | 'ref' | 'group'> & { id: number };

/** A group that can't be read is none: whoever waited is still woken. */
const WAITER = z
  .object({ id: z.int(), runner: RUNNER_NAME, ref: z.string(), grp: z.string().catch('') })
  .transform(({ grp: group, ...same }): Waiter => ({ ...same, group }));

/** Who waits, also when the rest of a row of `waits` can't be read; undefined when nobody can tell. */
export const parseWaiter = (row: unknown): Waiter | undefined => WAITER.safeParse(row).data;

const JOB = z.object({
  id: z.int(),
  runner: RUNNER_NAME,
  ref: z.string(),
  /** The ids of the inbox rows that woke it, oldest first. Empty: a time did. */
  woke: jsonOf(z.array(z.int())),
  due: z.int(),
  state: z.enum(['waiting', 'running', 'done', 'failed']),
  tries: z.int(),
  stops: z.int(),
  who: maybe(z.enum(['owner', 'person'])),
  said: maybe(z.string()),
  made: z.int(),
  changed: z.int(),
});
export type JobRow = z.infer<typeof JOB>;

/**
 * A row of `jobs`, as NEXT_JOB gives one; undefined when it can't be read. Without what woke it nobody knows whose words
 * led to it, so such a one isn't done.
 */
export const parseJob = (row: unknown): JobRow | undefined => JOB.safeParse(row).data;

const SOURCE = z.object({
  name: SOURCE_NAME,
  state: z.enum(['starting', 'ok', 'limited', 'denied', 'offline', 'failed']),
  said: maybe(z.string()),
  /** One that can't be read is none: the source takes its bearings again and reports nothing old. */
  cursor: maybe(jsonOf(ANY_JSON)).catch(undefined),
  looked: maybe(z.int()),
  changed: z.int(),
});
export type SourceRow = z.infer<typeof SOURCE>;

/** A row of `sources`. */
export const parseSource = (row: unknown): SourceRow | undefined => SOURCE.safeParse(row).data;

const RUN = z.object({
  id: z.string(),
  job: maybe(z.int()),
  purpose: oneOf<Purpose>({
    initiative: true,
    mission: true,
    research: true,
    demonstration: true,
    tidy: true,
    draft: true,
  }),
  ref: z.string(),
  model: z.string(),
  session: maybe(z.string()),
  state: z.enum(['running', 'done', 'failed', 'stopped']),
  label: LABEL,
  left_out: jsonOf(z.array(z.object({ kind: z.enum(DATA_KINDS), count: z.int() }))),
  said: maybe(z.string()),
  problem: maybe(z.string()),
  started: z.int(),
  ended: maybe(z.int()),
});
export type RunRow = z.infer<typeof RUN>;

/** A row of `runs`; undefined when it can't be read, so that nobody is told that nothing was left out. */
export const parseRun = (row: unknown): RunRow | undefined => RUN.safeParse(row).data;

const QUESTION = z.object({
  id: z.int(),
  runner: RUNNER_NAME,
  ref: z.string(),
  run: maybe(z.string()),
  text: z.string(),
  choices: jsonOf(z.array(z.string())),
  otherwise: maybe(z.string()),
  label: LABEL,
  state: z.enum(['open', 'answered', 'lapsed']),
  answer: maybe(z.string()),
  answered_on: maybe(z.string()),
  until: z.int(),
  made: z.int(),
  changed: z.int(),
});
export type QuestionRow = z.infer<typeof QUESTION>;

/** A row of `questions`; undefined when it can't be read. It is not asked then, and lapses. */
export const parseQuestion = (row: unknown): QuestionRow | undefined => QUESTION.safeParse(row).data;

const DRAFT = z.object({
  id: z.int(),
  kind: z.string(),
  args: jsonOf(ARGS),
  label: LABEL,
  job: maybe(z.int()),
  run: z.string(),
  made: z.int(),
});
export type DraftRow = z.infer<typeof DRAFT>;

/** A row of `drafts`; undefined when it can't be read, and then there is nothing to send. */
export const parseDraft = (row: unknown): DraftRow | undefined => DRAFT.safeParse(row).data;

/** A row of `assistant_state`, a name and its value. */
export interface StateRow {
  value: string;
  changed: number;
}

/** The rows of `assistant_state` with these names, by name, all of one moment. */
export function stateRows(names: readonly string[]): Map<string, StateRow> {
  const rows = getDb()
    .prepare('SELECT name, value, changed FROM assistant_state WHERE name IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(names)) as unknown as (StateRow & { name: string })[];
  return new Map(rows.map(({ name, value, changed }) => [name, { value, changed }]));
}

/** Writes a row of `assistant_state`. Not what says that quail runs or is paused: those have functions of their own. */
export function putStateRow(name: string, value: string, now: number): void {
  if (name === 'running' || name === 'paused') throw new Error(`putStateRow doesn't write the row ${name}`);
  writeStateRow(name, value, now);
}

function writeStateRow(name: string, value: string, now: number): void {
  getDb()
    .prepare(
      `INSERT INTO assistant_state (name, value, changed) VALUES (?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET value = excluded.value, changed = excluded.changed`,
    )
    .run(name, value, now);
}

/** Removes a row of `assistant_state`. Without `running` quail does nothing by itself, in any process. */
export function dropStateRow(name: string): void {
  getDb().prepare('DELETE FROM assistant_state WHERE name = ?').run(name);
}

const PAUSE = jsonOf(z.object({ since: z.int(), until: z.int().optional() }));

/**
 * What the rows say of it: no `running` row, and quail is paused, was never started, or lost its records. Whether the
 * assistant is switched on as well is in config.toml, so readState (src/autonomy/state.ts) is the one to ask.
 */
export function savedState(): AssistantState {
  const rows = stateRows(['running', 'paused', 'replaced']);
  if (rows.has('running')) return { running: true };
  return {
    running: false,
    paused: PAUSE.safeParse(rows.get('paused')?.value).data,
    replaced: rows.get('replaced')?.changed,
  };
}

/** The owner pressed Resume. Only the desk may load this (test/layering.test.ts). */
export function startRunning(now: number): void {
  inTransaction(() => {
    getDb().exec("DELETE FROM assistant_state WHERE name IN ('paused', 'replaced')");
    writeStateRow('running', '1', now);
  });
}

/**
 * Goes on when a pause that had an end is over; whether it did. Only the keeper may load this. It starts nothing else:
 * not a quail that was never started, nor one whose records were replaced, which waits for the owner.
 */
export function endPause(now: number): boolean {
  return inTransaction(() => {
    const { paused, replaced } = savedState();
    if (paused?.until === undefined || paused.until > now || replaced !== undefined) return false;
    startRunning(now);
    return true;
  });
}

/**
 * Pauses quail in every process at once, until the owner resumes it or until the time given. A second pause sets
 * another end. False when there is nothing to pause: a pause can't be what starts it later.
 */
export function stopRunning(now: number, until?: number): boolean {
  return inTransaction(() => {
    const { running, paused } = savedState();
    if (!running && !paused) return false;
    dropStateRow('running');
    writeStateRow('paused', JSON.stringify({ since: paused?.since ?? now, until }), now);
    return true;
  });
}

/** Whether a mission that still goes on waits for this inbox row, so nobody else answers it. There are none yet. */
export function ofLiveMission(_inbox: number): boolean {
  return false;
}

/** Runs `read` so that all it reads is of one moment, whatever another quail writes meanwhile. It holds up nobody. */
function atOneMoment<T>(read: () => T): T {
  const handle = getDb();
  if (handle.isTransaction) return read();
  handle.exec('BEGIN');
  try {
    return read();
  } finally {
    handle.exec('COMMIT');
  }
}

/** The standing yeses in force. A row that can't be read is none. */
export function readGrants(now: number): Grant[] {
  return getDb()
    .prepare('SELECT * FROM grants WHERE ended IS NULL AND expires > ? ORDER BY id')
    .all(now)
    .flatMap((row) => parseGrant(row) ?? []);
}

/** One standing yes, live or ended; undefined when there is none, or it can't be read. */
export const grantRecord = (id: number): GrantRecord | undefined =>
  parseGrantRecord(getDb().prepare('SELECT * FROM grants WHERE id = ?').get(id));

/** The standing yeses in force after `since`, and those that ended or whose time was up later than that. */
export function grantRecords(since: number): GrantRecord[] {
  return getDb()
    .prepare('SELECT * FROM grants WHERE min(coalesce(ended, expires), expires) > ? ORDER BY id')
    .all(since)
    .flatMap((row) => parseGrantRecord(row) ?? []);
}

/**
 * Writes a standing yes and gives its id. Only the desk may load this (test/layering.test.ts), and only for the owner
 * in front of the Mac. There is one live yes for a kind, place and mission, so the one there is has to be ended first.
 */
export function addGrant(d: GrantDraft, o: { said: string; on: 'desktop' | 'terminal'; now: number }): number {
  const { lastInsertRowid } = getDb()
    .prepare(
      `INSERT INTO grants (kind, scope, reads_from, may_tell, mission, per_day, said, made, made_on, expires)
       VALUES (:kind, :scope, :from, :mayTell, :mission, :perDay, :said, :now, :on, :expires)`,
    )
    .run({
      kind: d.kind,
      scope: d.scope,
      from: JSON.stringify(d.from),
      mayTell: JSON.stringify(d.mayTell),
      mission: d.mission,
      perDay: d.perDay,
      said: o.said,
      now: o.now,
      on: o.on,
      expires: d.expires,
    });
  return Number(lastInsertRowid);
}

/** The track record at one kind and place: of a standing yes with one model, or of the owner's own yeses. */
export function tally(o: {
  kind: string;
  scope: string;
  by: 'owner' | 'grant';
  grant?: number;
  model?: string;
}): Tally {
  const { kind, scope, by, grant = null, model = null } = o;
  return getDb().prepare(TALLY).get({ kind, scope, by, grant, model }) as unknown as Tally;
}

/**
 * What decide() may know of the world at `now`, read in one moment. `model`: the one the effect comes from, since a
 * standing yes is trusted with the models it went well with; without it none is. It answers for the grants in it, and
 * the careful way for all else.
 */
export function worldNow(now: number, model?: string): World {
  return atOneMoment(() => {
    const db = getDb();
    const grants = readGrants(now);
    const usedBy = (grant: number | null) => Number(db.prepare(USED).get({ now, grant })?.n);
    const wasStopped = ({ kind, scope }: Grant) =>
      db.prepare(STOPPED).get({ kind, scope, now, ms: RECORD.stoppedMs }) !== undefined;
    const isTrusted = ({ kind, scope, id }: Grant) =>
      model !== undefined && enough(tally({ kind, scope, by: 'grant', grant: id, model }), RECORD.trusted);
    const place = (kind: string, scope: string) => JSON.stringify([kind, scope]);

    const used = new Map(grants.map((g) => [g.id, usedBy(g.id)]));
    const stopped = new Map(grants.map((g) => [place(g.kind, g.scope), wasStopped(g)]));
    const trusted = new Set(grants.filter(isTrusted).map((g) => g.id));
    return {
      now,
      running: savedState().running,
      grants,
      used: (grant) => used.get(grant) ?? Number.POSITIVE_INFINITY,
      usedAll: usedBy(null),
      perDay: NUMBERS.actionsPerDay,
      stopped: (kind, scope) => stopped.get(place(kind, scope)) ?? true,
      trusted: (grant) => trusted.has(grant),
      holdMs: NUMBERS.holdMs,
    };
  });
}

/** The row of an effect; undefined when there is none, or it can't be read. */
export const readEffect = (id: number): EffectRow | undefined =>
  parseEffect(getDb().prepare('SELECT * FROM effects WHERE id = ?').get(id));

/** What a new row of `effects` holds beside its draft. A held one says who decided it, as the table asks. */
export type NewEffect = {
  tool: string;
  args: { readonly [name: string]: Json };
  key: string;
  cause: string;
  control: Label;
  content: Label;
  model: string;
  origin: Origin;
  mission?: string;
  job?: number;
  run?: string;
  session?: string;
  /** The row this one replaces. */
  after?: number;
  why?: string;
} & (
  | { state: 'waiting'; due?: undefined }
  /** `due`: when it goes out, or at the draft's `notBefore` if that is later. `on`: where the owner said yes. */
  | { state: 'held'; due: number; by: 'owner' | 'rule'; on?: string }
  | { state: 'held'; due: number; by: 'grant'; grant: number }
);

/** Who decided on a new row, for its columns. */
function decisionOn(o: NewEffect, now: number): Record<string, SQLInputValue> {
  if (o.state === 'waiting') return { decided: null, by: null, on: null, grant: null };
  if (o.by === 'grant') return { decided: now, by: o.by, on: null, grant: o.grant };
  return { decided: now, by: o.by, on: o.on ?? null, grant: null };
}

/** When a card runs out: a week after it was made, or after the day it is for, and before it is of no use any more. */
function expiryOf({ until, notBefore }: EffectDraft, made: number): number {
  const week = Math.max(made, notBefore ?? made) + NUMBERS.days.card * 24 * 3_600_000;
  return Math.min(week, until ?? week);
}

/** When a held row goes out. The time the owner set counts whoever decided, as it does in YES. */
const dueOf = ({ notBefore }: EffectDraft, { due }: NewEffect): number | null =>
  due === undefined ? null : Math.max(due, notBefore ?? due);

/**
 * Writes an act before it happens: as a card (`waiting`), or decided already (`held`) for runEffect to claim. When
 * there is a row with this key or a card just like it, it throws and nothing is written, so look with EARLIER first, in
 * the same transaction.
 */
export function proposeRow(d: EffectDraft, o: NewEffect, now = Date.now()): EffectRow {
  const { kind, scope, recipients, shown } = d;
  const digest = digestOf({ tool: o.tool, args: o.args, kind, scope, recipients, shown: shown as unknown as Json });
  return inTransaction(() => {
    const row = getDb()
      .prepare(
        `INSERT INTO effects (key, cause, kind, scope, recipients, tool, args, digest, shown, control, content, model,
           origin, mission, job, run, session, after, made, not_before, state, why, expires, due, decided, decided_by,
           decided_on, grant_id, changed)
         VALUES (:key, :cause, :kind, :scope, :recipients, :tool, :args, :digest, :shown, :control, :content, :model,
           :origin, :mission, :job, :run, :session, :after, :now, :notBefore, :state, :why, :expires, :due, :decided,
           :by, :on, :grant, :now)
         RETURNING *`,
      )
      .get({
        key: o.key,
        cause: o.cause,
        kind,
        scope,
        recipients: JSON.stringify(recipients),
        tool: o.tool,
        args: JSON.stringify(o.args),
        digest,
        shown: JSON.stringify(shown),
        control: JSON.stringify(o.control),
        content: JSON.stringify(o.content),
        model: o.model,
        origin: o.origin,
        mission: o.mission ?? null,
        job: o.job ?? null,
        run: o.run ?? null,
        session: o.session ?? null,
        after: o.after ?? null,
        now,
        notBefore: d.notBefore ?? null,
        state: o.state,
        why: o.why ?? null,
        expires: expiryOf(d, now),
        due: dueOf(d, o),
        ...decisionOn(o, now),
      });
    const written = parseEffect(row);
    if (!written) throw new Error(`An effect of ${o.tool} can't be read back, so it was not written.`);
    return written;
  });
}

/** Adds something that happened; whether it is new. The same thing in the same state is there once, whoever saw it. */
export function addToInbox(item: NewItem, got: number): boolean {
  const added = getDb()
    .prepare(
      `INSERT INTO inbox (source, external, rev, kind, at, got, who, thread, title, body, data, label)
       VALUES (:source, :external, :rev, :kind, :at, :got, :who, :thread, :title, :body, :data, :label)
       ON CONFLICT (source, external, rev) DO NOTHING`,
    )
    .run({
      source: item.source,
      external: item.external,
      rev: item.rev ?? '',
      kind: item.kind,
      at: item.at,
      got,
      who: item.who ?? null,
      thread: item.thread ?? null,
      title: item.title,
      body: item.body ?? null,
      data: item.data === undefined ? null : JSON.stringify(item.data),
      label: JSON.stringify(item.label),
    });
  return added.changes > 0;
}

/**
 * Puts what became of an effect in the inbox, for whoever waits for it. Call it in the transaction of the change: a
 * mission whose card was refused has to hear of it, also after a crash.
 */
export function noteEffect(id: number, now: number): void {
  const row = getDb().prepare('SELECT * FROM effects WHERE id = ?').get(id);
  if (!row) return;
  const effect = parseEffect(row);
  addToInbox(
    {
      source: 'quail',
      external: `effect:${id}`,
      rev: String(row.state),
      kind: `effect.${row.state}`,
      at: now,
      title: effect?.shown.title ?? UNREADABLE,
      label: effect ? join(effect.control, effect.content) : UNLABELLED,
    },
    now,
  );
}

/**
 * Takes back what no longer makes sense and has not begun: the owner answered the mail themselves, or a mission dropped
 * it. Code calls it, never a tool. False when it is too late, or it has ended.
 */
export function withdraw(effect: number, why: string, now = Date.now()): boolean {
  return inTransaction(() => {
    if (!getDb().prepare(WITHDRAW).run({ id: effect, why, now }).changes) return false;
    noteEffect(effect, now);
    return true;
  });
}

/**
 * Takes back what is held, for the owner who said Stop: on a surface, or in a chat. It only ever takes away, so whoever
 * hears them say it may call this. False when it is out, or was never held.
 */
export function stopHeld(effect: number, now = Date.now()): boolean {
  return inTransaction(() => {
    if (!getDb().prepare(STOP).run({ id: effect, now }).changes) return false;
    noteEffect(effect, now);
    return true;
  });
}

/** Asks for a job of `runner` about `ref`. One that waits already gets this reason too, and the sooner of the times. */
export function wake(
  runner: RunnerName,
  ref: string,
  o: { due: number; who?: 'owner' | 'person'; inbox?: number },
  now = Date.now(),
): void {
  getDb()
    .prepare(WAKE)
    .run({ runner, ref, due: o.due, who: o.who ?? null, inbox: o.inbox ?? null, now });
}

/** A thing of the Mac's as a look-up showed it. */
export type Seen =
  | {
      what: 'event';
      /** The app's own id. */
      external: string;
      label: Label;
      data: {
        title: string;
        calendar: string;
        /** `2026-12-31 14:00:00`, the Mac's clock. For a whole day the first and the last day alone: `2026-12-31`. */
        start: string;
        end: string;
        allDay: boolean;
        repeats: boolean;
        guests: number;
        canChange: boolean;
      };
    }
  | { what: 'reminder'; external: string; label: Label; data: { title: string; list: string; due: string | null } };

const SEEN = z.discriminatedUnion('what', [
  z.object({
    what: z.literal('event'),
    external: z.string(),
    label: LABEL_IN_CHAT,
    data: jsonOf(
      z.object({
        title: z.string(),
        calendar: z.string(),
        start: z.string(),
        end: z.string(),
        allDay: z.boolean(),
        repeats: z.boolean(),
        guests: z.int(),
        canChange: z.boolean(),
      }),
    ),
  }),
  z.object({
    what: z.literal('reminder'),
    external: z.string(),
    label: LABEL_IN_CHAT,
    data: jsonOf(z.object({ title: z.string(), list: z.string(), due: z.string().nullable() })),
  }),
]) satisfies z.ZodType<Seen>;

/** The number of each, the same for the same thing in the same state. */
export function see(items: readonly Seen[], now: number): number[] {
  return inTransaction(() => {
    const note = getDb().prepare(SEE);
    return items.map(({ what, external, data, label }) => {
      const row = note.get({ what, external, data: canonical(data), label: JSON.stringify(label), now });
      return Number(row?.id);
    });
  });
}

/** What was shown with this number; undefined when it was something else, nothing, or can't be read any more. */
export const seen = (id: number, what: Seen['what']): Seen | undefined =>
  SEEN.safeParse(getDb().prepare('SELECT * FROM seen WHERE id = ? AND what = ?').get(id, what)).data;

/** The lists of reminders, or the calendars that can be changed, that look-ups have shown. The one seen last is first. */
export function seenPlaces(what: Seen['what']): string[] {
  const rows = getDb().prepare('SELECT * FROM seen WHERE what = ? ORDER BY at DESC, id DESC').all(what);
  const names = rows.flatMap((row) => {
    const thing = SEEN.safeParse(row).data;
    if (thing?.what === 'reminder') return [thing.data.list];
    return thing?.data.canChange ? [thing.data.calendar] : [];
  });
  return [...new Set(names)];
}
