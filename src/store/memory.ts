import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { getDb } from './db';

type Handle = ReturnType<typeof getDb>;

/** What a memory is about; the profile (src/memory/profile.ts) groups by it. */
export type MemoryKind = 'identity' | 'preference' | 'relationship' | 'routine' | 'goal' | 'project' | 'fact';
export const MEMORY_KINDS: readonly MemoryKind[] = [
  'identity',
  'preference',
  'relationship',
  'routine',
  'goal',
  'project',
  'fact',
];

/** Who saved a memory: the owner by hand, automatic capture, the model's memory tool, or an import. */
export type MemorySource = 'user' | 'auto' | 'tool' | 'import';

export interface MemoryRecord {
  id: number;
  uid: string;
  text: string;
  kind: MemoryKind;
  source: MemorySource;
  sessionId: string | null;
  sensitive: boolean;
  status: 'active' | 'superseded' | 'deleted';
  supersededBy: string | null;
  created: number;
  updated: number;
  lastUsed: number | null;
  uses: number;
}

export type MemoryOp = 'add' | 'edit' | 'supersede' | 'delete' | 'restore';

/**
 * One change to one memory. The journal is the record of every change (history, undo) and the format the Mac and
 * the cloud exchange: `uid` is global, so applying an event twice is harmless.
 */
export interface MemoryEvent {
  /** Local order. On the cloud database this is also the server order sync reads by. */
  seq: number;
  uid: string;
  memoryUid: string;
  op: MemoryOp;
  at: number;
  /** The device that made the change (deviceName()). */
  origin: string;
  /** The memory as it is after the op. */
  record: MemoryRecord;
  synced: boolean;
}

export interface NewRecord {
  text: string;
  kind?: MemoryKind;
  source: MemorySource;
  sessionId?: string;
  sensitive?: boolean;
}

/**
 * The memory schema on top of the original `memories(id, text, created)` table. Rows from before the journal are
 * adopted: each gets a uid, the defaults, and one `add` event, so they show in history and sync later. Runs inside
 * getDb's schema transaction.
 */
export function migrateMemorySchema(handle: Handle, addColumn: (h: Handle, t: string, c: string, ty: string) => void) {
  addColumn(handle, 'memories', 'uid', 'TEXT');
  addColumn(handle, 'memories', 'kind', `TEXT NOT NULL DEFAULT 'fact'`);
  addColumn(handle, 'memories', 'source', `TEXT NOT NULL DEFAULT 'user'`);
  addColumn(handle, 'memories', 'session_id', 'TEXT');
  addColumn(handle, 'memories', 'sensitive', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(handle, 'memories', 'status', `TEXT NOT NULL DEFAULT 'active'`);
  addColumn(handle, 'memories', 'superseded_by', 'TEXT');
  addColumn(handle, 'memories', 'updated', 'INTEGER');
  addColumn(handle, 'memories', 'last_used', 'INTEGER');
  addColumn(handle, 'memories', 'uses', 'INTEGER NOT NULL DEFAULT 0');
  handle.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS memories_uid ON memories(uid);
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF text ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
      INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text); END;
    CREATE TABLE IF NOT EXISTS memory_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL UNIQUE, memory_uid TEXT NOT NULL,
      op TEXT NOT NULL, at INTEGER NOT NULL, origin TEXT NOT NULL, record TEXT NOT NULL,
      synced INTEGER NOT NULL DEFAULT 0,
      reverts TEXT, reverted INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS memory_events_memory ON memory_events(memory_uid, seq);
    CREATE TABLE IF NOT EXISTS episodes (
      session_id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, topics TEXT NOT NULL,
      mode TEXT NOT NULL, cwd TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(session_id UNINDEXED, title, summary, topics);
    CREATE TABLE IF NOT EXISTS memory_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1), sections TEXT NOT NULL, built_at INTEGER NOT NULL,
      from_events INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_capture (session_id TEXT PRIMARY KEY, upto INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_sync (
      remote TEXT PRIMARY KEY, events_after INTEGER NOT NULL DEFAULT 0,
      episodes_pushed INTEGER NOT NULL DEFAULT 0, episodes_pulled INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS memory_device (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_entities (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, kind TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_entity_links (
      memory_uid TEXT NOT NULL, entity_id INTEGER NOT NULL, PRIMARY KEY (memory_uid, entity_id)
    );
  `);
  // What the conversation had read when its summary was made (JSON, read by labelInChat in src/autonomy/label.ts): the
  // summary outlives the conversation, and goes to other machines.
  addColumn(handle, 'episodes', 'label', 'TEXT');
  handle.prepare('INSERT OR IGNORE INTO memory_device (id, name) VALUES (1, ?)').run(hostname() || 'quail');
  const orphans = handle.prepare('SELECT id FROM memories WHERE uid IS NULL ORDER BY id').all() as { id: number }[];
  for (const { id } of orphans) {
    handle.prepare('UPDATE memories SET uid = ?, updated = created WHERE id = ?').run(randomUUID(), id);
    journal(handle, 'add', rowById(handle, id) as MemoryRecord);
  }
}

/**
 * This device's name in the journal, so events from the Mac and the cloud can be told apart and undo reverses only
 * this device's changes. QUAIL_DEVICE names it (the container sets one), else the hostname the database first saw: a
 * Mac's hostname can change with the network, and undo then no longer found what was remembered before (#380).
 */
export function deviceName(handle: Handle = getDb()): string {
  const { name } = handle.prepare('SELECT name FROM memory_device').get() as { name: string };
  return process.env.QUAIL_DEVICE?.trim() || name;
}

interface Row {
  id: number;
  uid: string;
  text: string;
  kind: string;
  source: string;
  session_id: string | null;
  sensitive: number;
  status: string;
  superseded_by: string | null;
  created: number;
  updated: number | null;
  last_used: number | null;
  uses: number;
}

const toRecord = (r: Row): MemoryRecord => ({
  id: r.id,
  uid: r.uid,
  text: r.text,
  kind: r.kind as MemoryKind,
  source: r.source as MemorySource,
  sessionId: r.session_id,
  sensitive: !!r.sensitive,
  status: r.status as MemoryRecord['status'],
  supersededBy: r.superseded_by,
  created: r.created,
  updated: r.updated ?? r.created,
  lastUsed: r.last_used,
  uses: r.uses,
});

function rowById(handle: Handle, id: number): MemoryRecord | undefined {
  const r = handle.prepare('SELECT * FROM memories WHERE id = ?').get(id) as Row | undefined;
  return r && toRecord(r);
}

/** The memory with this uid, whatever its status. */
export function recordByUid(uid: string): MemoryRecord | undefined {
  const r = getDb().prepare('SELECT * FROM memories WHERE uid = ?').get(uid) as Row | undefined;
  return r && toRecord(r);
}

/** The memory with this local id, whatever its status. */
export function recordById(id: number): MemoryRecord | undefined {
  return rowById(getDb(), id);
}

interface EventRow {
  seq: number;
  uid: string;
  memory_uid: string;
  op: string;
  at: number;
  origin: string;
  record: string;
  synced: number;
}

const toEvent = (r: EventRow): MemoryEvent => ({
  seq: r.seq,
  uid: r.uid,
  memoryUid: r.memory_uid,
  op: r.op as MemoryOp,
  at: r.at,
  origin: r.origin,
  record: JSON.parse(r.record) as MemoryRecord,
  synced: !!r.synced,
});

function journal(handle: Handle, op: MemoryOp, record: MemoryRecord, reverts?: string): MemoryEvent {
  const uid = randomUUID();
  const at = Date.now();
  const origin = deviceName(handle);
  const r = handle
    .prepare(
      'INSERT INTO memory_events (uid, memory_uid, op, at, origin, record, reverts) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(uid, record.uid, op, at, origin, JSON.stringify(record), reverts ?? null);
  return {
    seq: Number(r.lastInsertRowid),
    uid,
    memoryUid: record.uid,
    op,
    at,
    origin,
    record,
    synced: false,
  };
}

/**
 * Run `fn` in one write transaction, or in a savepoint when a caller already holds one, so a memory and its event (or
 * a conversation and its images) are written together or not at all.
 */
export function tx<T>(fn: (handle: Handle) => T): T {
  const handle = getDb();
  const nested = handle.isTransaction;
  handle.exec(nested ? 'SAVEPOINT memory_tx' : 'BEGIN IMMEDIATE');
  try {
    const out = fn(handle);
    handle.exec(nested ? 'RELEASE memory_tx' : 'COMMIT');
    return out;
  } catch (e) {
    if (nested) handle.exec('ROLLBACK TO memory_tx; RELEASE memory_tx');
    else if (handle.isTransaction) handle.exec('ROLLBACK');
    throw e;
  }
}

function insertRecord(handle: Handle, input: NewRecord): MemoryRecord {
  const now = Date.now();
  const r = handle
    .prepare(
      `INSERT INTO memories (uid, text, kind, source, session_id, sensitive, status, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
    .run(
      randomUUID(),
      input.text.trim(),
      input.kind ?? 'fact',
      input.source,
      input.sessionId ?? null,
      input.sensitive ? 1 : 0,
      now,
      now,
    );
  return rowById(handle, Number(r.lastInsertRowid)) as MemoryRecord;
}

/**
 * The longest memory text the cloud accepts when events sync. The memory tool, /memory edit and import set no limit of
 * their own, and a journal may already hold a long one, so this is a ceiling well above any real memory rather than
 * the 4000 the schema once had.
 */
export const MAX_SYNCED_TEXT = 20_000;

/** Save a new memory and journal it. */
export function addRecord(input: NewRecord): MemoryRecord {
  return tx((handle) => {
    const record = insertRecord(handle, input);
    journal(handle, 'add', record);
    return record;
  });
}

type Change = Partial<Pick<MemoryRecord, 'text' | 'status' | 'supersededBy'>>;

/** Apply a change to one memory and return it as it now is; undefined when there is no such memory. */
function change(handle: Handle, uid: string, c: Change): MemoryRecord | undefined {
  const before = handle.prepare('SELECT * FROM memories WHERE uid = ?').get(uid) as Row | undefined;
  if (!before) return;
  handle
    .prepare('UPDATE memories SET text = ?, status = ?, superseded_by = ?, updated = ? WHERE uid = ?')
    .run(
      c.text ?? before.text,
      c.status ?? before.status,
      c.supersededBy === undefined ? before.superseded_by : c.supersededBy,
      Date.now(),
      uid,
    );
  // A changed text makes the stored embedding describe something else; recall re-embeds it on backfill.
  if (c.text !== undefined && c.text !== before.text) {
    handle.prepare('UPDATE memories SET embedding = NULL WHERE uid = ?').run(uid);
  }
  return rowById(handle, before.id);
}

/** Change a memory's text. */
export function editRecord(uid: string, text: string): MemoryRecord | undefined {
  return tx((handle) => {
    const r = change(handle, uid, { text: text.trim() });
    if (r) journal(handle, 'edit', r);
    return r;
  });
}

/** Save `input` as the memory that replaces `oldUid` (moved city, changed preference). The old one stays in history. */
export function supersedeRecord(oldUid: string, input: NewRecord): MemoryRecord {
  return tx((handle) => {
    const next = insertRecord(handle, input);
    journal(handle, 'add', next);
    const old = change(handle, oldUid, { status: 'superseded', supersededBy: next.uid });
    if (old) journal(handle, 'supersede', old);
    return next;
  });
}

function setStatus(uid: string, from: MemoryRecord['status'][], to: MemoryRecord['status'], op: MemoryOp): boolean {
  return tx((handle) => {
    const current = handle.prepare('SELECT status FROM memories WHERE uid = ?').get(uid) as
      | { status: string }
      | undefined;
    if (!current || !from.includes(current.status as MemoryRecord['status'])) return false;
    const r = change(handle, uid, { status: to, ...(to === 'active' ? { supersededBy: null } : {}) });
    if (r) journal(handle, op, r);
    return !!r;
  });
}

/** Forget a memory: a soft delete, so it leaves recall and the prompt but stays in history and can be restored. */
export function forgetRecord(uid: string): boolean {
  return setStatus(uid, ['active'], 'deleted', 'delete');
}

/** Bring back a forgotten or superseded memory. */
export function restoreRecord(uid: string): boolean {
  return setStatus(uid, ['deleted', 'superseded'], 'active', 'restore');
}

/** Active memories, newest first: all of them, or the newest `limit`. A negative LIMIT is none in SQLite. */
export function activeRecords(limit = -1): MemoryRecord[] {
  return (
    getDb()
      .prepare(`SELECT * FROM memories WHERE status = 'active' ORDER BY created DESC, id DESC LIMIT ?`)
      .all(limit) as unknown as Row[]
  ).map(toRecord);
}

/** Every event for one memory, oldest first. */
export function recordHistory(memoryUid: string): MemoryEvent[] {
  return (
    getDb()
      .prepare('SELECT * FROM memory_events WHERE memory_uid = ? ORDER BY seq')
      .all(memoryUid) as unknown as EventRow[]
  ).map(toEvent);
}

/** The memory as it was just before event `seq`. */
function stateBefore(handle: Handle, memoryUid: string, seq: number): MemoryRecord | undefined {
  const r = handle
    .prepare('SELECT record FROM memory_events WHERE memory_uid = ? AND seq < ? ORDER BY seq DESC LIMIT 1')
    .get(memoryUid, seq) as { record: string } | undefined;
  return r && (JSON.parse(r.record) as MemoryRecord);
}

/**
 * The newest change that can be undone: of all, or only of those made under one device's name or to one memory. A
 * memory that replaced another began with that change, so it counts as one to both.
 */
export function newestUndoable(only: { origin?: string; memoryUid?: string } = {}): MemoryEvent | undefined {
  const { origin = null, memoryUid = null } = only;
  const row = getDb()
    .prepare(
      `SELECT * FROM memory_events WHERE reverted = 0 AND reverts IS NULL AND (?1 IS NULL OR origin = ?1)
       AND (?2 IS NULL OR memory_uid = ?2 OR (op = 'supersede' AND record ->> 'supersededBy' = ?2))
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(origin, memoryUid) as EventRow | undefined;
  return row && toEvent(row);
}

/**
 * Reverse the newest change of newestUndoable(only), and return it. The reversal is journaled as ordinary events (so it
 * syncs like any change) marked as reverting the original, which is why a second undo reaches the change before
 * rather than undoing the undo. A supersede reverses both halves: the old memory comes back and its replacement goes.
 */
export function undoNewest(only: { origin?: string; memoryUid?: string }): MemoryEvent | undefined {
  return tx((handle) => {
    const e = newestUndoable(only);
    if (!e) return;
    const revert = (uid: string, c: Change, op: MemoryOp) => {
      const r = change(handle, uid, c);
      if (r) journal(handle, op, r, e.uid);
    };
    const before = stateBefore(handle, e.memoryUid, e.seq);
    if (e.op === 'add') revert(e.memoryUid, { status: 'deleted' }, 'delete');
    if (e.op === 'edit' && before) revert(e.memoryUid, { text: before.text }, 'edit');
    if (e.op === 'delete') revert(e.memoryUid, { status: 'active' }, 'restore');
    if (e.op === 'restore' && before)
      revert(e.memoryUid, { status: before.status, supersededBy: before.supersededBy }, 'delete');
    if (e.op === 'supersede') {
      if (e.record.supersededBy) {
        revert(e.record.supersededBy, { status: 'deleted' }, 'delete');
        handle
          .prepare(`UPDATE memory_events SET reverted = 1 WHERE memory_uid = ? AND op = 'add'`)
          .run(e.record.supersededBy);
      }
      revert(e.memoryUid, { status: 'active', supersededBy: null }, 'restore');
    }
    handle.prepare('UPDATE memory_events SET reverted = 1 WHERE seq = ?').run(e.seq);
    return e;
  });
}

/** Reverse this device's newest change that hasn't been undone, and return it. */
export const undoLastEvent = (origin: string): MemoryEvent | undefined => undoNewest({ origin });

/** Events after local seq `seq`, oldest first: the export and the server's sync feed. */
export function eventsAfter(seq: number, limit = 500): MemoryEvent[] {
  return (
    getDb()
      .prepare('SELECT * FROM memory_events WHERE seq > ? ORDER BY seq LIMIT ?')
      .all(seq, limit) as unknown as EventRow[]
  ).map(toEvent);
}

/** Events this device hasn't pushed to the cloud yet, oldest first. */
export function unsyncedEvents(): MemoryEvent[] {
  return (
    getDb().prepare('SELECT * FROM memory_events WHERE synced = 0 ORDER BY seq').all() as unknown as EventRow[]
  ).map(toEvent);
}

/** Note that the cloud has these events. */
export function markSynced(uids: string[]): void {
  if (!uids.length) return;
  tx((handle) => {
    const stmt = handle.prepare('UPDATE memory_events SET synced = 1 WHERE uid = ?');
    for (const uid of uids) stmt.run(uid);
  });
}

/**
 * Apply an event made elsewhere (sync or import): the memory takes the event's record, and the event joins the
 * journal with its own uid. Applying the same event again is a no-op that reports 'duplicate'. `synced` is kept as
 * the event carries it.
 */
export function applyEvent(e: MemoryEvent): 'applied' | 'duplicate' {
  return tx((handle) => {
    if (handle.prepare('SELECT 1 FROM memory_events WHERE uid = ?').get(e.uid)) return 'duplicate';
    const r = e.record;
    const exists = handle.prepare('SELECT id FROM memories WHERE uid = ?').get(e.memoryUid) as
      | { id: number }
      | undefined;
    if (exists) {
      const textNow = (handle.prepare('SELECT text FROM memories WHERE id = ?').get(exists.id) as { text: string })
        .text;
      handle
        .prepare(
          `UPDATE memories SET text = ?, kind = ?, source = ?, session_id = ?, sensitive = ?, status = ?,
           superseded_by = ?, updated = ? WHERE id = ?`,
        )
        .run(
          r.text,
          r.kind,
          r.source,
          r.sessionId,
          r.sensitive ? 1 : 0,
          r.status,
          r.supersededBy,
          r.updated,
          exists.id,
        );
      if (textNow !== r.text) handle.prepare('UPDATE memories SET embedding = NULL WHERE id = ?').run(exists.id);
    } else {
      handle
        .prepare(
          `INSERT INTO memories (uid, text, kind, source, session_id, sensitive, status, superseded_by, created, updated)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          e.memoryUid,
          r.text,
          r.kind,
          r.source,
          r.sessionId,
          r.sensitive ? 1 : 0,
          r.status,
          r.supersededBy,
          r.created,
          r.updated,
        );
    }
    handle
      .prepare(
        'INSERT INTO memory_events (uid, memory_uid, op, at, origin, record, synced) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(e.uid, e.memoryUid, e.op, e.at, e.origin, JSON.stringify(r), e.synced ? 1 : 0);
    return 'applied';
  });
}

/**
 * Make the memory match `record`, without a journal entry: after a pull, each memory takes the record of its latest
 * event in the server's order, even when that event was this device's own and already in the journal. That is how two
 * edits of one memory settle the same way on every device.
 */
export function restateRecord(memoryUid: string, record: MemoryRecord): void {
  tx((handle) => {
    const now = handle.prepare('SELECT id, text FROM memories WHERE uid = ?').get(memoryUid) as
      | { id: number; text: string }
      | undefined;
    if (!now) return;
    handle
      .prepare(
        'UPDATE memories SET text = ?, kind = ?, status = ?, superseded_by = ?, sensitive = ?, updated = ? WHERE id = ?',
      )
      .run(
        record.text,
        record.kind,
        record.status,
        record.supersededBy,
        record.sensitive ? 1 : 0,
        record.updated,
        now.id,
      );
    if (now.text !== record.text) handle.prepare('UPDATE memories SET embedding = NULL WHERE id = ?').run(now.id);
  });
}

/** Where this device is in its sync with `remote`: the server's last event seq and the episode times pushed and pulled. */
export interface SyncCursor {
  eventsAfter: number;
  episodesPushed: number;
  episodesPulled: number;
}

export function syncCursor(remote: string): SyncCursor {
  const r = getDb()
    .prepare('SELECT events_after, episodes_pushed, episodes_pulled FROM memory_sync WHERE remote = ?')
    .get(remote) as { events_after: number; episodes_pushed: number; episodes_pulled: number } | undefined;
  return {
    eventsAfter: r?.events_after ?? 0,
    episodesPushed: r?.episodes_pushed ?? 0,
    episodesPulled: r?.episodes_pulled ?? 0,
  };
}

export function saveSyncCursor(remote: string, c: SyncCursor): void {
  getDb()
    .prepare(
      `INSERT INTO memory_sync (remote, events_after, episodes_pushed, episodes_pulled) VALUES (?, ?, ?, ?)
       ON CONFLICT(remote) DO UPDATE SET events_after = excluded.events_after,
       episodes_pushed = excluded.episodes_pushed, episodes_pulled = excluded.episodes_pulled`,
    )
    .run(remote, c.eventsAfter, c.episodesPushed, c.episodesPulled);
}

/** Note that these memories went into a prompt: recall ranking and the Memory page read the counts. */
export function markUsed(uids: string[]): void {
  if (!uids.length) return;
  tx((handle) => {
    const stmt = handle.prepare('UPDATE memories SET last_used = ?, uses = uses + 1 WHERE uid = ?');
    const now = Date.now();
    for (const uid of uids) stmt.run(now, uid);
  });
}

/** How many of a session's messages automatic capture has read (0 when it hasn't run). */
export function capturedUpto(sessionId: string): number {
  const r = getDb().prepare('SELECT upto FROM memory_capture WHERE session_id = ?').get(sessionId) as
    | { upto: number }
    | undefined;
  return r?.upto ?? 0;
}

/** Move a session's capture cursor. */
export function setCapturedUpto(sessionId: string, upto: number): void {
  getDb()
    .prepare(
      'INSERT INTO memory_capture (session_id, upto) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET upto = excluded.upto',
    )
    .run(sessionId, upto);
}

/**
 * A conversation went on as a second copy, saved under `copy`: capture has read of it what it read of the first, up to
 * the `shared` messages both have. What the copy alone says is still to be read, and a fact forgotten since stays so.
 */
export function shareCaptured(first: string, copy: string, shared: number): void {
  setCapturedUpto(copy, Math.min(capturedUpto(first), shared));
}

/**
 * Hand what memory keeps about one session to another id: its capture cursor and its episode. For /clear in a client,
 * where the conversation keeps its id and the cleared one is saved under a new one (archiveSession): both belong to
 * the cleared conversation, and left on the live id the cursor would make capture skip the new conversation's first
 * messages, and its episode would be replaced by a summary of the new one. The episode's time moves forward, so sync
 * sends it again under its new id. Facts already captured keep the id they were captured under: a fact's session is
 * where it came from, and nothing reads it as a key. Statements only, so it runs inside the caller's transaction.
 */
export function moveSessionRecords(from: string, to: string): void {
  const handle = getDb();
  handle.prepare('UPDATE memory_capture SET session_id = ? WHERE session_id = ?').run(to, from);
  const held = handle.prepare('SELECT at FROM episodes WHERE session_id = ?').get(from) as { at: number } | undefined;
  if (!held) return;
  handle
    .prepare('UPDATE episodes SET session_id = ?, at = ? WHERE session_id = ?')
    .run(to, Math.max(Date.now(), held.at + 1), from);
  handle.prepare('UPDATE episodes_fts SET session_id = ? WHERE session_id = ?').run(to, from);
}
