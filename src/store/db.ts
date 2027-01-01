import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, realpathSync, renameSync } from 'node:fs';
import { uptime } from 'node:os';
import { dirname } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Message } from 'ollama';
import type { PinnedFacts } from '../agent/compaction';
import { asEggLook, type EggLook } from '../art/egglook';
import { rankActions } from '../interaction/actionsearch';
import { DESCRIPTION_READ_CHARS, describeConversation } from '../interaction/describe';
import { searchableText, searchableToolText } from '../interaction/strip';
import type { MockupStore } from '../mockup/store';
import type { Scene } from '../model3d/scene';
import { dbPath } from '../paths';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from '../privatefs';
import { alive } from '../util/alive';
import { displayText, splitsPair } from '../util/text';
import { ASSISTANT_SCHEMA, FROZE_ALL } from './assistant-schema';
import { IMAGES_SCHEMA, restoreImages, saveImages, withoutImages } from './images';
import { literally, matchedPart, patternsFor, type SoughtForm, searchedWords, writtenForms } from './match';
import * as journal from './memory';
import { INITIATIVE_SCHEMA } from './nudges-schema';
import { allowReclaim, reclaimSoon } from './reclaim';

// node:sqlite prints an ExperimentalWarning on some Node versions; keep the TUI clean.
const emit = process.emitWarning;
process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
  const text = typeof w === 'string' ? w : w?.message;
  if (/SQLite/i.test(text ?? '')) return;
  return (emit as (...a: unknown[]) => void).call(process, w, ...rest);
}) as typeof process.emitWarning;
const { DatabaseSync } = await import('node:sqlite');
type DB = InstanceType<typeof DatabaseSync>;

let db: DB | undefined;

/**
 * How long to wait for another quail process's write to finish before giving up with "database is locked".
 * node:sqlite waits not at all by default, so two sessions started together could crash each other.
 */
const BUSY_TIMEOUT_MS = 5000;

/**
 * How long to wait for it while opening: the other process may be the first of a new version, which brings every row
 * up to date in one transaction (5 s for a database of 512 MB).
 */
const OPEN_TIMEOUT_MS = 30_000;

/** Whether the last open waited all of it in vain: the next one waits no longer than any write does. */
let waitedToOpen = false;

/** Another process held the database for longer than an open waits. Its message is ready to show. */
export class LockedDatabase extends Error {
  constructor(cause: unknown) {
    super(
      "quail's database is locked: another quail may still be updating it. Wait a minute, then start quail again. If it stays locked, close every other quail window first.",
      { cause },
    );
    this.name = 'LockedDatabase';
  }
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, mode TEXT NOT NULL, model TEXT NOT NULL, title TEXT,
    cwd TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
    messages TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, content='memories', content_rowid='id');
  CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text); END;
  CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
  CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(text, content='notes', content_rowid='id');
  CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
    INSERT INTO notes_fts(rowid, text) VALUES (new.id, new.text); END;
  CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
    INSERT INTO notes_fts(notes_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
  CREATE TABLE IF NOT EXISTS todos (
    id INTEGER PRIMARY KEY, text TEXT NOT NULL, due TEXT, done INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS deleted_todos (id INTEGER PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, timing TEXT NOT NULL, prompt TEXT NOT NULL, created INTEGER NOT NULL,
    started INTEGER, ended INTEGER, failure TEXT, session TEXT
  );
  CREATE TABLE IF NOT EXISTS deleted_schedules (id INTEGER PRIMARY KEY);
  CREATE TRIGGER IF NOT EXISTS schedules_ad AFTER DELETE ON schedules BEGIN
    INSERT OR IGNORE INTO deleted_schedules(id) VALUES (old.id); END;
  CREATE TRIGGER IF NOT EXISTS todos_ad AFTER DELETE ON todos BEGIN
    INSERT OR IGNORE INTO deleted_todos(id) VALUES (old.id); END;
`;

/** A conversation that something was said in, also when compaction left only its summary. */
const SAID = "(messages <> '[]' OR summary IS NOT NULL)";

/**
 * A conversation of the owner's, and not one that quail had with itself in the background (docs/superpowers/specs/
 * 2026-12-27-assistant/01-core.md, 9.2). In every query that finds conversations for them: lists, search, `quail -c`.
 * What such a run read may be a stranger's mail, so it isn't shown among what they said.
 */
const OWNERS = 'purpose IS NULL';

/**
 * The owner's conversations by when they went on: of each mode, of all, and of a folder, for its card on the Projects
 * page (sessionsIn) and the newest of them for `quail -c`. The mode is in the last so that lastUseIn reads the index
 * alone. They hold no other conversation, so that a list, a count and lastUseIn need no look at the rows to leave those
 * out.
 */
const OWNERS_INDEXES = `
  CREATE INDEX IF NOT EXISTS sessions_mode_owners ON sessions(mode, updated DESC) WHERE ${OWNERS};
  CREATE INDEX IF NOT EXISTS sessions_updated_owners ON sessions(updated DESC) WHERE ${OWNERS};
  CREATE INDEX IF NOT EXISTS sessions_cwd_owners ON sessions(cwd, updated DESC, mode) WHERE ${OWNERS};
  DROP INDEX IF EXISTS sessions_updated;
  DROP INDEX IF EXISTS sessions_cwd;
`;

/** Gives a row that has none a `uid` and a `rev` (SavedAt). */
const NAMED = 'uid = coalesce(uid, lower(hex(randomblob(16)))), rev = coalesce(rev, lower(hex(randomblob(16))))';

/**
 * Add a column unless it exists. Another quail process can add it between the check and the ALTER, so SQLite's
 * "duplicate column name" counts as success.
 */
export function addColumn(handle: DB, table: string, column: string, type: string): void {
  const cols = (handle.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  if (cols.includes(column)) return;
  try {
    handle.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch (e) {
    if (!/duplicate column name/i.test((e as Error).message)) throw e;
  }
}

/** SQLite's code for "another process holds the lock"; extended codes carry it in the low byte. */
const SQLITE_BUSY = 5;

/**
 * Turn on the write-ahead log. For a file that doesn't have one yet SQLite ignores the handle's busy timeout and
 * answers "locked" at once, so several quails started on a new database failed (#380). It is tried again here until
 * `busyMs` have passed.
 */
export function turnOnWal(handle: DB, busyMs: number): void {
  const giveUp = Date.now() + busyMs;
  while (true) {
    try {
      handle.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (e) {
      const busy = ((e as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY;
      if (!busy || Date.now() >= giveUp) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); // a 10 ms pause
    }
  }
}

/** Create the tables and run the migrations in one write transaction, so a second process sees all or nothing. */
function initSchema(handle: DB): void {
  handle.exec('BEGIN IMMEDIATE');
  try {
    handle.exec(SCHEMA);
    handle.exec(IMAGES_SCHEMA);
    if (handle.prepare(FROZE_ALL).get()) handle.exec('DROP TRIGGER effects_frozen');
    handle.exec(ASSISTANT_SCHEMA);
    handle.exec(INITIATIVE_SCHEMA);
    // The words that a word about how loud something is took the place of; NULL for none, and for rows from before.
    addColumn(handle, 'tones', 'replaced', 'TEXT');
    addColumn(handle, 'memories', 'embedding', 'BLOB');
    // The egress guard's taint; NULL for sessions saved before it was kept.
    addColumn(handle, 'sessions', 'egress', 'TEXT');
    // Compaction's pinned facts (JSON) and the summary rendered from them; NULL for sessions saved before they were kept.
    addColumn(handle, 'sessions', 'pinned', 'TEXT');
    addColumn(handle, 'sessions', 'summary', 'TEXT');
    // The session's /rewind checkpoints (JSON), so a resumed conversation can still rewind its earlier turns (#42).
    addColumn(handle, 'sessions', 'checkpoints', 'TEXT');
    // What compaction took from the front (JSON CompactedCount), so a resumed conversation's positions match its
    // checkpoints (#211); NULL for sessions saved before it was kept.
    addColumn(handle, 'sessions', 'compacted', 'TEXT');
    // The 3D viewer's scene (JSON, checked against sceneSchema when it is read back); NULL when no part was open.
    addColumn(handle, 'sessions', 'view3d', 'TEXT');
    // The mockups (JSON, checked against mockupStoreSchema when it is read back); NULL when there were never any.
    addColumn(handle, 'sessions', 'mockups', 'TEXT');
    // Where the conversation holds a call written as text that didn't run (Session.textHeldBack); NULL or '' for none.
    addColumn(handle, 'sessions', 'text_held_back', 'TEXT');
    // Messages queued behind a turn and not sent yet (JSON, checked by savedQueue in src/engine/input.ts when it is read
    // back); NULL when none wait.
    addColumn(handle, 'sessions', 'queued', 'TEXT');
    // As sessions_pinned below: only the rows with something queued. It holds how many, so queuedCounts reads neither
    // the conversations nor the pictures that wait in them.
    handle.exec(`CREATE INDEX IF NOT EXISTS sessions_queued ON sessions(id, ${QUEUED_COUNT}) WHERE queued IS NOT NULL`);
    // Which conversation the row is, and which state of its words it holds (see SavedAt); rows from before get them here.
    for (const column of ['uid', 'rev']) addColumn(handle, 'sessions', column, 'TEXT');
    // Both in one pass: a pass rewrites every row, messages and all.
    handle.exec(`UPDATE sessions SET ${NAMED} WHERE uid IS NULL OR rev IS NULL`);
    handle.exec('CREATE UNIQUE INDEX IF NOT EXISTS sessions_uid ON sessions(uid)');
    // The conversations whose every message was cut, by their uid: their row went, but nobody deleted them.
    handle.exec('CREATE TABLE IF NOT EXISTS emptied_sessions (uid TEXT PRIMARY KEY)');
    // The messages that waited in a saved conversation, by its uid, once an engine took them (claimMessage).
    handle.exec('CREATE TABLE IF NOT EXISTS claimed_messages (uid TEXT, id TEXT, PRIMARY KEY (uid, id))');
    // The messages taken out of a queue to be sent, until the conversation holds them (noteSending).
    handle.exec(
      `CREATE TABLE IF NOT EXISTS sending_messages (uid TEXT, id TEXT, message TEXT NOT NULL, sender TEXT NOT NULL,
       pid INTEGER NOT NULL, since INTEGER NOT NULL, PRIMARY KEY (uid, id))`,
    );
    returnUnsent(handle);
    // Which conversation (uid) each running engine has open (noteOpen), and the process it is in.
    handle.exec(
      'CREATE TABLE IF NOT EXISTS open_conversations (engine TEXT PRIMARY KEY, uid TEXT NOT NULL, pid INTEGER NOT NULL)',
    );
    forgetStoppedEngines(handle);
    // The size of the conversation as the model's server last counted it (Session.lastPromptTokens); NULL or 0: unknown.
    addColumn(handle, 'sessions', 'prompt_tokens', 'INTEGER');
    // What /web set in the conversation (Session.webChoice); NULL when it follows the config.
    addColumn(handle, 'sessions', 'grounding', 'TEXT');
    // Whether the conversation read the owner's money records (Session.holdsMoney); NULL when it did not.
    addColumn(handle, 'sessions', 'holds_money', 'TEXT');
    // When the owner pinned the conversation to the top of the pages' lists (ms since the epoch), NULL when it is not
    // pinned. Not `pinned`, which holds compaction's pinned facts. The partial index holds only the pinned rows, so
    // finding them never reads a conversation's messages, which this column is stored after.
    addColumn(handle, 'sessions', 'pinned_at', 'INTEGER');
    handle.exec('CREATE INDEX IF NOT EXISTS sessions_pinned ON sessions(pinned_at) WHERE pinned_at IS NOT NULL');
    // When a turn ended in the conversation that no page has shown since (ms since the epoch), NULL when there is none.
    // Indexed as the pin is, and for the same reason.
    addColumn(handle, 'sessions', 'unseen_at', 'INTEGER');
    handle.exec('CREATE INDEX IF NOT EXISTS sessions_unseen ON sessions(unseen_at) WHERE unseen_at IS NOT NULL');
    // Whose words the conversation holds and what private things it read (JSON, read by labelInChat in
    // src/autonomy/label.ts; NULL for rows from before). And what a background run made it for (Purpose); NULL for a
    // chat.
    addColumn(handle, 'sessions', 'label', 'TEXT');
    addColumn(handle, 'sessions', 'purpose', 'TEXT');
    handle.exec(OWNERS_INDEXES);
    // Whose words a to-do holds (as above), and the row of `effects` that added it. NULL for rows from before: nobody
    // knows who wrote those.
    addColumn(handle, 'todos', 'label', 'TEXT');
    addColumn(handle, 'todos', 'effect', 'INTEGER');
    // The clones pinned to the top of quail web's Projects page, and when (ms since the epoch).
    handle.exec('CREATE TABLE IF NOT EXISTS pinned_projects (name TEXT PRIMARY KEY, pinned_at INTEGER NOT NULL)');
    // The eggs their owner chose for clones on that page, each an EggLook as JSON.
    handle.exec('CREATE TABLE IF NOT EXISTS project_eggs (name TEXT PRIMARY KEY, look TEXT NOT NULL)');
    // quail web's push subscriptions, one a phone or browser, with the sign-in that made it (src/web/push.ts); the row
    // whose endpoint is `vapid` holds the server's own key pair. Empty on the Mac. The doorbell's cards are never here.
    handle.exec(
      `CREATE TABLE IF NOT EXISTS web_push (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
       sign_in TEXT NOT NULL, made INTEGER NOT NULL, ok INTEGER)`,
    );
    // Kinds, sources, soft deletes and the memory journal (src/store/memory.ts); adopts rows from before it.
    journal.migrateMemorySchema(handle, addColumn);
    handle.exec('COMMIT');
  } catch (e) {
    if (handle.isTransaction) handle.exec('ROLLBACK');
    throw e;
  }
}

/**
 * How many messages a row's `queued` holds; none when the text is damaged. The index sessions_queued holds this very
 * expression, and answers a query only when it is written the same way.
 */
const QUEUED_COUNT = 'CASE WHEN json_valid(queued) THEN json_array_length(queued) ELSE 0 END';

/**
 * The shared database handle, opened and initialised on first use. The handle is kept only once its schema is in
 * place: a failed open (another process held the lock too long) is closed, and the next call tries again. A
 * file SQLite says is not a database, or is malformed, is set aside as `quail.db.corrupt-<time>` (with its -wal and
 * -shm) and a fresh one is made, so a damaged file costs its contents but never every later session; takeDbRecovery
 * holds the notice. Writes use WAL with synchronous=FULL, SQLite's default: each commit is synced, so a crash loses none.
 * A power cut can lose the last ones, which macOS may still hold in the drive's own cache, and never corrupts the file.
 * `busyMs` replaces both waits for another process's lock, for a test.
 */
export function getDb(path = dbPath(), busyMs?: number): DB {
  if (db) return db;
  if (path !== ':memory:') {
    // SQLite creates the database 0644 but gives the -wal and -shm files the database's own mode, so creating it
    // 0600 first keeps all three private.
    ensurePrivateDir(dirname(path));
    closeSync(openSync(path, 'a', PRIVATE_FILE_MODE));
  }
  try {
    db = openWithSchema(path, busyMs);
  } catch (e) {
    if (path === ':memory:' || !isCorrupt(e)) throw e;
    const backup = setAside(path);
    closeSync(openSync(path, 'a', PRIVATE_FILE_MODE));
    db = openWithSchema(path, busyMs);
    recovery = `quail's database was damaged (${(e as Error).message}), so it was moved to ${backup} and a new one started. Saved sessions, memories, notes and todos from before are in that file, not in quail.`;
  }
  return db;
}

/** The notice for a database getDb set aside, once; undefined when nothing was recovered. */
let recovery: string | undefined;

/** The notice that getDb replaced a damaged database (see getDb), once; it opens the database first if needed. */
export function takeDbRecovery(): string | undefined {
  try {
    getDb();
  } catch {}
  const r = recovery;
  recovery = undefined;
  return r;
}

function openWithSchema(path: string, busyMs?: number): DB {
  const openMs = busyMs ?? (waitedToOpen ? BUSY_TIMEOUT_MS : OPEN_TIMEOUT_MS);
  const handle = new DatabaseSync(path, { timeout: openMs });
  try {
    // directOnly: only this process's own statements may call it, never a trigger or view stored in the file.
    handle.function(SEARCHABLE, { deterministic: true, directOnly: true }, searchableMessageText);
    handle.function(AROUND, { deterministic: true, directOnly: true }, textAroundWords);
    allowReclaim(handle); // before the log, whose first write settles it
    // What is deleted is overwritten too: a text message or a mail quail let go of can't be read from the file later.
    handle.exec('PRAGMA secure_delete = ON');
    turnOnWal(handle, openMs);
    initSchema(handle);
    handle.exec(`PRAGMA busy_timeout = ${busyMs ?? BUSY_TIMEOUT_MS}`);
    waitedToOpen = false;
  } catch (e) {
    handle.close();
    if (!/database is locked/i.test((e as Error).message)) throw e;
    waitedToOpen = true;
    throw new LockedDatabase(e);
  }
  reclaimSoon(handle);
  return handle;
}

/** SQLite's "not a database" and "malformed" errors, as opposed to a lock or a full disk. */
function isCorrupt(e: unknown): boolean {
  return /file is not a database|database disk image is malformed|SQLITE_(CORRUPT|NOTADB)/i.test(
    `${(e as { code?: string }).code ?? ''} ${(e as Error).message ?? ''}`,
  );
}

/**
 * Rename the database and its WAL files to `<path>.corrupt-<time>`; returns the new database path. Where `path` is a
 * link, that is the file it leads to, which has the WAL files beside it: the link stays, for the new database, and what
 * is set aside keeps a name that counts as private (ownPrivatePaths).
 */
function setAside(path: string): string {
  const file = lstatSync(path).isSymbolicLink() ? realpathSync(path) : path;
  const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  for (const suffix of ['-wal', '-shm']) if (existsSync(file + suffix)) renameSync(file + suffix, backup + suffix);
  renameSync(file, backup);
  return backup;
}

/**
 * Run `fn` against the database at `path` instead of this process's own, then put the own one back. The memory sync
 * tests run the cloud's routes in the same process as the Mac's store, each on its own file. `fn` must not await:
 * everything it does happens while the other database is in place.
 */
export function withDatabase<T>(path: string, fn: () => T): T {
  const own = db;
  db = undefined;
  try {
    getDb(path);
    return fn();
  } finally {
    (db as DB | undefined)?.close();
    db = own;
  }
}

/** Close the database, which also folds the write-ahead log back into it. getDb opens it again if needed. */
export function closeDb() {
  const open = db;
  db = undefined;
  open?.close();
}

/**
 * Turn free text into a forgiving FTS5 OR-query: '' when it has no word of two or more letters or digits. A word is
 * asked for in each form it may be stored in: SQLite's own words tell й from и with its mark after it.
 */
export function ftsQuery(q: string): string {
  const words =
    q
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  return words
    .flatMap(writtenForms)
    .map((w) => `"${w}"*`)
    .join(' OR ');
}

// ── sessions ────────────────────────────────────────────────────────────────

export interface SessionRow {
  id: string;
  mode: string;
  model: string;
  title: string | null;
  cwd: string;
  created: number;
  updated: number;
}

/** What is saved about a conversation besides its messages, a turn or not: each may change with nothing said. */
export interface SavedAbout {
  mode: string;
  model: string;
  /** Null leaves the name the row has. */
  title: string | null;
  /** The egress guard's taint ('' when it read nothing), restored on /resume (see src/agent/egress.ts). */
  egress: string;
  /** Session.holdsMoney. Only a yes is written: what was saved with one keeps it. */
  holdsMoney?: boolean;
  /** Whose words it has read and which private data, as LabelGuard.toSave wrote it; undefined leaves the saved one. */
  label?: string;
  /** Undefined leaves the saved ones: a session that takes no checkpoints keeps those of one that did. */
  checkpoints?: SavedCheckpoint[];
  /**
   * The 3D viewer's scene: undefined keeps the saved one (no part open yet, or a restore still running), null clears
   * it (a restore dropped it as unreadable or missing, and said so once).
   */
  view3d?: Scene | null;
  /** The mockups, saved the same way: undefined keeps them, null clears them (a restore dropped them as damaged). */
  mockups?: MockupStore | null;
  /** Where it holds a call written as text that didn't run (Session.textHeldBack); undefined clears it, as a yes does. */
  textHeldBack?: number;
  /** What /web set in the conversation (Session.webChoice); undefined, when it follows the config, keeps the saved one. */
  grounding?: WebChoice;
  /** What quail had the conversation with itself for (Purpose), '' in a chat of the owner's; undefined keeps the saved one. */
  purpose?: string;
}

const ABOUT = [
  'mode',
  'model',
  'title',
  'egress',
  'label',
  'checkpoints',
  'view3d',
  'mockups',
  'text_held_back',
  'grounding',
  'holds_money',
  'purpose',
] as const;

/** SavedAbout as the row's text; null leaves a column as it is. */
export type AboutColumns = Record<(typeof ABOUT)[number], string | null>;

export function aboutColumns(a: SavedAbout): AboutColumns {
  // '' clears a saved scene or store a restore dropped; readers take it for none.
  const json = (value: object | null | undefined) => (value ? JSON.stringify(value) : value === null ? '' : null);
  return {
    mode: a.mode,
    model: a.model,
    title: a.title,
    egress: a.egress,
    label: a.label ?? null,
    checkpoints: json(a.checkpoints),
    view3d: json(a.view3d),
    mockups: json(a.mockups),
    text_held_back: a.textHeldBack === undefined ? '' : String(a.textHeldBack),
    grounding: a.grounding ?? null,
    holds_money: a.holdsMoney ? '1' : null,
    purpose: a.purpose ?? null,
  };
}

/**
 * How a column of ABOUT takes the value bound to it. The row of a chat has no purpose at all, which OWNERS finds it by,
 * so there the '' that clears one is NULL.
 */
const written = (column: (typeof ABOUT)[number], value: string): string =>
  column === 'purpose' ? `NULLIF(${value}, '')` : value;

/** What was said, and what compaction carried forward of it (the pinned facts and the summary rendered from them). */
export interface SavedWords extends Pick<SavedKept, 'pinned' | 'summary' | 'compacted' | 'promptTokens'> {
  /** Their images are saved with them, in a table of their own (images.ts). */
  messages: Message[];
  /** The messages among them that waited until now: with this save they are no longer being sent (noteSending). */
  sent?: readonly Waited[];
}

/** A message (Input.id) that waited in the saved conversation `uid` (SavedAt). */
export interface Waited {
  uid: string;
  id: string;
}

/**
 * Where a process has a conversation open from, and how the saved row was when it last read or wrote it. The id alone
 * can't tell: /clear on a page moves the row to another id and gives its own to the next conversation.
 */
export interface SavedAt {
  id: string;
  /** Which conversation it is, for as long as it is saved and wherever its row goes. A second copy is another one. */
  uid: string;
  /** Which state of its words: every save of them gives the row a new one. */
  rev: string;
}

const wordsColumns = (w: SavedWords) => [
  JSON.stringify(w.messages.map(withoutImages)),
  w.pinned ? JSON.stringify(w.pinned) : null,
  w.summary || null,
  w.compacted ? JSON.stringify(w.compacted) : null,
  w.promptTokens ?? null,
];

/** In a transaction, as updateWords: messages that name images the table lacks would tell the owner they are gone. */
function insertRow(at: { id: string; cwd: string }, about: AboutColumns, words: SavedWords): SavedAt {
  const uid = randomUUID();
  const rev = randomUUID();
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO sessions
       (id, cwd, created, updated, uid, rev, ${ABOUT.join(', ')}, messages, pinned, summary, compacted, prompt_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ${ABOUT.map((c) => written(c, '?')).join(', ')}, ?, ?, ?, ?, ?)`,
    )
    .run(at.id, at.cwd, now, now, uid, rev, ...ABOUT.map((c) => about[c]), ...wordsColumns(words));
  saveImages(getDb(), at.id, words.messages);
  reclaimSoon(getDb()); // what was deleted before may wait for a save (reclaimSlice)
  return { id: at.id, uid, rev };
}

/** Updates a row's words, its revision and its date. In a transaction. */
function updateWords(id: string, words: SavedWords): string {
  const rev = randomUUID();
  getDb()
    .prepare(
      `UPDATE sessions SET messages = ?, pinned = ?, summary = ?, compacted = COALESCE(?, compacted), prompt_tokens = ?,
         rev = ?, updated = ? WHERE id = ?`,
    )
    .run(...wordsColumns(words), rev, Date.now(), id);
  saveImages(getDb(), id, words.messages);
  reclaimSoon(getDb()); // a rewind or a compaction takes messages and their images out
  return rev;
}

/** Updates what is saved about a conversation, and neither its revision nor its date. */
function updateAbout(id: string, about: AboutColumns): void {
  const kept = ABOUT.map((c) => `${c} = ${written(c, `COALESCE(?, ${c})`)}`);
  getDb()
    .prepare(`UPDATE sessions SET ${kept.join(', ')} WHERE id = ?`)
    .run(...ABOUT.map((c) => about[c]), id);
}

/**
 * Write a session over whatever is saved under its id. The mode is written too: /code and /chat move a conversation
 * between modes. It looks at nothing first, so a conversation someone may have open elsewhere is saved through
 * saveConversation, as Session does.
 */
export function saveSession(
  s: Omit<SessionRow, 'created' | 'updated'>,
  messages: Message[],
  egress = '',
  kept: SavedKept & Pick<SavedAbout, 'view3d' | 'mockups' | 'textHeldBack' | 'grounding'> = {},
): void {
  const { checkpoints, view3d, mockups, textHeldBack, grounding, ...rest } = kept;
  const { mode, model, title } = s;
  const about = aboutColumns({ mode, model, title, egress, checkpoints, view3d, mockups, textHeldBack, grounding });
  const words = { messages, ...rest };
  inTransaction(() => {
    if (!hasSession(s.id)) return void insertRow(s, about, words);
    updateAbout(s.id, about);
    updateWords(s.id, words);
  });
}

/**
 * How a saved conversation stands now: the id it is under, and whether its words changed since they were last seen; or
 * why it has no row, which someone deleted or left without a message (emptyConversation).
 */
export type Standing = { id: string; changed: boolean } | 'deleted' | 'emptied';

/** Looks a conversation up by its `uid`, wherever its row is now. */
export function standing({ uid, rev }: SavedAt): Standing {
  const row = getDb().prepare('SELECT id, rev FROM sessions WHERE uid = ?').get(uid) as
    | Pick<SavedAt, 'id' | 'rev'>
    | undefined;
  if (row) return { id: row.id, changed: row.rev !== rev };
  return getDb().prepare('SELECT 1 FROM emptied_sessions WHERE uid = ?').get(uid) ? 'emptied' : 'deleted';
}

/**
 * Save what was said since `seen`, unless someone else changed, deleted or emptied the conversation meanwhile, which is
 * then the answer and nothing is written: what to do about it is the caller's (src/agent/savedcopy.ts). The check and
 * the write are one transaction, so of two processes saving at once the second sees what the first wrote.
 */
export function saveConversation(
  seen: SavedAt,
  about: AboutColumns,
  words: SavedWords,
): SavedAt | 'changed' | 'deleted' | 'emptied' {
  return inTransaction(() => {
    const now = standing(seen);
    if (typeof now === 'string') return now;
    if (now.changed) return 'changed';
    updateAbout(now.id, about);
    const rev = updateWords(now.id, words);
    words.sent?.forEach(endSending);
    return { id: now.id, uid: seen.uid, rev };
  });
}

/** Save a conversation that has no row yet, under `at.id` or, when another one is saved there, under an id of its own. */
export function saveNewConversation(at: { id: string; cwd: string }, about: AboutColumns, words: SavedWords): SavedAt {
  return inTransaction(() => {
    words.sent?.forEach(endSending);
    return insertRow(hasSession(at.id) ? { ...at, id: randomUUID() } : at, about, words);
  });
}

/**
 * Save a model, a name or anything else that changed with nothing said. The row keeps its revision and its date: a
 * model picked in an old conversation doesn't make it new. One that changed elsewhere is left as it is.
 */
export function saveAbout(at: SavedAt, about: AboutColumns): void {
  inTransaction(() => {
    const now = standing(at);
    if (typeof now !== 'string' && !now.changed) updateAbout(now.id, about);
  });
}

/**
 * Every message of the conversation was cut, so its row goes, unless it changed elsewhere since `at`. That is noted: a
 * window that still has the words on screen may go on with them, which one that was deleted never does.
 */
export function emptyConversation(at: SavedAt): void {
  inTransaction(() => {
    const now = standing(at);
    if (typeof now === 'string' || now.changed) return;
    removeSession(now.id);
    getDb().prepare('INSERT INTO emptied_sessions (uid) VALUES (?)').run(at.uid);
  });
}

/**
 * Runs `work` in one write transaction: no other process writes between what it reads and what it writes. Within
 * another one it is part of that.
 */
export function inTransaction<T>(work: () => T): T {
  const handle = getDb();
  if (handle.isTransaction) return work();
  handle.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    handle.exec('COMMIT');
    return result;
  } catch (e) {
    if (handle.isTransaction) handle.exec('ROLLBACK');
    throw e;
  }
}

/**
 * Change the messages queued in the saved conversation `uid` (queueToSave in src/engine/input.ts writes them; null when
 * none wait). `change` gets what is there now, since another engine may have queued or sent one, and may be called
 * twice: with nothing to change nothing is written, so a busy database holds nobody up. Whether it is saved: nothing
 * there keeps nothing. A save of the conversation leaves the queue as it is, since a terminal knows nothing of it.
 * `also` writes something together with the change, and is not called when there is none.
 */
export function changeQueue(uid: string, change: (queued: string | null) => string | null, also?: () => void): boolean {
  if (unsent(getDb(), uid).length) inTransaction(() => returnUnsent(getDb(), uid));
  const find = getDb().prepare('SELECT queued FROM sessions WHERE uid = ?');
  const saved = () => find.get(uid) as { queued: string | null } | undefined;
  const before = saved();
  if (!before || change(before.queued) === before.queued) return before !== undefined;
  return inTransaction(() => {
    const now = saved();
    if (!now) return false;
    getDb().prepare('UPDATE sessions SET queued = ? WHERE uid = ?').run(change(now.queued), uid);
    also?.();
    return true;
  });
}

/**
 * Notes that an engine takes a message (Input.id) that waited in the conversation `uid`: each engine that has that one
 * open may list it still, and once the row is gone (changeQueue) nothing else tells it. Whether this one is the first.
 */
export function claimMessage(uid: string, id: string): boolean {
  return getDb().prepare('INSERT OR IGNORE INTO claimed_messages (uid, id) VALUES (?, ?)').run(uid, id).changes > 0;
}

/** Notes it of each of these messages, for a delete that hands them back: no window that lists one may send it then. */
export function claimMessages(uid: string | null, messages: readonly { id?: string }[]): void {
  for (const { id } of messages) if (uid && id) claimMessage(uid, id);
}

/** Takes the note back (claimMessage): the message waits in the conversation `uid` again. */
export function unclaimMessage(uid: string, id: string): void {
  getDb().prepare('DELETE FROM claimed_messages WHERE uid = ? AND id = ?').run(uid, id);
}

/**
 * What is queued in a saved conversation, as changeQueue left it (JSON text: savedQueue checks it), with its `uid`
 * (SavedAt); undefined when nothing is.
 */
export function queuedIn(id: string): { uid: string | null; queued: string } | undefined {
  const row = getDb().prepare('SELECT uid, queued FROM sessions WHERE id = ? AND queued IS NOT NULL').get(id);
  return row as { uid: string | null; queued: string } | undefined;
}

/** queuedCounts' query, for the test that the index alone answers it. */
export const QUEUED_COUNTS = `SELECT id, ${QUEUED_COUNT} AS count FROM sessions WHERE queued IS NOT NULL`;

/**
 * How many messages are queued in each saved conversation that has any. A list asks on every read, and five queued
 * pictures of 4 MB took it 14 to 46 ms to read; the counts come from the index in well under one. One whose sender was
 * killed counts before an engine puts it back (returnUnsent): a list only reads, so a busy database doesn't hold it up.
 */
export function queuedCounts(): Map<string, number> {
  const rows = getDb().prepare(QUEUED_COUNTS).all() as { id: string; count: number }[];
  const counts = new Map(rows.map((row) => [row.id, row.count]));
  const find = getDb().prepare('SELECT id FROM sessions WHERE uid = ?');
  for (const { uid } of unsent(getDb())) {
    const row = find.get(uid) as { id: string } | undefined;
    if (row) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  }
  return counts;
}

/** This process, in what it notes: a later one can have its pid. */
const THIS_PROCESS = randomUUID();

/**
 * Notes, as a message leaves its queue (changeQueue), that this process sends it. Seconds may pass before the
 * conversation holds it: hooks read it first, a model server is started. The save that puts it there ends the note
 * (SavedWords.sent), so at any moment the message is in one place. When the process is killed before that, it waits
 * again (returnUnsent). `message` is how it waits then: an entry of the queue, as JSON.
 */
export function noteSending({ uid, id }: Waited, message: string): void {
  getDb()
    .prepare(`INSERT OR REPLACE INTO sending_messages (uid, id, message, sender, pid, since) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(uid, id, message, THIS_PROCESS, process.pid, Date.now());
}

/** The conversation holds the message, or it was refused: it doesn't come back. */
export function endSending({ uid, id }: Waited): void {
  getDb().prepare('DELETE FROM sending_messages WHERE uid = ? AND id = ?').run(uid, id);
}

/** The message was not sent after all, and waits again: whether it does, which one of a conversation that is gone can't. */
export function waitAgain(message: Waited): boolean {
  return inTransaction(() => putBack(getDb(), message));
}

/** Puts the messages back whose sender was killed, in the conversation `uid` or in all of them. In a transaction. */
function returnUnsent(handle: DB, uid?: string): void {
  for (const message of unsent(handle, uid)) putBack(handle, message);
}

/** The messages being sent (noteSending) whose sender has ended. */
function unsent(handle: DB, uid?: string): Waited[] {
  const noted = handle
    .prepare(
      'SELECT uid, id, sender, pid, since FROM sending_messages WHERE uid = coalesce(?, uid) ORDER BY since DESC',
    )
    .all(uid ?? null) as unknown as (Waited & { sender: string; pid: number; since: number })[];
  if (!noted.length) return [];
  // After a restart of the machine another program soon has the pid.
  const started = Date.now() - uptime() * 1000;
  return noted.filter(
    ({ sender, pid, since }) => sender !== THIS_PROCESS && (pid === process.pid || since < started || !alive(pid)),
  );
}

/**
 * Puts the messages back whose sender was killed, in every conversation, for a caller that reads what waits in one
 * without changeQueue.
 */
export function returnAllUnsent(): void {
  if (unsent(getDb()).length) inTransaction(() => returnUnsent(getDb()));
}

/** In front of those that wait, since it was the next to go. A conversation that is gone keeps nothing: false. */
function putBack(handle: DB, { uid, id }: Waited): boolean {
  const noted = handle.prepare('DELETE FROM sending_messages WHERE uid = ? AND id = ? RETURNING message').get(uid, id);
  if (!noted) return false;
  // The queue is a JSON array of objects, or damaged: joined as text, the pictures in it are not read.
  const back = handle
    .prepare(
      `UPDATE sessions SET queued = CASE WHEN json_valid(queued) AND json_array_length(queued) > 0
         THEN '[' || ?1 || ',' || substr(queued, 2) ELSE '[' || ?1 || ']' END WHERE uid = ?2`,
    )
    .run(noted.message, uid);
  // Nobody sent it, so whoever takes it next is the first (claimMessage): also a window that lists it still when the
  // conversation is gone.
  handle.prepare('DELETE FROM claimed_messages WHERE uid = ? AND id = ?').run(uid, id);
  return back.changes > 0;
}

/**
 * Notes which saved conversation (SavedAt.uid) an engine has open, so that another one knows whether a message waiting
 * in it has someone else to send it (openElsewhere). Nothing is written when that is noted already.
 */
export function noteOpen(engine: string, uid: string | undefined): void {
  const noted = getDb().prepare('SELECT uid FROM open_conversations WHERE engine = ?').get(engine);
  if (noted?.uid === uid) return;
  if (uid === undefined) getDb().prepare('DELETE FROM open_conversations WHERE engine = ?').run(engine);
  else
    getDb()
      .prepare('INSERT OR REPLACE INTO open_conversations (engine, uid, pid) VALUES (?, ?, ?)')
      .run(engine, uid, process.pid);
}

/** Whether a running engine other than `engine` has the conversation `uid` open. */
export function openElsewhere(uid: string, engine: string): boolean {
  const others = getDb().prepare('SELECT pid FROM open_conversations WHERE uid = ? AND engine <> ?').all(uid, engine);
  // One that was killed never took its note back.
  return others.some(({ pid }) => alive(Number(pid)));
}

/** Clears the notes (noteOpen) of engines that were killed: also those with this process's id, which an earlier one had. */
function forgetStoppedEngines(handle: DB): void {
  for (const { pid } of handle.prepare('SELECT DISTINCT pid FROM open_conversations').all()) {
    if (Number(pid) !== process.pid && alive(Number(pid))) continue;
    handle.prepare('DELETE FROM open_conversations WHERE pid = ?').run(pid);
  }
}

/** A /rewind checkpoint as saved with its session (src/git/checkpoints.ts has the meaning of each field). */
export interface SavedCheckpoint {
  sha: string;
  label: string;
  messageCount: number;
  time: number;
  settled?: string;
}

/** The checkpoints saved with a session; none for a session saved without them or with damaged JSON. */
export function loadCheckpoints(id: string): SavedCheckpoint[] {
  const row = getDb().prepare('SELECT checkpoints FROM sessions WHERE id = ?').get(id) as
    | { checkpoints: string | null }
    | undefined;
  if (!row?.checkpoints) return [];
  try {
    const list = JSON.parse(row.checkpoints) as SavedCheckpoint[];
    return Array.isArray(list) ? list.filter((c) => typeof c?.sha === 'string' && /^[0-9a-f]{40}$/.test(c.sha)) : [];
  } catch {
    return [];
  }
}

/** The newest saved sessions: of one mode when it is given, and of one folder when its `paths` are (heldTo). */
export function listSessions(mode?: string, limit = 15, paths?: string[]): SessionRow[] {
  const { where, values } = heldTo(mode, paths);
  const sql = `SELECT id, mode, model, title, cwd, created, updated FROM sessions
    ${where} ORDER BY updated DESC LIMIT ?`;
  return getDb()
    .prepare(sql)
    .all(...values, limit) as unknown as SessionRow[];
}

/**
 * The WHERE that holds a list to the owner's conversations (OWNERS), and to the sessions of one mode and to those saved
 * in one folder, each only when it is given, after the tests in `also`; and what it binds. `paths` are the names the
 * folder goes by (as it was opened, and its real path), each matched whole: a conversation in a folder below it is not
 * its own.
 */
function heldTo(mode?: string, paths?: string[], also: string[] = []): { where: string; values: string[] } {
  const tests = [OWNERS, ...also];
  if (mode) tests.push('mode = ?');
  if (paths) tests.push(`cwd IN (${paths.map(() => '?').join(', ')})`);
  return {
    where: `WHERE ${tests.join(' AND ')}`,
    values: [...(mode ? [mode] : []), ...(paths ?? [])],
  };
}

/**
 * The row listSessions would give the session saved under exactly this id, however old. Undefined for none, and for one
 * it never lists.
 */
export function sessionRow(id: string): SessionRow | undefined {
  const sql = `SELECT id, mode, model, title, cwd, created, updated FROM sessions WHERE id = ? AND ${OWNERS}`;
  const row = getDb().prepare(sql).get(id) as unknown as SessionRow | undefined;
  // Compared again here, as hasSession does.
  return row?.id === id ? row : undefined;
}

/**
 * The conversations saved in one folder, by any of its `paths` (heldTo) and in any mode: how many there are, and the
 * rows of the newest `limit`.
 */
export function sessionsIn(paths: string[], limit: number): { total: number; latest: SessionRow[] } {
  const { where, values } = heldTo(undefined, paths);
  const { total } = getDb()
    .prepare(`SELECT count(*) AS total FROM sessions ${where}`)
    .get(...values) as { total: number };
  return { total, latest: listSessions(undefined, limit, paths) };
}

/**
 * When a folder, by any of its `paths` (heldTo), was last used: the time of its newest conversation, in any mode. And
 * the mode of the newest that is code or work, the two a project is opened in. Each is left out when there is none.
 */
export function lastUseIn(paths: string[]): { used?: number; mode?: 'code' | 'work' } {
  const all = heldTo(undefined, paths);
  const { used } = getDb()
    .prepare(`SELECT max(updated) AS used FROM sessions ${all.where}`)
    .get(...all.values) as { used: number | null };
  const working = heldTo(undefined, paths, ["mode IN ('code', 'work')"]);
  const last = getDb()
    .prepare(`SELECT mode FROM sessions ${working.where} ORDER BY updated DESC LIMIT 1`)
    .get(...working.values) as { mode: 'code' | 'work' } | undefined;
  return { ...(used !== null && { used }), ...(last && { mode: last.mode }) };
}

/**
 * Matches ids that start with the bound text, taken literally. LIKE would read `%` and `_` in what the user typed
 * as wildcards, so `quail sessions rm %%%%` would delete every session. A conversation that no list shows (OWNERS) is
 * only meant by its whole id: whoever types the start of one has it from a list.
 */
const ID_PREFIX = `substr(id, 1, length(?1)) = ?1 AND (${OWNERS} OR id = ?1)`;

/** A row of the sessions table as it is stored: the messages are still text. */
type StoredSession = SessionRow & {
  messages: string;
  egress?: string | null;
  label?: string | null;
  pinned?: string | null;
  summary?: string | null;
  compacted?: string | null;
  view3d?: string | null;
  mockups?: string | null;
  text_held_back?: unknown;
  queued?: string | null;
  uid: string | null;
  rev: string | null;
  prompt_tokens?: number | null;
  grounding?: string | null;
  holds_money?: unknown;
};

/**
 * A saved session as loadSession and latestSession return it, with its messages read. Their images are only named in
 * them: a caller that carries the conversation on puts them back with sessionImages.
 */
export type LoadedSession = SessionRow &
  SavedKept & {
    messages: Message[];
    egress: string | null;
    /** What it had read, as saved (LabelGuard.toSave); null when it was saved before quail kept that. */
    label: string | null;
    /** The 3D viewer's scene as saved (JSON text, unchecked: Viewer3d.restoreSaved checks it); null for none. */
    view3d: string | null;
    /** The mockups as saved (JSON text, unchecked: Mockups.restoreSaved checks it); null for none. */
    mockups: string | null;
    /** Session.textHeldBack as saved; absent for none, 0 (the call asks) when it can't be read. */
    textHeldBack?: number;
    /** Session.holdsMoney as saved. */
    holdsMoney: boolean;
    /** The messages still queued, as changeQueue left them (JSON text, unchecked: savedQueue checks it); null for none. */
    queued: string | null;
    /** Which conversation, and which state of it, for the save that goes on from it (SavedAt). */
    uid: string;
    rev: string;
  };

/**
 * What every surface says about a saved conversation whose messages cannot be read: `quail -r`, `quail -c`, /resume,
 * the pages' Quick inspect and Continue conversation. One sentence, so it names both ways to delete the conversation:
 * the page, and the command with the start of the id as `quail sessions list` prints it. The command comes last with
 * no full stop after it: a double or triple click copies to the end of the line, and `quail sessions rm 1a2b3c4d.`
 * matches no conversation.
 */
export function damagedSessionText(id: string): string {
  return `That conversation's saved messages are damaged and cannot be read. Delete it from the Conversations page, or run: quail sessions rm ${id.slice(0, 8)}`;
}

/**
 * Thrown by loadSession, loadSessionById and latestSession for a saved session whose messages are not a list of
 * messages. Its message is ready to show; a caller tells it from any other failure with `instanceof`, never by its
 * words. The session is left as it is: nothing is repaired, and it can still be listed, renamed and deleted.
 */
export class DamagedSession extends Error {
  constructor(
    /** The whole id of the damaged session, which may be longer than the prefix it was asked for by. */
    readonly id: string,
    readonly title: string | null,
    /** A sentence that says which session this is, for a caller that did not name it (see newestLead). */
    which = '',
  ) {
    super(which ? `${which} ${damagedSessionText(id)}` : damagedSessionText(id));
    this.name = 'DamagedSession';
  }
}

/**
 * Says which session "the newest in this folder" turned out to be, in front of damagedSessionText. `quail -c` and a
 * page's Continue did not name a conversation, and a page shows no ids, so "that conversation" alone would leave the
 * owner looking for the damaged one. The title is how the lists show it; the id is how `quail sessions list` does.
 */
function newestLead(row: SessionRow, mode: string | undefined): string {
  return `The newest ${mode ? `${mode} ` : ''}conversation in this folder is “${row.title ?? 'untitled'}” (${row.id.slice(0, 8)}).`;
}

/**
 * Whether a stored value is a message the rest of quail can use: an object with a role and text content, whose tool
 * calls, when it has any, each name a tool. Those are the fields read without a check wherever a conversation is
 * resumed, replayed or sent (`m.content.trim()`, `call.function.name`). Nothing else is required, so that no
 * conversation quail saved is refused: test/session-saved-shapes.test.ts holds every shape it writes to load.
 */
function isMessage(value: unknown): value is Message {
  if (typeof value !== 'object' || value === null) return false;
  const { role, content, tool_calls, sentTo } = value as Record<string, unknown>;
  if (typeof role !== 'string' || typeof content !== 'string') return false;
  // What requests to a model carry in the message's place (StoredMessage.sentTo) is read the same way.
  if (sentTo !== undefined) {
    if (typeof sentTo !== 'object' || sentTo === null) return false;
    if (!Object.values(sentTo).every((texts) => isMessage({ role, ...texts }))) return false;
  }
  return tool_calls === undefined || (Array.isArray(tool_calls) && tool_calls.every(isToolCall));
}

/**
 * Whether a stored value is a tool call: an object whose `function` has a name. The arguments are not looked at:
 * every reader takes them through canonicalArguments or a try, and older versions stored them as an object, as the
 * JSON text a hosted model sent, or not at all.
 */
function isToolCall(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const fn = (value as { function?: unknown }).function;
  return typeof fn === 'object' && fn !== null && typeof (fn as { name?: unknown }).name === 'string';
}

/**
 * The messages stored as `raw`, or undefined unless it is JSON for a list in which every entry is a message. All or
 * nothing: the agent loop, the replay and the titles all read `content` as text, so a list with one entry that is
 * not a message is not opened without it, and is not opened with it either.
 */
function readMessages(raw: string): Message[] | undefined {
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return Array.isArray(stored) && stored.every(isMessage) ? stored : undefined;
}

/** A saved /web choice; undefined when there is none. One that can't be read is off: it may have been. */
function parseWebChoice(stored: string | null | undefined): WebChoice | undefined {
  if (stored == null) return undefined;
  return stored === 'auto' || stored === 'always' ? stored : 'off';
}

/**
 * A stored row with its messages read, or DamagedSession thrown when they cannot be. `which` goes in front of the
 * error's sentence, for a row the caller did not ask for by its id.
 */
function loaded(row: StoredSession | undefined, which?: (row: SessionRow) => string): LoadedSession | undefined {
  if (!row) return;
  const messages = readMessages(row.messages);
  if (!messages) throw new DamagedSession(row.id, row.title, which?.(row));
  return {
    ...row,
    messages,
    egress: row.egress ?? null,
    label: row.label ?? null,
    pinned: parsePinnedJson(row.pinned),
    summary: row.summary ?? undefined,
    compacted: parseCompacted(row.compacted),
    promptTokens: Number.isSafeInteger(row.prompt_tokens) ? Math.max(0, row.prompt_tokens as number) : 0,
    view3d: row.view3d || null,
    mockups: row.mockups || null,
    textHeldBack: readHeldBack(row.text_held_back),
    queued: row.queued || null,
    // Anything there says yes: only a yes is written.
    holdsMoney: row.holds_money != null,
    grounding: parseWebChoice(row.grounding),
    ...(row.uid && row.rev ? { uid: row.uid, rev: row.rev } : named(row.id)),
  };
}

/** Names a row that a quail from before rows had names (SavedAt) saved while this one was running already. */
function named(id: string): Pick<SavedAt, 'uid' | 'rev'> {
  const row = getDb().prepare(`UPDATE sessions SET ${NAMED} WHERE id = ? RETURNING uid, rev`).get(id);
  // Deleted this moment: a name that no row has says so.
  return row ? { uid: String(row.uid), rev: String(row.rev) } : { uid: randomUUID(), rev: randomUUID() };
}

/**
 * The whole id a typed id stands for: the session with exactly that id when there is one, else the newest session
 * whose id starts with it, or undefined when none does. It reads ids only, never messages. A caller that keeps
 * sessions by id (the hub's running conversations) asks this first, so that the start of an id and the whole id
 * name the same session to it.
 */
export function sessionIdFor(idPrefix: string): string | undefined {
  const row = getDb()
    .prepare(`SELECT id FROM sessions WHERE ${ID_PREFIX} ORDER BY id = ?1 DESC, updated DESC LIMIT 1`)
    .get(idPrefix) as { id: string } | undefined;
  return row?.id;
}

/**
 * The saved session a typed id stands for (see sessionIdFor), or undefined when there is none. Throws
 * DamagedSession when that session's saved messages are not a list of messages.
 */
export function loadSession(idPrefix: string): LoadedSession | undefined {
  const id = sessionIdFor(idPrefix);
  return id === undefined ? undefined : loadSessionById(id);
}

/**
 * The saved session with exactly this id, or undefined when there is none: for a caller that names whole ids (a
 * page, a link), where loadSession takes a prefix. Throws DamagedSession as loadSession does.
 */
export function loadSessionById(id: string): LoadedSession | undefined {
  const row = getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id) as StoredSession | undefined;
  // Compared again here, as hasSession does.
  return loaded(row?.id === id ? row : undefined);
}

/** The messages of the session saved under this id, as loaded, with the images they were sent with put back. */
export function sessionImages(id: string, messages: Message[]): Message[] {
  return restoreImages(getDb(), id, messages);
}

/** How a conversation searches the web when /web said so (Session.webChoice). */
type WebChoice = 'off' | 'auto' | 'always';

/** What a session keeps besides its messages: what compaction carried forward, its size and its /web choice. */
interface SavedKept {
  pinned?: PinnedFacts;
  summary?: string;
  /** Saved only: loadCheckpoints reads them back, for code-mode sessions that keep checkpoints. */
  checkpoints?: SavedCheckpoint[];
  /**
   * What compaction took from the front of the conversation. Null when it is not known: the session was saved
   * before quail kept it (or the stored value is damaged). Saving without it keeps what the row has.
   */
  compacted?: CompactedCount | null;
  /** The size of the conversation as the model's server last counted it, images included; 0 or absent when unknown. */
  promptTokens?: number;
  /** What /web set in the conversation; absent when it follows the config. */
  grounding?: WebChoice;
}

/** Messages and owner's messages compaction has removed from the front of a conversation (Conversation, View.position). */
export interface CompactedCount {
  /** Messages removed (the conversation's numbering.away): what turns a checkpoint's position back into an index. */
  away: number;
  /** The owner's messages among them (numbering.turns): what message numbers count on from. */
  turns: number;
}

/** The stored count, or null when there is none or it is not two whole numbers. */
function parseCompacted(raw: string | null | undefined): CompactedCount | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Partial<CompactedCount>;
    const whole = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
    return whole(c?.away) && whole(c?.turns) ? { away: c.away, turns: c.turns } : null;
  } catch {
    return null;
  }
}

/** The stored Session.textHeldBack; what isn't a whole number counts as 0, the note that only an empty conversation ends. */
function readHeldBack(raw: unknown): number | undefined {
  if (raw == null || raw === '') return undefined;
  return typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : 0;
}

/** The stored pinned facts; NULL or damaged JSON gives undefined, so the session starts with none. */
function parsePinnedJson(raw: string | null | undefined): PinnedFacts | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as PinnedFacts;
  } catch {
    return undefined;
  }
}

/**
 * Sessions saved before titles were cleaned were named after the raw first message (<context>, <git_status>,
 * <user_shell …>). Recompute those titles from the messages with `titleOf`; returns how many were fixed.
 */
export function repairTitles(titleOf: (messages: Message[]) => string | null): number {
  const rows = getDb().prepare(`SELECT id, messages FROM sessions WHERE title LIKE '<%'`).all() as {
    id: string;
    messages: string;
  }[];
  const update = getDb().prepare(`UPDATE sessions SET title = ? WHERE id = ?`);
  for (const r of rows) {
    // A session whose messages cannot be read has no message to be named after.
    update.run(titleOf(readMessages(r.messages) ?? []), r.id);
  }
  return rows.length;
}

export function renameSession(id: string, title: string): boolean {
  return getDb().prepare(`UPDATE sessions SET title = ? WHERE id = ?`).run(title, id).changes > 0;
}

/**
 * Keeps what /web set with the session saved under exactly this id, without waiting for its next save, which may never
 * come: nothing may be sent after it before the conversation is closed. Like pinSession it leaves the session's place
 * in the lists alone. One that isn't saved yet gets it with its first save. No later save changes it, only another
 * /web: a second program with the conversation open would put back the choice it opened it with.
 */
export function keepWebChoice(id: string, choice: WebChoice): boolean {
  return getDb().prepare('UPDATE sessions SET grounding = ? WHERE id = ?').run(choice, id).changes > 0;
}

/** A saved conversation pinned to the top of the pages' lists, with when it was pinned (ms since the epoch). */
export type PinnedSession = SessionRow & { pinnedAt: number };

/**
 * Pins the session saved under exactly this id to the top of the pages' lists, or unpins it; whether there was one.
 * Only `pinned_at` changes: the conversation's `updated` time, and so its place among the days, stays as it was, and
 * the messages are never read, so a damaged session pins like any other. Pinning one that is pinned keeps its time,
 * so two windows pinning it at once leave it where it was.
 */
export function pinSession(id: string, pinned: boolean): boolean {
  const sql = pinned
    ? 'UPDATE sessions SET pinned_at = COALESCE(pinned_at, ?) WHERE id = ?'
    : 'UPDATE sessions SET pinned_at = NULL WHERE id = ?';
  const args = pinned ? [Date.now(), id] : [id];
  return (
    getDb()
      .prepare(sql)
      .run(...args).changes > 0
  );
}

/**
 * The pinned sessions, in `mode` or in any, and of one folder when its `paths` are given (heldTo), most recently pinned
 * first. They are found through the partial index sessions_pinned, which holds only the pinned rows, or the folder's
 * index sessions_cwd_owners; no conversation's messages are read.
 */
export function pinnedSessions(mode?: string, paths?: string[]): PinnedSession[] {
  const { where, values } = heldTo(mode, paths, ['pinned_at IS NOT NULL']);
  const sql = `SELECT id, mode, model, title, cwd, created, updated, pinned_at AS pinnedAt FROM sessions
    ${where} ORDER BY pinned_at DESC`;
  return getDb()
    .prepare(sql)
    .all(...values) as unknown as PinnedSession[];
}

/**
 * Pins the clone called `name` to the top of the Projects page, or unpins it. As with pinSession, one that is pinned
 * keeps its time. Whether there is such a clone is for the caller to say.
 */
export function pinProject(name: string, pinned: boolean): void {
  if (pinned)
    getDb().prepare('INSERT OR IGNORE INTO pinned_projects (name, pinned_at) VALUES (?, ?)').run(name, Date.now());
  else getDb().prepare('DELETE FROM pinned_projects WHERE name = ?').run(name);
}

/** When each pinned clone was pinned (ms since the epoch), by its name. */
export function pinnedProjects(): Map<string, number> {
  const rows = getDb().prepare('SELECT name, pinned_at AS pinnedAt FROM pinned_projects').all();
  return new Map((rows as { name: string; pinnedAt: number }[]).map((row) => [row.name, row.pinnedAt]));
}

/** Gives the clone called `name` this egg, or without one the egg of its name. As with pinProject, any name is taken. */
export function setProjectEgg(name: string, egg: EggLook | undefined): void {
  if (egg)
    getDb().prepare('INSERT OR REPLACE INTO project_eggs (name, look) VALUES (?, ?)').run(name, JSON.stringify(egg));
  else getDb().prepare('DELETE FROM project_eggs WHERE name = ?').run(name);
}

/** The eggs chosen for clones, by the clone's name. One that can't be read is left out, so its clone has its own. */
export function projectEggs(): Map<string, EggLook> {
  const rows = getDb().prepare('SELECT name, look FROM project_eggs').all() as { name: string; look: string }[];
  return new Map(
    rows.flatMap(({ name, look }) => {
      const egg = savedLook(look);
      return egg ? [[name, egg] as const] : [];
    }),
  );
}

function savedLook(json: string): EggLook | undefined {
  try {
    return asEggLook(JSON.parse(json));
  } catch {
    return undefined;
  }
}

/** A saved conversation with a reply its owner has not seen, as much of it as a list or a menu names it by. */
export type UnseenSession = Pick<SessionRow, 'id' | 'title' | 'cwd'>;

/**
 * Notes that a turn ended in the saved conversation `uid` (SavedAt) and that no page showed it; whether there is such a
 * conversation. By its uid, so it is this one that is marked, wherever /clear has moved its row meanwhile. Like a pin
 * it changes neither the conversation's `updated` time nor its place in the lists.
 */
export function markUnseen(uid: string): boolean {
  return getDb().prepare('UPDATE sessions SET unseen_at = ? WHERE uid = ?').run(Date.now(), uid).changes > 0;
}

/**
 * Takes the mark off the session saved under exactly this id; whether it had one. A page says so after every turn it
 * shows, mostly of a session with no mark, and an update writes the whole row again, so the index is asked first.
 */
export function markSeen(id: string): boolean {
  if (!unseenSessions().some((s) => s.id === id)) return false;
  return getDb().prepare('UPDATE sessions SET unseen_at = NULL WHERE id = ?').run(id).changes > 0;
}

/** unseenSessions' query, for the test that the index finds the rows. */
export const UNSEEN_SESSIONS = `SELECT id, title, cwd FROM sessions WHERE unseen_at IS NOT NULL
  ORDER BY unseen_at DESC`;

/** The sessions with a reply their owner has not seen, the newest reply first; no conversation's messages are read. */
export function unseenSessions(): UnseenSession[] {
  return getDb().prepare(UNSEEN_SESSIONS).all() as unknown as UnseenSession[];
}

/**
 * Move the conversation saved under `id` to `archivedId`, so `id` is free for a new conversation: the cleared one stays
 * listed and can be resumed, and the live conversation has no row until its first turn is saved. Every column goes along,
 * in one transaction: the pin is the saved conversation's, not the id's, and by `uid` another window that has the
 * conversation open finds where it went. The engine that cleared it takes out what waited in it later, when the new
 * conversation is saved (SessionHost.awaitSave).
 * What memory keeps by session id (the capture cursor and the episode) goes with it, as moveSessionRecords says.
 * Nothing saved under `id` (nothing was said, or the conversation is not saved) moves no row; the memory records move
 * anyway, since they may exist without one. Nor does a row that only holds messages that wait: they stay with the
 * live conversation, and the row would be listed as an empty one. Returns whether a row moved.
 */
export function archiveSession(id: string, archivedId: string): boolean {
  return inTransaction(() => {
    const moved =
      getDb()
        .prepare("UPDATE sessions SET id = ? WHERE id = ? AND (messages <> '[]' OR summary IS NOT NULL)")
        .run(archivedId, id).changes > 0;
    if (moved) getDb().prepare('UPDATE session_images SET session = ? WHERE session = ?').run(archivedId, id);
    journal.moveSessionRecords(id, archivedId);
    return moved;
  });
}

/**
 * Delete the session saved under exactly this id; whether there was one. Its capture cursor goes with it
 * (memory_capture: how many of its messages automatic memory capture has read), since nothing reads that but a
 * capture from the same session. Its episode stays: what a conversation was about is memory, kept and synced apart
 * from the conversation, and the cloud holds episodes for conversations it never saved.
 * The session goes first, so stopping between the two leaves a cursor nothing reads, never a saved session that
 * capture would read again from its start.
 */
function removeSession(id: string): boolean {
  const handle = getDb();
  if (!handle.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes) return false;
  handle.prepare('DELETE FROM memory_capture WHERE session_id = ?').run(id);
  reclaimSoon(handle);
  return true;
}

/** The fewest characters of an id that deleteSessions takes: fewer could name a session the owner did not mean. */
export const MIN_ID_PREFIX = 4;

/**
 * Delete the session each prefix (at least MIN_ID_PREFIX characters) identifies. A short prefix can match several
 * sessions, and a delete can't be undone, so a prefix that matches more than one is left alone and its ids are
 * returned instead. `missing` are the prefixes that match none, or are too short to be tried. All are looked up before
 * any session goes: with `cccc1111` deleted first, `cccc` would match one session where the owner's list showed two.
 */
export function deleteSessions(prefixes: string[]): {
  deleted: number;
  ambiguous: { prefix: string; ids: string[] }[];
  missing: string[];
} {
  const find = getDb().prepare(`SELECT id FROM sessions WHERE ${ID_PREFIX} ORDER BY id`);
  const found = new Set<string>();
  const ambiguous: { prefix: string; ids: string[] }[] = [];
  const missing: string[] = [];
  for (const prefix of prefixes) {
    const long = prefix.length >= MIN_ID_PREFIX;
    const ids = long ? (find.all(prefix) as { id: string }[]).map((r) => r.id) : [];
    if (ids.length > 1) ambiguous.push({ prefix, ids });
    else if (ids.length === 1) found.add(ids[0]);
    else missing.push(prefix);
  }
  return { deleted: [...found].filter(removeSession).length, ambiguous, missing };
}

/**
 * Whether a session is saved under exactly this id. It reads the id and nothing else, so a session whose stored
 * messages are damaged is still found (loadSession throws on one), and it takes no prefix (loadSession does). The
 * id that comes back is compared again here, so nothing about how SQLite compares or binds text can widen the match.
 */
export function hasSession(id: string): boolean {
  const row = getDb().prepare('SELECT id FROM sessions WHERE id = ?').get(id) as { id: string } | undefined;
  return row?.id === id;
}

/**
 * Delete the sessions saved under exactly these ids; returns how many there were. For a caller that names whole ids
 * (a page): no prefix, no wildcard and no minimum length, where deleteSessions is the CLI's delete by prefix. The
 * messages are never read, so a session whose stored JSON is damaged goes like any other.
 */
export function deleteSessionsById(ids: string[]): number {
  let deleted = 0;
  // An id is looked up before its delete: only one that is saved as written is handed to DELETE.
  for (const id of ids) if (hasSession(id) && removeSession(id)) deleted += 1;
  return deleted;
}

/**
 * Deletes the owner's conversations not touched for `days` days, for `quail sessions prune`, but not a pinned one: a
 * pin says keep it, however old. Returns how many went, and how many as old the pin kept, so the command can say so.
 * Those quail had with itself go by a rule of their own (deleteOldRuns in src/keeper/daily.ts).
 */
export function pruneSessions(days: number): { deleted: number; keptPinned: number } {
  const old = getDb()
    .prepare(`SELECT id, pinned_at IS NOT NULL AS pinned FROM sessions WHERE updated < ? AND ${OWNERS}`)
    .all(Date.now() - days * 86_400_000) as { id: string; pinned: number }[];
  const kept = old.filter((row) => row.pinned);
  return {
    deleted: old.filter((row) => !row.pinned && removeSession(row.id)).length,
    keptPinned: kept.length,
  };
}

/**
 * What is queued in the saved conversations that have anything queued, each as queuedIn returns it. The others are not
 * read: SQLite finds these by sessions_queued. Only `quail sessions rm` and `prune` ask, once each; a list that needs
 * just how many asks queuedCounts.
 */
export function savedQueues(): { id: string; uid: string | null; queued: string }[] {
  const rows = getDb().prepare('SELECT id, uid, queued FROM sessions WHERE queued IS NOT NULL').all();
  return rows as { id: string; uid: string | null; queued: string }[];
}

/** How many conversations of the owner's there are. */
export function sessionStats(): { count: number } {
  return getDb().prepare(`SELECT COUNT(*) AS count FROM sessions WHERE ${OWNERS}`).get() as { count: number };
}

/** A search's hit: the row, and for one found in its messages rather than its title, the text around the words. */
export type SearchHit = SessionRow & { snippet?: string };

/** How many characters of a message the search reads round the words for a hit's snippet, before and after them. */
const AROUND_CHARS = 200;

/** The name searchSessions calls searchableMessageText by in SQL; openWithSchema registers it on every handle. */
const SEARCHABLE = 'quail_searchable_text';

/**
 * A saved user's message or tool result as searchSessions matches it: a user's without the <context>, <git_status>,
 * web results, reminder, API hints and attached files quail added to what the owner typed, which would otherwise
 * match every conversation since a fact was remembered, but with a compaction summary's text and a `!` run's output
 * (searchableText); a tool's without the reminder or API hints quail appended (searchableToolText). Any other role's
 * text is as saved. Fails closed: anything but text, or text that cannot be read, is NULL, which matches nothing.
 * SQLite asks again for the hit's text to cut its snippet from, so the last answer is kept (lastSearched).
 */
function searchableMessageText(role: unknown, saved: unknown): string | null {
  if (typeof saved !== 'string') return null;
  const last = lastSearched;
  if (last && last.role === role && last.saved === saved) return last.text;
  try {
    const text = role === 'user' ? searchableText(saved) : role === 'tool' ? searchableToolText(saved) : saved;
    lastSearched = { role, saved, text };
    return text;
  } catch {
    return null;
  }
}

/** searchableMessageText's last answer, for the same message asked again; searchSessions clears it when done. */
let lastSearched: { role: unknown; saved: string; text: string } | undefined;

/** The name searchSessions calls textAroundWords by in SQL; openWithSchema registers it on every handle. */
const AROUND = 'quail_text_around';

/**
 * The part of a hit's message its snippet is cut from: `words`, in any case, with AROUND_CHARS on each side. In
 * JavaScript because SQLite's lower() folds English letters only; it is called once for each session found.
 */
function textAroundWords(said: unknown, words: unknown): string | null {
  if (typeof said !== 'string' || typeof words !== 'string') return null;
  const found = searchedWords(words).exec(said);
  const at = found?.index ?? 0;
  return said.slice(Math.max(0, at - AROUND_CHARS), at + (found?.[0].length ?? 0) + AROUND_CHARS);
}

/**
 * How long a search works before it lets the rest of the process run: a word streaming in, a key, another client's
 * request. Short enough that none of them is seen to wait.
 */
const SEARCH_SLICE_MS = 10;

/**
 * How many sessions one query searches. Measured with 5,000 sessions of 31,000 characters, none holding the words: ten
 * at a time cost a tenth more CPU than all of them in one query (485 ms against 440), and one at a time half as much
 * again (650 ms).
 */
const SEARCHED_AT_ONCE = 10;

/**
 * The saved sessions whose title or messages hold `q`, in any case (src/store/match.ts), newest first. A message holds
 * it when what was said or run does: a user's message or a tool's result without what quail added to it
 * (searchableMessageText), the line typed for a command (StoredMessage.typedLine), or any other message's text. A
 * session found in its messages carries `snippet`: about SNIPPET_CHARS of the first message that holds the words, round
 * them (searchSnippet).
 *
 * A few sessions are searched at a time, from the newest, until `limit` are found, and the process does its other work
 * in between: SQLite runs on the thread that streams a turn, and one query over 5,000 long conversations held it for up
 * to a second. `signal` ends a search nobody waits for any more, which then rejects with the signal's reason. `paths`
 * keeps to the sessions of one folder (heldTo), so none of another counts towards `limit`.
 */
export async function searchSessions(
  q: string,
  limit = 20,
  signal?: AbortSignal,
  paths?: string[],
): Promise<SearchHit[]> {
  const words = matchedPart(q);
  const { operator, forms } = patternsFor(words);
  const { sql, values } = sessionSearch(operator, forms);
  // The handle this search began with: should the database be closed meanwhile, it fails, and does not open another.
  const handle = getDb();
  const search = handle.prepare(sql);
  const folder = heldTo(undefined, paths);
  const newest = handle
    .prepare(`SELECT id FROM sessions ${folder.where} ORDER BY updated DESC`)
    .all(...folder.values) as { id: string }[];
  const hits: SearchHit[] = [];
  let since = performance.now();
  for (let next = 0; next < newest.length && hits.length < limit; next += SEARCHED_AT_ONCE) {
    const ids = JSON.stringify(newest.slice(next, next + SEARCHED_AT_ONCE).map(({ id }) => id));
    const searched = search.all(words, ids, ...values) as unknown as Searched[];
    hits.push(...searched.flatMap((s) => searchHit(s, words) ?? []));
    if (performance.now() - since < SEARCH_SLICE_MS) continue;
    await nextTurn();
    signal?.throwIfAborted();
    since = performance.now();
  }
  lastSearched = undefined;
  return hits.slice(0, limit);
}

/**
 * The saved sessions whose title holds every word of `q`, in any order, case and form of an accent: those it fits best
 * first, as the action search ranks its actions (rankActions), then the newest. One without a title has nothing to be
 * found by. `mode` keeps to the sessions of one, and `paths` to those of one folder (heldTo).
 *
 * Every title is read and folded here for each search, which no index would save: SQLite folds English letters only.
 * They stand before the messages in a row, so none of those is read. Measured with 5,000 sessions of 31,000 characters:
 * 8 ms, where searchSessions takes most of a second.
 */
export function searchTitles(q: string, limit: number, mode?: string, paths?: string[]): SessionRow[] {
  const { where, values } = heldTo(mode, paths, ['title IS NOT NULL']);
  const sql = `SELECT id, mode, model, title, cwd, created, updated FROM sessions ${where} ORDER BY updated DESC`;
  const newest = getDb()
    .prepare(sql)
    .all(...values) as unknown as SessionRow[];
  return rankActions(newest, matchedPart(q), ({ title }) => ({ name: title ?? '', about: '' })).slice(0, limit);
}

/** A session as the search read it: whether its title holds the words, and the text round them in its messages. */
type Searched = SessionRow & { byTitle: number | null; around: string | null };

/** The session as the lists show a hit, or undefined for one that does not hold the words. */
function searchHit({ byTitle, around, ...row }: Searched, words: string): SearchHit | undefined {
  if (around === null) return byTitle ? row : undefined;
  const snippet = searchSnippet(around, words);
  return snippet === undefined ? row : { ...row, snippet };
}

/** The query that searches some sessions: ?1 is the words, ?2 their ids as JSON, and `values` are ?3 and on. */
function sessionSearch(operator: string, forms: SoughtForm[]): { sql: string; values: string[] } {
  const values: string[] = [];
  const bound = (value: string) => `?${values.push(value) + 2}`;
  const tests = forms.map(({ patterns, mark }) => {
    const matches = patterns.map((pattern) => operator.replace('?', bound(pattern)));
    return { matches, mark: mark && bound(mark) };
  });
  const holds = (text: string) =>
    `(${tests
      .map(({ matches, mark }) => {
        const any = matches.map((match) => `${text} ${match}`).join(' OR ');
        return mark ? `CASE WHEN instr(${text}, ${mark}) THEN ${any} ELSE 0 END` : any;
      })
      .join(' OR ')})`;
  // Match the messages' text, not the JSON around it: the JSON would match every session for `role` or `content`,
  // and it escapes quotes (\") so a quoted word in a message would never be found.
  // One session's damaged messages must not fail the search for all the others: json_each throws "malformed JSON"
  // on text that does not parse, and json_extract throws it on a list entry that is not an object. So only JSON
  // that parses is opened, and only a message whose content is text is read; such a session is still found by its
  // title. The guards are CASE expressions because SQLite promises their order of evaluation, and not AND's.
  // They cost a second parse of each row (measured with 300 saved conversations of 200 KB: 65 ms, from 42 ms).
  // The first message that holds the words is found once, both to choose the session and for its snippet: measured
  // with 300 saved conversations of 180 KB, a snippet found by a second pass over the hits took 53 and 104 ms, where
  // the whole search takes 31 to 65.
  // A user's message or a tool's result is matched without what quail added to it inside the scan, so one that holds
  // the words only there is passed over for the next message, and the limit counts only real hits.
  // searchableMessageText runs only on such a message whose saved text holds the words at all.
  // Measured on the same 300 conversations, before and after: the same within noise for words that were said (29,
  // 54 and 57 ms against 28, 53 and 57; with a <context> in front of every user message, 32, 71 and 75 against 31,
  // 69 and 75). The worst case measured is words in the <context> of every user message: 109 to 114 ms, finding
  // none, where it took 31 ms to find all 300 before by stopping at each first message. That is the whole scan
  // (75 ms) and about 2.5 µs for each of the 15,000 messages handed to it, nearly all of it the call into JS:
  // searchableText alone takes 7 ms for them. A crafted 1 MB message that holds the words and 83,000 reminder
  // openings with no closing tag is searched in 7 to 10 ms (cutTrailing in src/interaction/strip.ts), where the
  // regular expressions stripContext used before took 28 s to strip it.
  // Words in another alphabet take up to three patterns, one for each case of the first letter, and accented ones as
  // many again in a text that has their mark (patternsFor). A LIMIT of -1 limits nothing, but keeps SQLite from merging
  // a subquery into the query around it, where each pattern would read the message out of the JSON again.
  // Measured with 5,000 saved conversations of 31,000 characters, half of them in Russian, on a busy Mac, before and
  // after: 710 and 604 ms for English words deep in each, 494 and 548 ms for English words in none, 647 and 872 ms
  // for Russian words deep in each (1,646 ms with the subqueries merged), and 562 and 885 ms for ones in none.
  const ONCE = 'LIMIT -1';
  const text = `CASE WHEN m.type = 'object' THEN
                  CASE WHEN json_type(m.value, '$.content') = 'text' THEN json_extract(m.value, '$.content') END
                END`;
  const role = `CASE WHEN m.type = 'object' THEN json_extract(m.value, '$.role') END`;
  // A command's message is found by the line typed for it too, and shown by it. An edited one is the owner's text
  // (ownWords) and goes by that alone. Only an object has a role, so nothing else is opened a third time.
  const typed = `CASE WHEN role = 'user' THEN
                   CASE WHEN json_type(message, '$.typedLine') = 'text' AND json_type(message, '$.ownWords') IS NULL
                     THEN json_extract(message, '$.typedLine') END
                 END`;
  const said = `CASE WHEN ${holds('typed')} THEN typed WHEN ${holds('text')} THEN
                  CASE WHEN role IN ('user', 'tool') THEN ${SEARCHABLE}(role, text) ELSE text END
                END`;
  const sql = `SELECT id, mode, model, title, cwd, created, updated, ${holds('title')} AS byTitle,
      CASE WHEN ${holds('title')} THEN NULL WHEN json_valid(sessions.messages) THEN (
        SELECT ${AROUND}(said, ?1)
        FROM (
          SELECT ${said} AS said
          FROM (
            SELECT text, role, ${typed} AS typed
            FROM (
              SELECT ${text} AS text, ${role} AS role, m.value AS message
              FROM json_each(sessions.messages) m ${ONCE}
            )
            ${ONCE}
          )
          ${ONCE}
        )
        WHERE ${holds('said')} LIMIT 1
      ) END AS around
    FROM sessions WHERE id IN (SELECT value FROM json_each(?2)) ORDER BY updated DESC`;
  return { sql, values };
}

/** About how long a search hit's snippet is, ellipses aside. */
const SNIPPET_CHARS = 120;

/**
 * How much of a snippet comes before the words at most. Every list cuts the line at its end, a phone's after two lines
 * of about 35 letters (or 17 Chinese ones) and a terminal's after one, so the words have to come before that.
 */
const LEAD_CHARS = 24;

/** How far a snippet's end may move to fall between words rather than in one. */
const WORD_SLACK = 16;

/**
 * Up to SNIPPET_CHARS of `text` round the first place it holds `words` (in any case), for a list to show under a
 * search's hit: LEAD_CHARS before the words and the rest after them, its whitespace run together, cut between words
 * where it can be, with an ellipsis at each end that was cut. None when the words are not in it, since a line without
 * them would say they were there.
 */
export function searchSnippet(text: string, words: string): string | undefined {
  const line = text.replace(/\s+/g, ' ');
  const phrases = writtenForms(words.trim()).map((form) => literally(form).replace(/\s+/g, '\\s+'));
  const found = phrases[0] ? new RegExp(phrases.join('|'), 'iu').exec(line) : null;
  if (!found) return undefined;
  const at = found.index;
  const length = found[0].length;
  let from = Math.max(0, at - LEAD_CHARS);
  let to = Math.min(line.length, Math.max(from + SNIPPET_CHARS, at + length));
  if (from > 0) {
    const space = line.indexOf(' ', from);
    if (space >= 0 && space < Math.min(at, from + WORD_SLACK)) from = space + 1;
  }
  if (to < line.length) {
    const space = line.lastIndexOf(' ', to);
    if (space > Math.max(at + length, to - WORD_SLACK)) to = space;
  }
  if (splitsPair(line, from)) from++;
  if (splitsPair(line, to)) to--;
  const cut = line.slice(from, to).trim();
  return `${from > 0 ? '…' : ''}${cut}${to < line.length ? '…' : ''}`;
}

/**
 * How many user-role messages a description may read from one conversation. The first is nearly always the one the
 * owner typed; the ones before it can only be messages quail sent in their role, or an attachment with no words.
 */
const DESCRIPTION_READS = 5;

/**
 * What a list says about a session whose saved messages cannot be read, in place of its description: the owner
 * sees which row is damaged before choosing it, on the page, in `quail sessions list` and in the /resume picker.
 */
export const DAMAGED_DESCRIPTION = 'Its saved messages are damaged and cannot be read.';

/**
 * The rows of a list as it shows them, each with its one-sentence description (src/interaction/describe.ts). It
 * costs no model call and no scan: each row is found by its primary key.
 * A session whose saved messages cannot be read is marked with DAMAGED_DESCRIPTION, whatever else is known about
 * it. That is decided by readMessages, the check loadSession makes, so a list marks exactly the sessions that
 * opening refuses. It means every listed row's messages are read and parsed (measured: 2 ms for 200 conversations
 * of 8 KB, 21 ms for 200 of 200 KB).
 * Otherwise a conversation with an episode is described from that. One without has its first user message read,
 * alone: SQLite parses the stored JSON to find it (about 0.1 ms for a 200 KB conversation), and only the start of
 * that message is copied out.
 * So describe the page of rows a list shows, after its LIMIT, never a whole table: put in the listing query itself,
 * the read would run for every saved conversation before the sort (measured with 300 saved: 25 ms whatever the
 * limit, against 1 ms for a page of 20 described afterwards).
 */
export function describeSessions<Row extends SessionRow>(rows: Row[]): (Row & { description?: string })[] {
  if (!rows.length) return [];
  const handle = getDb();
  const stored = handle.prepare('SELECT messages FROM sessions WHERE id = ?');
  /** Whether the session is saved and loading it would be refused. One deleted since it was listed is not marked. */
  const isDamaged = (id: string): boolean => {
    const row = stored.get(id) as { messages: string } | undefined;
    return row !== undefined && readMessages(row.messages) === undefined;
  };
  const episode = handle.prepare('SELECT summary FROM episodes WHERE session_id = ?');
  // Only the start of the message comes back: a 20 MB paste is not cut to a line in JavaScript.
  const start = (field: string) =>
    `CASE WHEN json_type(m.value, '$.${field}') = 'text'
       THEN substr(json_extract(m.value, '$.${field}'), 1, ${DESCRIPTION_READ_CHARS}) END AS ${field}`;
  const userMessage = handle.prepare(
    `SELECT ${start('content')}, ${start('ownWords')}, json_extract(m.value, '$.kind') AS kind
     FROM sessions s, json_each(s.messages) m
     WHERE s.id = ? AND json_extract(m.value, '$.role') = 'user' LIMIT 1 OFFSET ?`,
  );
  /** The conversation's user messages, each read only when the one before it was not what the owner typed. */
  function* userMessages(id: string): Generator<{ content: string; kind: unknown; ownWords: unknown }> {
    for (let n = 0; n < DESCRIPTION_READS; n++) {
      const row = userMessage.get(id, n) as { content: unknown; kind: unknown; ownWords: unknown } | undefined;
      if (!row) return;
      if (typeof row.content === 'string') yield { ...row, content: row.content };
    }
  }
  return rows.map((row) => {
    if (isDamaged(row.id)) return { ...row, description: DAMAGED_DESCRIPTION };
    let description: string | undefined;
    try {
      const summary = (episode.get(row.id) as { summary: string } | undefined)?.summary;
      description = describeConversation({ title: row.title, summary, userMessages: userMessages(row.id) });
    } catch {
      // The row changed under the list (saved damaged between the two reads): it is listed without a description.
    }
    return description ? { ...row, description } : row;
  });
}

/**
 * The one line the terminal's lists have under a session (`quail sessions` and the /sessions picker): the words a
 * search found in its messages, or else its description. A session that cannot be opened says that instead.
 * Always one plain line, since a saved message can hold anything.
 */
export function lineUnder(row: SearchHit & { description?: string }): string | undefined {
  const line = row.description === DAMAGED_DESCRIPTION ? row.description : (row.snippet ?? row.description);
  return line === undefined ? undefined : displayText(line);
}

/**
 * The newest conversation of the owner's saved in `cwd`, in `mode`, or in any mode when it is undefined. One with
 * nothing said, kept only for the messages that wait in it, is none to carry on with: a terminal would show it blank.
 * Throws DamagedSession when that session's saved messages cannot be read: an older session is never returned in its
 * place, since the caller asked to carry on with the newest. The error's message then names the session first, since the
 * caller did not.
 */
export function latestSession(mode: string | undefined, cwd: string): LoadedSession | undefined {
  const { where, values } = heldTo(mode, [cwd], [SAID]);
  const row = getDb()
    .prepare(`SELECT * FROM sessions ${where} ORDER BY updated DESC LIMIT 1`)
    .get(...values) as StoredSession | undefined;
  return loaded(row, (found) => newestLead(found, mode));
}

// ── memories ────────────────────────────────────────────────────────────────

export interface Memory {
  id: number;
  text: string;
  created: number;
}

/** Save a memory the owner typed. Returns its local id. */
export function addMemory(text: string): number {
  return journal.addRecord({ text, source: 'user' }).id;
}

export function setMemoryEmbedding(id: number, vec: number[]) {
  getDb()
    .prepare(`UPDATE memories SET embedding = ? WHERE id = ?`)
    .run(new Uint8Array(new Float32Array(vec).buffer), id);
}

/** Active memories with their embeddings, newest first. */
export function memoriesWithEmbeddings(): (Memory & { embedding: Float32Array | null })[] {
  const rows = getDb()
    .prepare(`SELECT id, text, created, embedding FROM memories WHERE status = 'active' ORDER BY created DESC`)
    .all() as unknown as (Memory & {
    embedding: Uint8Array | null;
  })[];
  return rows.map((r) => ({
    ...r,
    embedding: r.embedding
      ? new Float32Array(
          r.embedding.buffer.slice(r.embedding.byteOffset, r.embedding.byteOffset + r.embedding.byteLength),
        )
      : null,
  }));
}

/** The text of one memory, note or todo, so an approval prompt can name what a delete will remove. */
export function itemText(kind: 'memory' | 'note' | 'todo', id: number): string | undefined {
  const table = { memory: 'memories', note: 'notes', todo: 'todos' }[kind];
  const active = kind === 'memory' ? ` AND status = 'active'` : '';
  const row = getDb().prepare(`SELECT text FROM ${table} WHERE id = ?${active}`).get(id) as
    | { text: string }
    | undefined;
  return row?.text;
}

/**
 * Replace a memory with a new fact (and its embedding) in one transaction: if writing the new one fails, the old one is
 * still there, never neither. The old one is superseded, not deleted, so it stays in history. Returns the new id.
 */
export function replaceMemory(oldId: number, text: string, embedding?: number[]): number {
  const old = journal.recordById(oldId);
  const next = old
    ? journal.supersedeRecord(old.uid, { text, source: 'user' })
    : journal.addRecord({ text, source: 'user' });
  if (embedding) setMemoryEmbedding(next.id, embedding);
  return next.id;
}

/** Forget a memory by its local id (a soft delete; see forgetRecord). */
export function deleteMemory(id: number): boolean {
  const r = journal.recordById(id);
  return !!r && journal.forgetRecord(r.uid);
}

/** The newest `limit` active memories, or every one of them with -1. */
export function allMemories(limit = 200): Memory[] {
  return getDb()
    .prepare(`SELECT id, text, created FROM memories WHERE status = 'active' ORDER BY created DESC, id DESC LIMIT ?`)
    .all(limit) as unknown as Memory[];
}

/** The `limit` active memories that match best, or every match with -1. */
export function searchMemories(q: string, limit = 8): Memory[] {
  const fq = ftsQuery(q);
  if (!fq) return [];
  return getDb()
    .prepare(
      `SELECT m.id, m.text, m.created FROM memories_fts f JOIN memories m ON m.id = f.rowid
       WHERE memories_fts MATCH ? AND m.status = 'active' ORDER BY rank LIMIT ?`,
    )
    .all(fq, limit) as unknown as Memory[];
}

// ── notes & todos ───────────────────────────────────────────────────────────

export function addNote(text: string): number {
  return Number(
    getDb().prepare(`INSERT INTO notes (text, created) VALUES (?, ?)`).run(text.trim(), Date.now()).lastInsertRowid,
  );
}

/** The notes that match, best first, or all of them, newest first, for a blank search. None when `q` has no word. */
export function searchNotes(q: string): Memory[] {
  if (!q.trim()) return getDb().prepare(`SELECT * FROM notes ORDER BY created DESC`).all() as unknown as Memory[];
  const fq = ftsQuery(q);
  if (!fq) return [];
  return getDb()
    .prepare(`SELECT n.* FROM notes_fts f JOIN notes n ON n.id = f.rowid WHERE notes_fts MATCH ? ORDER BY rank`)
    .all(fq) as unknown as Memory[];
}

export function deleteNote(id: number): boolean {
  return getDb().prepare(`DELETE FROM notes WHERE id = ?`).run(id).changes > 0;
}

export interface Todo {
  id: number;
  text: string;
  due: string | null;
  done: number;
  created: number;
  /** Whose words it holds (JSON, src/autonomy/label.ts), and the effect quail added it by; null for any other. */
  label: string | null;
  effect: number | null;
}

/**
 * Adds a todo and returns its id, one no todo has had before. SQLite would give a new row the id of the last one
 * deleted, and a card in an old conversation, which knows a todo by its id alone, would then tick the wrong todo.
 * `label` is what the conversation that adds it has read (Todo.label).
 */
export function addTodo(text: string, due?: string, label?: string): number {
  return Number(
    getDb()
      .prepare(
        `INSERT INTO todos (id, text, due, created, label)
         SELECT 1 + max(coalesce((SELECT max(id) FROM todos), 0), coalesce((SELECT max(id) FROM deleted_todos), 0)),
           ?, ?, ?, ?`,
      )
      .run(text.trim(), due ?? null, Date.now(), label ?? null).lastInsertRowid,
  );
}

export function listTodos(includeDone = false): Todo[] {
  return getDb()
    .prepare(`SELECT * FROM todos ${includeDone ? '' : 'WHERE done = 0'} ORDER BY done, due IS NULL, due, created`)
    .all() as unknown as Todo[];
}

/** One todo, open or done; undefined when it is not on the list. */
export function todoById(id: number): Todo | undefined {
  return getDb().prepare(`SELECT * FROM todos WHERE id = ?`).get(id) as unknown as Todo | undefined;
}

/** Marks a todo done or open again. True when it is on the list, already in that state or not. */
export function setTodoDone(id: number, done: boolean): boolean {
  return (
    getDb()
      .prepare(`UPDATE todos SET done = ? WHERE id = ?`)
      .run(done ? 1 : 0, id).changes > 0
  );
}

export function deleteTodo(id: number): boolean {
  return getDb().prepare(`DELETE FROM todos WHERE id = ?`).run(id).changes > 0;
}
