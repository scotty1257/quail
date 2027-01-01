/** The title of a card whose text the owner had quail throw away. */
export const THROWN_AWAY = 'Something quail has thrown away';
/** What such a card shows, and what its arguments are (initiative/forget.ts). */
export const EMPTIED = JSON.stringify({ title: THROWN_AWAY, rows: [] });
export const NO_ARGS = '{}';

/** Finds the trigger of a database from before the text of a card could go, which forbids that too. */
export const FROZE_ALL = "SELECT 1 FROM sqlite_schema WHERE name = 'effects_frozen' AND sql NOT LIKE '%new.args%'";

/**
 * The tables of the assistant that acts, run by initSchema (src/store/db.ts) each time a database is opened. Times are
 * milliseconds since 1970. They stand apart from the statements on them (assistant.ts) because db.ts loads this file:
 * it waits for SQLite while it loads, and in a bundle a second module that it loads and that loads it back would wait
 * for it for ever.
 */
export const ASSISTANT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS assistant_state (
    name TEXT PRIMARY KEY, value TEXT NOT NULL, changed INTEGER NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS sources (
    name TEXT PRIMARY KEY,
    state TEXT NOT NULL DEFAULT 'starting'
      CHECK (state IN ('starting', 'ok', 'limited', 'denied', 'offline', 'failed')),
    said TEXT,                          -- what is wrong and what to do, ready to show
    cursor TEXT,                        -- JSON, the source's own
    looked INTEGER, changed INTEGER NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL, external TEXT NOT NULL, rev TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,                 -- 'mail.new', 'event.changed', 'effect.done', ...
    at INTEGER NOT NULL,                -- when it happened, by the source
    got INTEGER NOT NULL,               -- when quail wrote the row
    who TEXT,                           -- a Writer code can stand behind, else NULL
    thread TEXT,
    title TEXT NOT NULL,
    body TEXT, data TEXT,               -- text; JSON read with the kind's zod schema
    label TEXT NOT NULL,
    trimmed INTEGER,
    UNIQUE (source, external, rev)
  );
  CREATE INDEX IF NOT EXISTS inbox_thread ON inbox(source, thread, id) WHERE thread IS NOT NULL;
  CREATE INDEX IF NOT EXISTS inbox_untrimmed ON inbox(got) WHERE trimmed IS NULL;
  CREATE TABLE IF NOT EXISTS inbox_readers (runner TEXT PRIMARY KEY, upto INTEGER NOT NULL) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    runner TEXT NOT NULL, ref TEXT NOT NULL DEFAULT '',
    woke TEXT NOT NULL DEFAULT '[]',    -- JSON list of inbox ids
    due INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'running', 'done', 'failed')),
    tries INTEGER NOT NULL DEFAULT 0,
    stops INTEGER NOT NULL DEFAULT 0,   -- how often a try was cut off: a crash, or the owner's own chat
    who TEXT CHECK (who IN ('owner', 'person')),   -- who waits for it; NULL: nobody
    said TEXT, made INTEGER NOT NULL, changed INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS jobs_fresh ON jobs(runner, ref) WHERE state = 'waiting' AND tries = 0;
  -- Not only the open ones: SQLite doesn't see that state = 'waiting' is one of a list, and would read the whole table.
  CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state, due);
  CREATE INDEX IF NOT EXISTS jobs_ref ON jobs(runner, ref);

  CREATE TABLE IF NOT EXISTS finds (      -- what a try has found so far, for the next one; gone when the job ends
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job INTEGER NOT NULL, heading TEXT NOT NULL, text TEXT NOT NULL, label TEXT NOT NULL, made INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS finds_job ON finds(job, id);

  CREATE TABLE IF NOT EXISTS waits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    runner TEXT NOT NULL, ref TEXT NOT NULL,
    grp TEXT NOT NULL DEFAULT '',       -- waits of one runner and ref with one grp end together
    match TEXT NOT NULL,                -- JSON Match
    since INTEGER NOT NULL,             -- only inbox rows after this id count
    until INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'met', 'passed', 'dropped')),
    met_by INTEGER, made INTEGER NOT NULL, changed INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS waits_open ON waits(until) WHERE state = 'open';

  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    job INTEGER, purpose TEXT NOT NULL, ref TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL, session TEXT,  -- the conversation's uid
    state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'done', 'failed', 'stopped')),
    label TEXT,                         -- what the run had read when it ended
    left_out TEXT NOT NULL DEFAULT '[]',-- JSON [{kind, count}]
    said TEXT, problem TEXT,
    started INTEGER NOT NULL, ended INTEGER
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS runs_started ON runs(started);

  CREATE TABLE IF NOT EXISTS spending (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL, run TEXT,
    what TEXT NOT NULL,                 -- 'run', 'triage', 'live', 'write', 'plan', 'judge', 'read'
    model TEXT NOT NULL, usd REAL       -- NULL: the provider did not say
  );
  CREATE INDEX IF NOT EXISTS spending_at ON spending(at);

  CREATE TABLE IF NOT EXISTS grants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, scope TEXT NOT NULL,
    reads_from TEXT NOT NULL,           -- JSON: "anyone" or a list of writers
    may_tell TEXT NOT NULL,             -- JSON list of data kinds
    mission TEXT,
    per_day INTEGER NOT NULL,
    said TEXT NOT NULL,                 -- the sentence the owner agreed to
    made INTEGER NOT NULL,
    made_on TEXT NOT NULL CHECK (made_on IN ('desktop', 'terminal')),
    expires INTEGER NOT NULL, ended INTEGER, ended_why TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS grants_live ON grants(kind, scope, coalesce(mission, '')) WHERE ended IS NULL;

  CREATE TABLE IF NOT EXISTS effects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE,
    cause TEXT NOT NULL,
    kind TEXT NOT NULL, scope TEXT NOT NULL,
    recipients TEXT NOT NULL,           -- JSON list
    tool TEXT NOT NULL, args TEXT NOT NULL,
    digest TEXT NOT NULL,
    shown TEXT NOT NULL,                -- JSON EffectShown
    control TEXT NOT NULL, content TEXT NOT NULL,   -- labels
    model TEXT NOT NULL,
    origin TEXT NOT NULL CHECK (origin IN ('chat', 'initiative', 'mission', 'recall', 'demonstration', 'live', 'tidy')),
    mission TEXT, job INTEGER, run TEXT, session TEXT,
    after INTEGER,                      -- the row this one replaces
    made INTEGER NOT NULL,
    not_before INTEGER,                 -- the owner said when it is to go out
    state TEXT NOT NULL CHECK (state IN ('waiting', 'held', 'sending', 'done', 'failed', 'unknown',
                                         'declined', 'edited', 'stopped', 'expired', 'undone')),
    why TEXT,                           -- why it asks, or what went wrong
    expires INTEGER NOT NULL, due INTEGER,
    decided INTEGER, decided_by TEXT CHECK (decided_by IN ('owner', 'grant', 'rule')),
    decided_on TEXT, grant_id INTEGER,
    changed INTEGER NOT NULL,
    receipt TEXT, wrong INTEGER,
    CHECK (state IN ('waiting', 'declined', 'edited', 'expired') OR decided_by IS NOT NULL),
    CHECK (decided_by IS NOT 'grant' OR grant_id IS NOT NULL)
  );
  CREATE INDEX IF NOT EXISTS effects_state ON effects(state, due);
  CREATE INDEX IF NOT EXISTS effects_record ON effects(kind, scope, changed);
  CREATE INDEX IF NOT EXISTS effects_grant ON effects(grant_id, decided) WHERE grant_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS effects_unasked ON effects(decided) WHERE decided_by = 'grant';
  CREATE INDEX IF NOT EXISTS effects_cause ON effects(cause);
  CREATE UNIQUE INDEX IF NOT EXISTS effects_same ON effects(digest) WHERE state = 'waiting';

  -- OR REPLACE deletes the row that is in the way of a unique index, and no trigger sees that. So these two look first
  -- whether there is one.
  CREATE TRIGGER IF NOT EXISTS effects_once BEFORE INSERT ON effects
  WHEN EXISTS (SELECT 1 FROM effects WHERE key = new.key OR id = new.id
    OR (state = 'waiting' AND digest = new.digest AND new.state = 'waiting'))
  BEGIN SELECT RAISE(ABORT, 'an effect is written once'); END;
  CREATE TRIGGER IF NOT EXISTS effects_alike BEFORE UPDATE OF state ON effects
  WHEN old.state <> 'waiting' AND new.state = 'waiting'
    AND EXISTS (SELECT 1 FROM effects WHERE state = 'waiting' AND digest = new.digest)
  BEGIN SELECT RAISE(ABORT, 'a card just like it waits already'); END;

  -- Not with the columns below: the id has other names (rowid), and UPDATE OF id doesn't see a change under those.
  CREATE TRIGGER IF NOT EXISTS effects_id BEFORE UPDATE ON effects WHEN old.id <> new.id
  BEGIN SELECT RAISE(ABORT, 'an effect is frozen once it is written'); END;
  -- One thing may change: the owner can have quail throw the text away once nothing comes of it (initiative/forget.ts).
  CREATE TRIGGER IF NOT EXISTS effects_frozen
  BEFORE UPDATE OF key, cause, kind, scope, recipients, tool, args, digest, shown, control, content, model, origin,
                   mission, job, run, session, after, made, not_before ON effects
  WHEN NOT (old.state IN ('expired', 'declined', 'edited', 'stopped')
    AND new.args = '${NO_ARGS}' AND new.shown = '${EMPTIED}'
    AND new.key IS old.key AND new.cause IS old.cause AND new.kind IS old.kind AND new.scope IS old.scope AND
    new.recipients IS old.recipients AND new.tool IS old.tool AND new.digest IS old.digest AND
    new.control IS old.control AND new.content IS old.content AND new.model IS old.model AND
    new.origin IS old.origin AND new.mission IS old.mission AND new.job IS old.job AND new.run IS old.run AND
    new.session IS old.session AND new.after IS old.after AND new.made IS old.made AND
    new.not_before IS old.not_before)
  BEGIN SELECT RAISE(ABORT, 'an effect is frozen once it is written'); END;

  CREATE TRIGGER IF NOT EXISTS effects_moves BEFORE UPDATE OF state ON effects
  WHEN old.state <> new.state AND NOT (
       (old.state = 'waiting' AND new.state IN ('held', 'declined', 'edited', 'expired'))
    OR (old.state = 'held'    AND new.state IN ('sending', 'waiting', 'stopped', 'expired'))
    OR (old.state = 'sending' AND new.state IN ('done', 'failed', 'unknown'))
    OR (old.state = 'unknown' AND new.state IN ('done', 'failed'))
    OR (old.state = 'done'    AND new.state = 'undone'))
  BEGIN SELECT RAISE(ABORT, 'an effect cannot make this move'); END;

  CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    runner TEXT NOT NULL, ref TEXT NOT NULL, run TEXT,
    text TEXT NOT NULL, choices TEXT NOT NULL DEFAULT '[]',
    otherwise TEXT,                     -- what quail does when nobody answers in time
    label TEXT NOT NULL,                -- whose words led to it
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'answered', 'lapsed')),
    answer TEXT, answered_on TEXT,
    until INTEGER NOT NULL, made INTEGER NOT NULL, changed INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS questions_open ON questions(until) WHERE state = 'open';

  CREATE TABLE IF NOT EXISTS drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,                 -- the effect it is for: 'mail.send', 'message.send'
    args TEXT NOT NULL, label TEXT NOT NULL,
    job INTEGER, run TEXT NOT NULL, made INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS phone_keys (   -- the passkeys whose yes this Mac believes (12.6)
    id TEXT PRIMARY KEY, public_key BLOB NOT NULL, device TEXT NOT NULL, made INTEGER NOT NULL
  ) WITHOUT ROWID;

  -- A later answer to an offer. No row: it may be offered.
  CREATE TABLE IF NOT EXISTS offer_answers (
    kind TEXT NOT NULL, scope TEXT NOT NULL,
    until INTEGER NOT NULL,             -- not offered before this time; never again is year 9999
    changed INTEGER NOT NULL,
    PRIMARY KEY (kind, scope)
  ) WITHOUT ROWID;

  -- What a look-up showed the model, by the small number it was shown with. What it says never changes: a thing that
  -- changed gets a new number, so a card can always say what quail saw.
  CREATE TABLE IF NOT EXISTS seen (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    what TEXT NOT NULL CHECK (what IN ('event', 'reminder')),
    external TEXT NOT NULL,             -- the app's own id
    data TEXT NOT NULL,                 -- JSON, canonical()
    label TEXT NOT NULL,
    at INTEGER NOT NULL,                -- last shown
    UNIQUE (what, external, data)
  );
`;
