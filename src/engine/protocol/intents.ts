import { z } from 'zod';
import { MARKS, PATTERNS, SEEDS, SHELLS } from '../../art/egglook';
import type { Outcome } from '../../autonomy/outcomes';
import type { Megapixels, Quality, Shape } from '../../images/request';
import { isTickedList } from '../../interaction/question';
import { isLongTitle, LONG_TITLE, tooLong } from '../../interaction/text';
import type { SourceName } from '../../keeper/types';
import { MAX_STARTUP_TIMEOUT_S } from '../../mcp/transport';
import {
  LETTERS,
  MAX_CONTENT_HEIGHT,
  MAX_OUTLINE_CHARS,
  MAX_PICTURE_CHARS,
  MAX_POINTED_PATH,
  MAX_POINTED_TEXT,
  MAX_SET_NAME,
  MAX_TAG,
} from '../../mockup/limits';
import { cameraSchema, clipSchema, MAX_FLAG_TEXT } from '../../model3d/scene';
import { isDay, isMonth } from '../../money/dates';
import { CATEGORIES, DEFAULT_LAYOUT, FIRST_BALANCE_DAY, MAX_CENTS } from '../../money/types';
import type { PermissionName } from '../../sense/envelope';
import {
  MONEY_LIMITS,
  PICTURE_LIMITS,
  RECEIPTS_AT_ONCE,
  SCHEDULE_LIMITS,
  UPLOAD_LIMITS,
  VOICE_LIMITS,
} from './version';

const idsOf = <T extends string>(set: readonly { id: T }[]) => z.enum(set.map((one) => one.id) as [T, ...T[]]);

/** An egg chosen for a project (EggLook): asEggLook's rules, as a schema. */
const eggSchema = z.strictObject({
  shell: idsOf(SHELLS),
  marks: idsOf(MARKS),
  pattern: idsOf(PATTERNS),
  seed: z
    .number()
    .int()
    .min(0)
    .max(SEEDS - 1),
});

/** The options of a `picks` answer. The message stands alone: zod gives it in place of the union's own. */
const tickedList = z
  .array(z.number())
  .refine(isTickedList, 'must be one or more different option numbers, counted from 1');

/**
 * The answer to an approval: a plain verb, a note the model should read instead, or the command with the user's
 * edits. Mirrors ApprovalAnswer in src/agent/events.ts.
 *
 * 1.13: `pick` answers a question (an approval.requested that carries one) with the number of the option chosen,
 * 1 first. The schema only says it is a whole number from 1 up; the decision broker checks it against the options
 * that decision offered, and refuses a pick for a decision that is not a question.
 *
 * 1.31: `picks` answers a question that takes several options (`multiple: true`) with the numbers of the ones ticked,
 * each once and in any order, and the user's own words beside them when they left some. Words without a tick are
 * `feedback`. The broker checks the numbers as it does a pick's, and refuses `picks` for a question that takes one
 * option and `pick` for one that takes several.
 */
export const answerSchema = z.union(
  [
    z.enum(['yes', 'always', 'project', 'no']),
    z.strictObject({ feedback: z.string() }),
    z.strictObject({ edit: z.record(z.string(), z.unknown()) }),
    z.strictObject({ pick: z.number().int().positive() }),
    z.strictObject({ picks: z.strictObject({ options: tickedList, words: z.string().optional() }) }),
  ],
  {
    error: [
      'must be yes, always, project, no, {"feedback": text}, {"edit": object}, {"pick": number}',
      'or {"picks": {"options": [number], "words"?: text}}',
    ].join(' '),
  },
);

/**
 * The session modes a client can open: code, work (documents and research in a project folder, with code mode's
 * approvals), chat (the personal assistant) and ask (one-shot answers).
 */
export const modeSchema = z.enum(['code', 'work', 'chat', 'ask']);

const sessionId = z.string().min(1);
const decisionId = z.string().min(1);

/**
 * Text the owner types on a page. The page shows a refusal as it comes, so one for text over `max` characters is a
 * whole sentence that says `what` was typed (describeFirstIssue adds nothing to it).
 */
const typed = (what: string, max: number) => z.string().max(max, tooLong(what, max));
const fact = typed('A fact', 2000).min(1);

/** Names that a parsed object can't hold safely (zod drops `__proto__` without a word). */
const RESERVED_NAMES = ['__proto__', 'constructor', 'prototype'];

/**
 * An object whose names the owner gave or a client sends along. The raw object is checked before zod copies it, so that
 * a reserved name is refused and not silently dropped.
 */
const withoutReservedNames = z
  .unknown()
  .refine(
    (v) => typeof v !== 'object' || v === null || !RESERVED_NAMES.some((name) => Object.hasOwn(v, name)),
    'must not use __proto__, constructor or prototype as a name',
  );

/** An absolute path: the helper never resolves a relative one against its own working directory. */
const absolutePath = z.string().refine((path) => path.startsWith('/'), 'must be an absolute path');

/** The name of an image sent with a message: the hash of its data (src/store/images.ts), so it can't name a file. */
export const sentImageId = z.string().regex(/^[0-9a-f]{64}$/, 'must be an image id');

/** The id of a picture in the library (src/images/library.ts): a date and a number, so it can't name another file. */
export const pictureId = z.string().regex(/^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/, 'must be the id of a picture');
export const pictureShape = oneOf<Shape>({ square: true, portrait: true, landscape: true });
export const pictureQuality = oneOf<Quality>({ quick: true, best: true, max: true });
/** About how many million points a picture has (1.38); left out, it is 1. */
export const pictureMegapixels = z.literal([1, 2, 4] satisfies Megapixels[]);

/**
 * The queued message a client names: its place and words as the client saw them and, from 1.25, its id (queue.updated).
 * With the id the engine takes that very message or none, where two may have the same words.
 */
const queuedMessage = z.strictObject({
  sessionId,
  index: z.number().int().nonnegative(),
  text: z.string(),
  id: z.string().optional(),
});

/**
 * The params of each client → helper method. Every object is strict: a field the method doesn't name is an error,
 * so a client can't smuggle a shell command or a filesystem path into a method that has none.
 */
export const methodSchemas = {
  'session.open': z.strictObject({
    cwd: absolutePath,
    mode: modeSchema.optional(),
    resume: z.string().min(1).optional(),
    continue: z.boolean().optional(),
    model: z.string().min(1).optional(),
    /** 1.1: today's briefing, as `quail today`: a chat whose first turn is the briefing the engine gathers. */
    today: z.boolean().optional(),
  }),
  'session.snapshot': z.strictObject({ sessionId }),
  /**
   * The whole conversation as a document to send to someone: the file `/export` writes, as a web page or Markdown.
   * Read-only. The reply is `{ name, mime, text }`, or `tooLarge` when the document would not fit in one frame.
   */
  'session.share': z.strictObject({ sessionId, format: z.enum(['html', 'markdown']) }),
  'session.close': z.strictObject({ sessionId }),
  /**
   * 1.7: what the conversation changed in its folder, for the page's Changes pane: since its first checkpoint
   * (`session`) or since the start of the last turn (`turn`), as /diff and /diff turn show it. Read-only, and answered
   * mid-turn too. The reply is `{ heading, patch, truncated? }`; a patch too big for one frame is cut after the last
   * whole file that fits, and says so with `truncated`.
   */
  'session.diff': z.strictObject({ sessionId, scope: z.enum(['session', 'turn']) }),
  /**
   * 1.15: where the conversation's context goes, for the page's context popover: the tokens each category and its
   * parts take, by name. Read-only, and answered mid-turn too.
   */
  'session.context': z.strictObject({ sessionId }),
  /**
   * 1.3: change an idle conversation at a message the owner typed, named by the `turn` number its turn.ended
   * carried. `retry` runs the last message again (`turn`, when given, must be the last); `edit` sends `text` in the
   * message's place; `delete` removes it. Each takes everything after the message with it. The reply is
   * `{ action, turn, later }`; a transcript.reset and the conversation that is left follow as events.
   */
  'session.revise': z.strictObject({
    sessionId,
    action: z.enum(['retry', 'edit', 'delete']),
    turn: z.number().int().positive().optional(),
    text: z.string().optional(),
  }),
  'turn.submit': z.strictObject({
    sessionId,
    text: z.string(),
    images: z.array(z.string()).optional(),
    /** While a turn runs, queue the message to run after it instead of answering busy (1.1). */
    queue: z.boolean().optional(),
    /**
     * 1.5: the owner said this message aloud in Talk mode and will hear the answer. The engine adds a line to the
     * message's <context> block (never the system prompt) asking for short spoken sentences.
     */
    spoken: z.boolean().optional(),
  }),
  /**
   * 1.25: `turnId` is the turn to stop, and `generation` the engine that numbered it (session.attach's). A Stop can
   * arrive long after it was pressed, when another turn runs: it then stops nothing. A null `turnId` is for the command
   * that holds the conversation (/compact), and stops no turn. Without a `turnId` it stops whatever runs.
   */
  'turn.interrupt': z.strictObject({
    sessionId,
    turnId: z.string().min(1).nullable().optional(),
    generation: z.string().min(1).optional(),
  }),
  /** Auto mode on or off, the terminal's shift+tab. */
  'session.setAuto': z.strictObject({ sessionId, auto: z.boolean() }),
  /**
   * A queued message back to the composer: the newest (↑), or the one named by both its place (`index`, oldest first)
   * and its words (`text`, what the client saw there), to edit or drop (see queuedMessage for its id). The queue moves
   * as turns start, so the engine takes that message where it went, or nothing once it is no longer queued. Half a name
   * is refused: a place alone would take whichever message sits there now, and words alone the newest.
   */
  'queue.recall': z.union([z.strictObject({ sessionId }), queuedMessage]),
  /**
   * 1.20: runs a queued message now, named as `queue.recall` names one. What a stopped turn left waiting never starts
   * on its own, so this is how the owner sends it.
   *
   * 1.29: while a turn runs, the message goes into it: the turn ends between two of its steps, and the message starts
   * the next one (queue.updated's `next`). Of several, the one named last goes. A turn that ends by itself first has it
   * follow at once. Refused as busy, as every one was before, while the turn is stopping and while a command holds the
   * conversation, and for a command whose message would still have to be written.
   */
  'queue.send': queuedMessage,
  'decision.answer': z.strictObject({ sessionId, decisionId, answer: answerSchema }),
  /** With a `sessionId` (1.16), the reply's `own` list adds that conversation's project commands and skills. */
  'command.list': z.strictObject({ sessionId: sessionId.optional() }),
  /**
   * `images` (1.25) go with the turn a custom command, a skill or an MCP prompt starts. Quail's own commands take none,
   * so a client keeps them for the message after one of those. Only /image does (1.35): the first is the picture to edit.
   */
  'command.invoke': z.strictObject({ sessionId, line: z.string(), images: z.array(z.string()).optional() }),
  /**
   * 1.25: the client's clipboard took the text of a copy effect, so the engine says "Copied …" in the conversation. A
   * client whose clipboard refused sends nothing and says so itself.
   */
  'copy.done': z.strictObject({ sessionId, copyId: z.string().min(1).max(64) }),
  /**
   * Hub (1.1): follow a conversation the hub is running, from the frame after `afterSeq`. The reply is a snapshot;
   * the missed frames follow it, or, when the hub no longer holds them, `reset: true` and a replay of the saved
   * conversation. `generation` is the engine's id from the reply that gave the client its seq (every open or attach
   * reply carries one): a client whose seq came from another engine (the conversation was closed and reopened)
   * is always reset, whatever the numbers say. A client that sends none after frame 0 is reset too.
   */
  'session.attach': z.strictObject({
    sessionId,
    afterSeq: z.number().int().nonnegative(),
    generation: z.string().min(1).optional(),
  }),
  /**
   * Hub (1.25): what the engine replied to an earlier request (`asked`, its requestId) that changes this conversation
   * (ONCE_METHODS), for a client whose connection dropped before the reply; without a sessionId, to an earlier
   * sessions.delete or memory.undo of the same sign-in, as neither has a conversation to follow. Read-only: a request the hub does not
   * know, because it never arrived or the engine has restarted since, is answered `reply: null` and is not run. Only a
   * client whose request ids are unique, across its own connections too, can rely on it.
   */
  'request.outcome': z.strictObject({ sessionId: sessionId.optional(), asked: z.string().min(1).max(64) }),
  /** Hub (1.1): the conversations running in the hub now. */
  'session.live': z.strictObject({}),
  /** Hub (1.1): the owner's answer to a prompt.requested; null cancels it. */
  'prompt.answer': z.strictObject({ sessionId, promptId: z.string().min(1), value: z.string().nullable() }),
  /**
   * Hub (1.11): the bytes of a picture a tool saved for the owner (a tool result's `shownImages`), by its absolute
   * path. The hub serves only a png, jpeg, webp or gif file below the conversation's `.quail/images`, and answers with
   * a reply and then one binary message to that client alone, as viewer.mesh does.
   * 1.25: or of an image sent with one of the conversation's messages (`sent`, an id from its turn.started).
   */
  'image.read': z.union([
    z.strictObject({ sessionId, path: absolutePath.max(4096) }),
    z.strictObject({ sessionId, sent: sentImageId }),
  ]),
  ...dataMethodSchemas(),
  ...viewerMethodSchemas(),
  ...voiceMethodSchemas(),
  ...mockupMethodSchemas(),
  ...assistantMethodSchemas(),
  ...picturesMethodSchemas(),
} as const;

/**
 * The data methods behind the web pages (1.1, hub only): sessions, memory, settings and diagnostics. Each is a thin
 * call into a function the terminal already uses (src/engine/data.ts). Destructive ones (sessions.delete,
 * memory.forget) are plain requests: the client asks the owner first.
 */
function dataMethodSchemas() {
  const uid = z.string().min(1);
  const tuned = { model: z.string().min(1).max(500), mode: modeSchema };
  const scheduleId = z.number().int().positive();
  return {
    'sessions.list': z.strictObject({
      mode: z.string().min(1).optional(),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional(),
      /** 1.25: the whole id of a conversation to list too, however old, when it is saved: the one a page has open. */
      include: z.string().min(1).optional(),
      /** 1.30: with a `query`, only the titles that hold its words count, best first, and the rows say no more. */
      titles: z.boolean().optional(),
      /** 1.32: only the conversations of this very folder, by this path or its real one, as projects.glance counts. */
      folder: absolutePath.max(4096).optional(),
    }),
    /** 1.3: one saved conversation at a glance (its row, a message count, its first and last messages). Read-only. */
    'sessions.inspect': z.strictObject({ sessionId }),
    'sessions.rename': z.strictObject({
      sessionId,
      title: z
        .string()
        .min(1)
        .refine((title) => !isLongTitle(title), LONG_TITLE),
    }),
    /**
     * 1.5: pin a saved conversation to the top of the pages' lists, or unpin it. sessions.list then sends the pinned
     * ones first, each with `pinnedAt`. Its last-active time does not change.
     */
    'sessions.pin': z.strictObject({ sessionId, pinned: z.boolean() }),
    /**
     * 1.30: a page shows the conversation, to its last reply, in a window its owner can see. The mark that the reply
     * was not seen goes, for every client. Nothing else changes, and a conversation that has no mark is no error.
     * `turnId` is the last turn whose end the page shows, when it knows one: a word that comes late, after a newer
     * turn's reply, leaves that one's mark.
     */
    'sessions.seen': z.strictObject({ sessionId, turnId: z.string().min(1).optional() }),
    'sessions.delete': z.strictObject({ sessionIds: z.array(sessionId).min(1).max(100) }),
    /** `after` (1.24) is the uid of the last memory a cut list gave: the reply goes on from there. */
    'memory.list': z.strictObject({
      kind: z.string().min(1).optional(),
      query: z.string().optional(),
      entity: z.number().int().nonnegative().optional(),
      after: uid.optional(),
    }),
    'memory.add': z.strictObject({ text: fact }),
    /**
     * `was` (1.25) is the fact's text as the edit was opened with, of any length: when it says something else by now,
     * the edit is refused as `stale` and nothing changes. Without it the edit replaces whatever the fact says.
     */
    'memory.edit': z.strictObject({ uid, text: fact, was: z.string().optional() }),
    'memory.forget': z.strictObject({ uid }),
    'memory.restore': z.strictObject({ uid }),
    'memory.undo': z.strictObject({}),
    'memory.history': z.strictObject({ uid }),
    'memory.people': z.strictObject({}),
    'memory.profile': z.strictObject({ rebuild: z.boolean().optional() }),
    'episodes.list': z.strictObject({ query: z.string().optional() }),
    /** 1.24: tick a todo of the owner's list, or untick it, from its card. The id is the card item's. */
    'todos.set': z.strictObject({ id: z.number().int().positive(), done: z.boolean() }),
    'config.fields': z.strictObject({}),
    'config.set': z.strictObject({ key: z.string().min(1), value: z.union([z.string(), z.number(), z.boolean()]) }),
    /**
     * 1.39: how much a model thinks in a new conversation of `mode`, for home's Thinking menu, which has no
     * conversation to ask. Setting it saves the level for the model in every mode, as `/think` does.
     */
    'thinking.get': z.strictObject(tuned),
    'thinking.set': z.strictObject({ ...tuned, level: z.enum(['off', 'low', 'medium', 'high']) }),
    /**
     * 1.27: the /tune dialog. `model` is the full id, and `mode` the conversation's, whose temperature is what applies
     * while none is set. A `value` of null takes the owner's value out. The engine knows the keys, and says so in a
     * sentence when it gets another.
     */
    'tune.get': z.strictObject(tuned),
    'tune.set': z.strictObject({ ...tuned, key: z.string().min(1).max(50), value: z.number().nullable() }),
    'tune.reload': z.strictObject(tuned),
    /**
     * 1.30: the owner's scheduled questions, which macOS starts by itself, so only for the operator (the desktop app).
     * The engine reads both texts, and answers with what is wrong with them; the ids are schedules.list's.
     */
    'schedules.list': z.strictObject({}),
    'schedules.add': z.strictObject({
      when: typed('A time', SCHEDULE_LIMITS.whenChars),
      question: typed('A question', SCHEDULE_LIMITS.questionChars),
    }),
    'schedules.run': z.strictObject({ id: scheduleId }),
    'schedules.remove': z.strictObject({ id: scheduleId }),
    ...moneyMethodSchemas(),
    'doctor.run': z.strictObject({}),
    'stats.get': z.strictObject({ days: z.number().int().min(1).max(365).optional() }),
    'models.list': z.strictObject({}),
    /** 1.30: takes the model out of memory. For the desktop app on this machine alone. */
    'models.unload': z.strictObject({}),
    'files.complete': z.strictObject({ sessionId, prefix: z.string().max(500) }),
    'projects.list': z.strictObject({}),
    'projects.clone': z.strictObject({
      url: typed('A repository address', 2000).min(1),
      name: typed('A folder name', 64).min(1).optional(),
    }),
    'projects.remove': z.strictObject({ name: z.string().min(1).max(64) }),
    /**
     * 1.32: what a card of the Projects page says of its folder: git's branch and changed files, and the newest
     * conversations. It is asked for the folders the page lists, in one request, and answered in their order. Read-only.
     */
    'projects.glance': z.strictObject({ paths: z.array(absolutePath.max(4096)).min(1).max(100) }),
    /** 1.32: pin a clone, by its name, or unpin it. projects.list then sends it with `pinnedAt`, in its usual place. */
    'projects.pin': z.strictObject({ name: z.string().min(1).max(64), pinned: z.boolean() }),
    /** 1.33: give a clone the egg its owner chose, or with null the one of its name. projects.list then sends it as `egg`. */
    'projects.egg': z.strictObject({ name: z.string().min(1).max(64), egg: eggSchema.nullable() }),
    ...extensionMethodSchemas(),
  };
}

/**
 * The Money page's methods (1.36), for the operator alone (the desktop app): src/engine/data.ts refuses them all for
 * anyone else. Amounts are whole cents of the one currency, signed as they are stored: a balance is what the account
 * adds to your net worth, so what you owe on a card or a loan is negative. The page turns round the amount typed as
 * owed. A transaction's is negative for money out. Days are `YYYY-MM-DD`.
 */
function moneyMethodSchemas() {
  const id = z.number().int().positive();
  const TOO_MUCH = 'An amount can be at most 10 billion.';
  const cents = z.number().int().min(-MAX_CENTS, TOO_MUCH).max(MAX_CENTS, TOO_MUCH);
  const notNegative = cents.min(0, "That amount can't be below zero.");
  const day = z.string().refine(isDay, 'A date has to be a day of the calendar, written like 2026-03-14.');
  const balanceDay = day.refine(
    (on) => on >= FIRST_BALANCE_DAY,
    `A balance can be from ${FIRST_BALANCE_DAY} at the earliest.`,
  );
  const category = z.string().refine((name) => CATEGORIES.includes(name), 'must be one of the categories');
  const upload = z.string().min(1).max(64);
  /** A column of a CSV file, from 0. */
  const column = z.number().int().min(0).max(999);
  const mapping = z.strictObject({
    date: column,
    description: z.array(column).min(1).max(20),
    dateOrder: z.enum(['ymd', 'dmy', 'mdy']),
    decimal: z.enum(['.', ',']),
    amount: z.union([z.strictObject({ column, flip: z.boolean() }), z.strictObject({ debit: column, credit: column })]),
  });
  /** A fund without a ticker (1.37), with yearly fees in percent, as decimal text. */
  const fund = z.strictObject({
    name: typed('A name', MONEY_LIMITS.nameChars),
    balanceCents: cents,
    on: day,
    fee: typed('A fee', MONEY_LIMITS.feeChars),
    followedFee: typed('A fee', MONEY_LIMITS.feeChars),
  });
  const statement = z.strictObject({ upload, accountId: id, mapping: mapping.optional() });
  return {
    /** The month to show, `YYYY-MM`; this one by default. */
    'money.overview': z.strictObject({ month: z.string().refine(isMonth, 'must be a month like 2026-03').optional() }),
    /** `category: null` finds those without one. `before` is the `next` of the page before. */
    'money.transactions': z.strictObject({
      q: typed('A search', MONEY_LIMITS.searchChars).optional(),
      accountId: id.optional(),
      category: category.nullable().optional(),
      from: day.optional(),
      to: day.optional(),
      before: z.strictObject({ on: day, id }).optional(),
    }),
    /**
     * Null clears the category or the note. A category set here is yours, so it is no longer a suggestion. `always`
     * makes it a rule too, for the one merchant that the rows have to be of.
     */
    'money.edit': z
      .strictObject({
        ids: z.array(id).min(1).max(MONEY_LIMITS.ids),
        category: category.nullable().optional(),
        note: typed('A note', MONEY_LIMITS.noteChars).nullable().optional(),
        always: z.boolean().optional(),
      })
      .refine((p) => p.category !== undefined || p.note !== undefined, 'must change the category or the note')
      .refine((p) => !p.always || typeof p.category === 'string', 'Choose a category to always use.'),
    /** Splits the transfer that the transaction is one side of. */
    'money.unpair': z.strictObject({ id }),
    /** Takes that back: pairs the transaction again with the one it was split from. */
    'money.pair': z.strictObject({ id, with: id }),
    /**
     * Adds an account, or changes the one with `id`, with its balance on a day: all of it or nothing. The first one
     * needs the `currency`, which then stays. When a change of `kind` goes from what you own to what you owe, or back,
     * an account that has a balance needs a new one, and those typed before go.
     */
    'money.account.save': z.strictObject({
      id: id.optional(),
      name: z
        .string()
        .trim()
        .min(1, 'Give the account a name.')
        .max(MONEY_LIMITS.nameChars, tooLong('An account name', MONEY_LIMITS.nameChars)),
      kind: z.enum(['checking', 'savings', 'card', 'cash', 'loan', 'property', 'investment']),
      currency: z
        .string()
        .regex(/^[A-Z]{3}$/, 'A currency is three capital letters, like USD.')
        .optional(),
      balance: z.strictObject({ cents, on: balanceDay }).optional(),
    }),
    'money.account.remove': z.strictObject({ id }),
    'money.balance': z.strictObject({ accountId: id, cents, on: balanceDay }),
    /** The limit for a month; null removes it. */
    'money.budget': z.strictObject({ category, cents: notNegative.nullable() }),
    /**
     * Adds a holding, or changes the one with `id`. `symbol` can be a name. `units` is a decimal number as text. A fund
     * without a ticker has `fund` in its place (1.37), and `symbol` is what it follows. It is no union of the two, since
     * that would lose the sentences written for the owner.
     */
    'money.holding.save': z
      .strictObject({
        id: id.optional(),
        accountId: id,
        symbol: typed('A symbol', MONEY_LIMITS.nameChars),
        units: typed('An amount', MONEY_LIMITS.unitsChars).optional(),
        costCents: notNegative,
        fund: fund.optional(),
      })
      .refine((p) => (p.units === undefined) !== (p.fund === undefined), 'must have either units or fund'),
    'money.holding.remove': z.strictObject({ id }),
    'money.rules': z.strictObject({}),
    'money.rule.remove': z.strictObject({ id }),
    /**
     * A part of a statement's text, numbered from 1, under a name that the page makes up for the file. The parts come
     * in any order.
     */
    'money.upload': z
      .strictObject({
        upload,
        part: z.number().int().min(1),
        parts: z.number().int().min(1).max(UPLOAD_LIMITS.parts),
        text: z
          .string()
          .refine(
            (text) => new TextEncoder().encode(text).byteLength <= UPLOAD_LIMITS.partBytes,
            `A part of a statement can be at most ${UPLOAD_LIMITS.partBytes / 1024} KiB.`,
          ),
      })
      .refine((p) => p.part <= p.parts, 'part must be one of the parts'),
    'money.preview': statement,
    'money.import': statement,
    'money.imports': z.strictObject({}),
    'money.undo': z.strictObject({ importId: id }),
    'money.suggest': z.strictObject({}),
    /** The widgets in their order; one that is left out is not shown. */
    'money.layout': z.strictObject({
      layout: z
        .array(
          z.strictObject({
            id: z.enum(DEFAULT_LAYOUT.map((widget) => widget.id)),
            columns: z.literal([1, 2, 4]),
          }),
        )
        .max(DEFAULT_LAYOUT.length),
    }),
  };
}

/**
 * The Extensions page's methods (1.12, hub only). extensions.list and extensions.get (a skill) are for any client;
 * the rest, and extensions.get of a server (its env and headers can hold literal secrets), only for the operator
 * (the desktop app): src/engine/data.ts refuses them for anyone else. These bound sizes; the engine checks names,
 * origins and definitions against what is on disk, and never takes a path from a client.
 */
function extensionMethodSchemas() {
  /** An env or headers table: at most 64 text values. */
  const textTable = withoutReservedNames.pipe(
    z
      .record(z.string().min(1).max(256), typed('A value', 8192))
      .refine((t) => Object.keys(t).length <= 64, 'may hold at most 64 entries'),
  );
  const skillName = typed("A skill's name", 64).min(1);
  const serverName = typed("A server's name", 64).min(1);
  return {
    /** The page model; with a followed conversation's id, its project's skills too. */
    'extensions.list': z.strictObject({ sessionId: sessionId.optional() }),
    /** One skill's text (by origin and name), or one config.toml server's whole definition (operator). */
    'extensions.get': z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('skill'),
        origin: z.string().min(1).max(300),
        name: skillName,
        sessionId: sessionId.optional(),
      }),
      z.strictObject({ kind: z.literal('server'), name: serverName }),
    ]),
    'extensions.skill.save': z.strictObject({
      name: skillName,
      description: typed('A description', 1000),
      body: typed("A skill's instructions", 262_144),
      create: z.boolean(),
    }),
    'extensions.skill.delete': z.strictObject({ name: skillName }),
    'extensions.mcp.save': z.strictObject({
      name: serverName,
      create: z.boolean(),
      command: typed('A command', 4096).optional(),
      args: z.array(typed('An argument', 4096)).max(100).optional(),
      env: textTable.optional(),
      inheritEnv: z.boolean().optional(),
      url: typed('A URL', 4096).optional(),
      headers: textTable.optional(),
      cwd: typed('A working folder', 4096).optional(),
      /** Without it, an edit leaves the server switched off or on as it is. */
      enabled: z.boolean().optional(),
      trust: z.boolean().optional(),
      startup_timeout: z.number().max(MAX_STARTUP_TIMEOUT_S).optional(),
    }),
    'extensions.mcp.remove': z.strictObject({ name: serverName }),
    /** A skill's id is `<origin>/<name>`, a server's its name, a plugin's `<name>@<marketplace>`. */
    'extensions.enable': z.strictObject({
      kind: z.enum(['skill', 'server', 'plugin']),
      id: z.string().min(1).max(400),
      enabled: z.boolean(),
    }),
    /** Restart servers: re-read the config and bring the running servers in line. */
    'extensions.restart': z.strictObject({}),
  };
}

/**
 * The 3D viewer's methods (1.4, hub only). A client may call them only for a conversation it follows (the hub checks),
 * and the engine checks every piece name against the open part before the scene changes, so these schemas bound only
 * the sizes. viewer.mesh is answered with a reply and then one binary message to that client alone.
 */
function viewerMethodSchemas() {
  /** A piece name as a viewer sends it (`f12`); checked against the part by the engine, so only its length is here. */
  const piece = z.string().min(1).max(16);
  return {
    'viewer.mesh': z.strictObject({ sessionId }),
    /** The answer to a viewer.snapshot.requested: the picture and what it shows, or the viewer's error. */
    'viewer.snapshot': z.strictObject({
      sessionId,
      snapshotId: z.string().min(1).max(64),
      /** Base64 PNG; the engine checks it is one before the model sees it. */
      png: z.string().optional(),
      visible: z.array(z.strictObject({ name: piece, share: z.number().min(0).max(1) })).max(400),
      hiddenFlags: z.array(z.number().int().positive()).max(200),
      error: z.string().max(300).optional(),
    }),
    /** The owner's camera after a hand move, so the next snapshot is the view on screen. */
    'viewer.camera': z.strictObject({ sessionId, camera: cameraSchema }),
    /** The owner's clip from the pane's controls (null: off), so a snapshot shows the cut on the owner's screen. */
    'viewer.clip': z.strictObject({ sessionId, clip: clipSchema.nullable() }),
    'viewer.select': z.strictObject({ sessionId, selection: z.array(piece).max(200) }),
    /** target and text add a flag; id and text change one; id and remove take one off. */
    'viewer.flag': z.strictObject({
      sessionId,
      id: z.number().int().positive().optional(),
      target: piece.optional(),
      text: z.string().max(MAX_FLAG_TEXT).optional(),
      remove: z.boolean().optional(),
    }),
  };
}

/**
 * The Mockups pane's methods (1.9, capability `mockups`, hub only). A client may call them only for a conversation it
 * follows (the hub checks), and the engine checks every set and letter against the store before anything changes, so
 * these schemas bound only the sizes. Each is the owner's own button in the pane: nothing a mockup's frame says can
 * reach one without the owner pressing it, and a point's tag, text and path are words the mockup page reported.
 */
function mockupMethodSchemas() {
  const set = z.string().min(1).max(MAX_SET_NAME);
  const letter = z.enum(LETTERS);
  return {
    /** A version's page and width, for the pane to draw; answered with one reply (256 KiB at most fits a frame). */
    'mockup.html': z.strictObject({ sessionId, set, letter }),
    /** The answer to a mockup.picture.requested: the picture and the outline, or the pane's error. */
    'mockup.picture': z.strictObject({
      sessionId,
      pictureId: z.string().min(1).max(64),
      /** Base64 PNG; the engine checks it is one before the model sees it. */
      png: z.string().max(MAX_PICTURE_CHARS).optional(),
      /**
       * The page's height as the pane measured it, in CSS px; with a png, the engine requires the PNG to be exactly
       * the size the shell draws for that height, and takes whether the page was cut from it.
       */
      contentHeight: z.number().int().min(1).max(MAX_CONTENT_HEIGHT).optional(),
      outline: z.string().max(MAX_OUTLINE_CHARS),
      error: z.string().max(300).optional(),
    }),
    /** The owner opened a version in the pane. */
    'mockup.open': z.strictObject({ sessionId, set, letter }),
    /** The owner pressed Use this. */
    'mockup.pick': z.strictObject({ sessionId, set, letter }),
    /** The owner pointed at an element, as the mockup page described it. */
    'mockup.point': z.strictObject({
      sessionId,
      set,
      letter,
      tag: z.string().max(MAX_TAG),
      text: z.string().max(MAX_POINTED_TEXT),
      path: z.string().max(MAX_POINTED_PATH),
    }),
    /** The owner kept a version as a file at `path` in the session's folder; overwrite only after they confirmed. */
    'mockup.keep': z.strictObject({
      sessionId,
      set,
      letter,
      path: z.string().min(1).max(500),
      overwrite: z.boolean().optional(),
    }),
  };
}

/**
 * Speech in and out (1.5, capability `voice`, hub only). A clip is recorded on the owner's device and sent as a
 * 16 kHz mono 16-bit WAV in base64 pieces: start names it, each append carries the next bytes (≤ VOICE_LIMITS.chunkChars
 * characters, so a request stays well inside one frame), finish answers with the words, cancel drops it. The whole
 * clip is at most VOICE_LIMITS.maxSeconds of audio; the engine refuses more. A streamed clip's header cannot know
 * its length, so its RIFF and data sizes are 0xFFFFFFFF and the engine takes the length from the bytes it got.
 * synthesize makes one chunk of speech (≤ VOICE_LIMITS.speechChars characters, one sentence or so) and answers
 * `{ wav }`, base64 of a 24 kHz mono 16-bit WAV; the client asks for the next chunk while one plays.
 */
function voiceMethodSchemas() {
  const clipId = z.string().min(1).max(64);
  return {
    'voice.transcribe.start': z.strictObject({}),
    'voice.transcribe.append': z.strictObject({
      clipId,
      data: z
        .string()
        .min(1)
        .max(VOICE_LIMITS.chunkChars)
        .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'must be base64'),
    }),
    'voice.transcribe.finish': z.strictObject({ clipId }),
    'voice.transcribe.cancel': z.strictObject({ clipId }),
    'voice.synthesize': z.strictObject({ text: z.string().trim().min(1).max(VOICE_LIMITS.speechChars) }),
  };
}

/** Every name of a union, as the schema of it. A name that is missing, or one too many, fails `tsc`. */
function oneOf<T extends string>(names: Record<T, true>) {
  return z.enum(Object.keys(names) as [T, ...T[]]);
}

/**
 * What the owner does about the assistant that works by itself (1.33, hub only): the Assistant page, its cards and its
 * setup. src/engine/assistant.ts says who may ask for which, by the connection: `allow`, `renew`, `permission`,
 * `setUp`, `mailSetup`, `phone` and the `fromNowOn` of an answer are the desktop app's alone, and are refused for
 * anyone else. So is what has quail speak more or a model read a mail (1.40): `nudge.draft`, `want.add`, a `sooner`, a
 * wish kept for longer, and the end of a word that keeps something quiet.
 *
 * `said` is what the owner read before they agreed to it, as the page had it: the engine compares it with what it would
 * be now, and with another text nothing is allowed and the reply has the one to read (`MethodResults`).
 */
function assistantMethodSchemas() {
  const id = z.number().int().positive();
  /** By the engine's clock (AssistantView.now), in milliseconds since 1970. */
  const time = z.number().int().positive();
  const said = z.string().max(20_000).optional();
  const passkey = z.string().min(1).max(400);
  const server = typed('A mail server', 300).optional();
  const source = oneOf<SourceName>({
    ...{ calendar: true, reminders: true, mail: true, messages: true, contacts: true, apps: true, screen: true },
    ...{ weather: true, pages: true, schedules: true, quail: true },
  });
  const permission = oneOf<PermissionName>({
    ...{ fullDisk: true, calendar: true, reminders: true, contacts: true, screen: true },
    ...{ accessibility: true, inputMonitoring: true, microphone: true, callAudio: true },
  });
  return {
    /** All of the page. */
    'assistant.get': z.strictObject({}),
    /**
     * What quail did, the newest first, RECEIPTS_AT_ONCE at a time: those before the one with the id `before`, those
     * that hold the words of `find`, or the very ones that `ids` names.
     */
    'assistant.receipts': z.strictObject({
      before: id.optional(),
      find: typed('What to look for', 200).optional(),
      ids: z.array(id).max(RECEIPTS_AT_ONCE).optional(),
    }),
    /**
     * A yes or a no to one card. `digest` is the card's: what the owner read is what is done, or nothing is. `why` is
     * the reason it asks, as the card had it. `edit` has the fields they changed. `fromNowOn` gives the standing yes
     * too, whose sentence is `said`.
     */
    'assistant.answer': z.strictObject({
      id,
      digest: z.string().min(1).max(128),
      answer: z.enum(['yes', 'no']),
      why: z.string().max(20_000).optional(),
      edit: withoutReservedNames.pipe(z.record(z.string().min(1).max(200), z.unknown())).optional(),
      fromNowOn: z.boolean().optional(),
      said,
    }),
    /** The owner's answer to a question a run asked. The engine says how long it may be. */
    'assistant.reply': z.strictObject({ question: id, answer: z.string() }),
    /** Stops one that waits for its time, or undoes one that is done. */
    'assistant.takeBack': z.strictObject({ id }),
    'assistant.sendNow': z.strictObject({ id }),
    /** For one of which quail can't tell: what the owner found when they looked. */
    'assistant.settle': z.strictObject({ id, happened: z.boolean() }),
    /** A new card for one that wasn't done. */
    'assistant.again': z.strictObject({ id }),
    /** Quail shouldn't have done this by itself: it asks again from now on. */
    'assistant.wrong': z.strictObject({ id }),
    'assistant.pause': z.strictObject({ until: time.optional() }),
    'assistant.resume': z.strictObject({}),
    /** Puts away the offer to stop asking, for 30 days or for good. */
    'assistant.notNow': z.strictObject({ effect: id, forGood: z.boolean().optional() }),
    /** Gives a standing yes: what an offer says, one that has ended once more, or one of the starters. */
    'assistant.allow': z.union(
      [
        z.strictObject({ effect: id, said }),
        z.strictObject({ grant: id, said }),
        z.strictObject({ starter: z.string().min(1).max(100), place: z.string().max(500).optional(), said }),
      ],
      { error: 'must name one effect, one grant or one starter' },
    ),
    'assistant.renew': z.strictObject({ grant: id }),
    'assistant.end': z.strictObject({ grant: id }),
    /**
     * The owner was asked about a standing yes whose acts they often take back, and wants it to go on (1.34). It gives
     * nothing new: only what they take back after it counts towards asking again.
     */
    'assistant.goOn': z.strictObject({ grant: id }),
    /** Looks at a source again now. */
    'assistant.refresh': z.strictObject({ source }),
    /** Has macOS ask the owner for a permission, or opens its settings where it asks no more. */
    'assistant.permission': z.strictObject({ name: permission }),
    /** One answer of setup. Where the owner leaves from and how they travel come together or not at all. */
    'assistant.setUp': z
      .strictObject({
        outcome: oneOf<Outcome['name']>({ day: true, mail: true }),
        choice: z.enum(['yes', 'here', 'no']),
        from: typed('An address', 500).optional(),
        by: z.enum(['car', 'bike', 'foot']).optional(),
        said,
      })
      .refine(({ from, by }) => (from === undefined) === (by === undefined), 'must have both from and by, or neither'),
    /** Signs in to the owner's mail account and saves it on this Mac. The password is in no log and no reply. */
    'assistant.mailSetup': z.strictObject({
      address: typed('An address', 320),
      password: typed('A password', 1000),
      user: typed('A user name', 320).optional(),
      imap: server,
      smtp: server,
    }),
    /** What the owner pressed on something quail said (1.40). `opened` is only noted. */
    'assistant.nudge.react': z.strictObject({
      id,
      reaction: z.enum(['opened', 'done', 'later', 'quiet', 'sooner']),
    }),
    /** Has quail draft an answer for it, which then waits on a card. */
    'assistant.nudge.draft': z.strictObject({ id }),
    /**
     * Watches the mail for what the owner typed. Without `ok` nothing is stored: the reply says what quail would watch
     * for. With it come back what was understood and `said`, the lines the owner read.
     */
    'assistant.want.add': z.union(
      [
        z.strictObject({ words: z.string().min(1).max(1000) }),
        z.strictObject({
          ...{ words: z.string().min(1).max(1000), ok: z.literal(true) },
          ...{ who: z.string().max(100).optional(), when: z.enum(['at_once', 'soon', 'summary']) },
          ...{ every: z.boolean().optional(), by: z.string().max(10).optional(), said },
        }),
      ],
      { error: 'must have the words alone, or with ok what was understood' },
    ),
    /** Stops watching, or with `keep` goes on for longer. */
    'assistant.want.end': z.strictObject({ id, keep: z.literal(true).optional() }),
    /** How loud what is like a nudge may be, or an address whose mail quail reads no more. */
    'assistant.tone.set': z.union(
      [
        z.strictObject({
          ...{ nudge: id, for: z.enum(['person', 'anyone']), say: z.enum(['digest', 'never', 'sooner']) },
        }),
        z.strictObject({ address: typed('An address', 320), say: z.literal('unread') }),
      ],
      { error: 'must name a nudge and how loud, or an address that is not to be read' },
    ),
    'assistant.tone.end': z.strictObject({ id }),
    /** The last summary, or the last before the one with the id `before`. It counts as read from then on. */
    'assistant.digest': z.strictObject({ before: id.optional() }),
    /** Which of the owner's passkeys may answer a card through the doorbell, by the passkey's id. */
    'assistant.phone': z.union([z.strictObject({ believe: passkey }), z.strictObject({ forget: passkey })], {
      error: 'must have one passkey to believe or to forget',
    }),
  };
}

/**
 * Pictures drawn on this Mac (1.35, hub only): the Pictures page. All of them are for the desktop app's own windows and
 * are refused for anyone else, by the connection.
 */
function picturesMethodSchemas() {
  const id = pictureId;
  const { promptChars, imageChars } = PICTURE_LIMITS;
  return {
    /** The library, the jobs and what is missing for drawing. */
    'pictures.list': z.strictObject({}),
    /** Puts a picture in the line. `from` is the one to edit: one of the library, or its bytes in base64. */
    'pictures.draw': z.strictObject({
      prompt: typed('What to draw', promptChars).min(1, 'Say what to draw.'),
      shape: pictureShape,
      quality: pictureQuality,
      megapixels: pictureMegapixels.optional(),
      from: z
        .union(
          [
            z.strictObject({ picture: id }),
            z.strictObject({
              image: z
                .string()
                .max(imageChars)
                .regex(/^[A-Za-z0-9+/]+={0,2}$/),
            }),
          ],
          { error: 'must name one picture of the library, or have one small enough for a frame in base64' },
        )
        .optional(),
    }),
    /** The same words, source and size with a new seed. */
    'pictures.again': z.strictObject({ id }),
    'pictures.stop': z.strictObject({ jobId: z.string().min(1).max(64) }),
    /** Deletes it for good. */
    'pictures.remove': z.strictObject({ id }),
    /** Answered as image.read is: a reply, and then one binary message to that client alone. */
    'pictures.read': z.strictObject({ id, which: z.enum(['full', 'thumb']) }),
  };
}

/** The method names a request may carry. */
export type Method = keyof typeof methodSchemas;

export const METHODS = Object.keys(methodSchemas) as Method[];
