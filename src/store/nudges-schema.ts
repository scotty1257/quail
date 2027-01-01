/**
 * The tables of what quail says by itself, run by initSchema (src/store/db.ts) after ASSISTANT_SCHEMA. Times are
 * milliseconds since 1970. They stand apart from the statements on them (nudges.ts) for the reason given in
 * assistant-schema.ts: what db.ts loads may not load it back.
 */
export const INITIATIVE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS nudges (     -- one row for each thing quail could say, also for what it kept to itself
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE,           -- a model's: the job's cause. Code's: what it is about, with its rev
    cause TEXT,                         -- the job's cause, by which its cards are found; NULL for what code made
    topic TEXT NOT NULL,                -- 'mail:<thread>', 'event:<external>', 'want:3'
    about TEXT,                         -- JSON About: the events it is about, as they were
    kind TEXT NOT NULL,                 -- a NudgeKind
    person TEXT,                        -- a Writer code can stand behind, else NULL
    title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL,                -- whose words led to it, and what it holds
    woke TEXT NOT NULL DEFAULT '[]',    -- JSON list of inbox ids
    want INTEGER, run TEXT,
    said TEXT NOT NULL,                 -- what the model or the rule answered: JSON NudgeSaid
    weighed TEXT,                       -- JSON NudgeWeighed, written when the channel is chosen
    channel TEXT CHECK (channel IN ('silent', 'digest', 'break', 'now')),
    state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'ready', 'shown', 'ended', 'silent')),
    ended_why TEXT CHECK (ended_why IN ('answered', 'withdrawn', 'expired')),
    at INTEGER NOT NULL,                -- when the thing happened
    after INTEGER,                      -- not before this
    by INTEGER,                         -- no use after this
    digest INTEGER,                     -- the summary it was in
    made INTEGER NOT NULL, shown INTEGER, changed INTEGER NOT NULL,
    reaction TEXT CHECK (reaction IN ('opened', 'closed', 'acted', 'done', 'quiet', 'sooner')),
    reacted INTEGER, reacted_on TEXT,
    trimmed INTEGER,
    CHECK (state = 'new' OR channel IS NOT NULL),
    CHECK ((state = 'ended') = (ended_why IS NOT NULL))
  );
  -- Not only the open ones: SQLite doesn't see that a state is one of a list, and would read the whole table.
  CREATE INDEX IF NOT EXISTS nudges_state ON nudges(state, made);
  CREATE INDEX IF NOT EXISTS nudges_topic ON nudges(topic, made);
  CREATE INDEX IF NOT EXISTS nudges_cause ON nudges(cause) WHERE cause IS NOT NULL;
  CREATE INDEX IF NOT EXISTS nudges_want ON nudges(want) WHERE want IS NOT NULL;

  CREATE TRIGGER IF NOT EXISTS nudges_moves BEFORE UPDATE OF state ON nudges
  WHEN old.state <> new.state AND NOT (
       (old.state = 'new'   AND new.state IN ('ready', 'silent', 'ended'))
    OR (old.state = 'ready' AND new.state IN ('shown', 'ended'))
    OR (old.state = 'shown' AND new.state IN ('ready', 'ended')))
  BEGIN SELECT RAISE(ABORT, 'a nudge cannot make this move'); END;

  CREATE TABLE IF NOT EXISTS notices (    -- every notification, whatever it is about: the day's limit counts here
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,                 -- 'waiting', 'held:41', 'source:mail', 'nudge:31'
    notice TEXT NOT NULL,               -- JSON AssistantNotice
    way TEXT CHECK (way IN ('sound', 'silent', 'bar', 'summary')),   -- NULL: it waits for its moment
    counts INTEGER NOT NULL DEFAULT 0,  -- 1: it used up one of the day's interruptions
    made INTEGER NOT NULL, went INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS notices_open ON notices(name) WHERE way IS NULL;
  CREATE INDEX IF NOT EXISTS notices_went ON notices(went) WHERE counts = 1;
  CREATE INDEX IF NOT EXISTS notices_name ON notices(name, id);

  CREATE TABLE IF NOT EXISTS wants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    words TEXT NOT NULL,                -- as the owner said it
    who TEXT,                           -- an address, a domain or a name it has to be from
    channel TEXT NOT NULL DEFAULT 'break' CHECK (channel IN ('digest', 'break', 'now')),
    again INTEGER NOT NULL DEFAULT 0,   -- 1: every time, 0: once
    missing_by INTEGER,                 -- also tells the owner when it has not happened by then
    label TEXT NOT NULL,                -- OWNER_SAID, and read back from here, never assumed
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'met', 'ended', 'lapsed')),
    until INTEGER NOT NULL,
    made INTEGER NOT NULL, changed INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS wants_open ON wants(id) WHERE state = 'open';

  CREATE TABLE IF NOT EXISTS tones (      -- how loud the owner wants something, by their own press
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL DEFAULT '',      -- '': of any kind
    person TEXT NOT NULL DEFAULT '',    -- '': from anyone. A Writer, '@<domain>' or 'event:<uid>'
    say TEXT NOT NULL CHECK (say IN ('unread', 'never', 'digest', 'sooner')),
    said TEXT NOT NULL,                 -- the sentence the owner sees
    nudge INTEGER, made INTEGER NOT NULL, ended INTEGER,
    replaced TEXT,                      -- JSON list of the words its press ended, by id: they come back with its end
    CHECK (kind <> '' OR person <> ''),
    CHECK (say <> 'unread' OR kind = '')
  );
  CREATE UNIQUE INDEX IF NOT EXISTS tones_live ON tones(kind, person) WHERE ended IS NULL;

  CREATE TABLE IF NOT EXISTS digests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slot TEXT NOT NULL UNIQUE,          -- '2026-12-28 08:00', the owner's clock
    since INTEGER NOT NULL,             -- it covers what came after this
    body TEXT NOT NULL,                 -- JSON DigestBody, made by code
    shown INTEGER NOT NULL, read INTEGER
  );

  CREATE TABLE IF NOT EXISTS correspondents (
    address TEXT PRIMARY KEY,           -- lower case
    name TEXT,
    written INTEGER NOT NULL,           -- how many mails the owner sent them
    last INTEGER NOT NULL
  ) WITHOUT ROWID;
`;
