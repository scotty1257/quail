import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { titleFrom } from '../src/agent/revise';
import * as store from '../src/store/db';
import { capturedUpto, setCapturedUpto } from '../src/store/memory';

const tempDb = () => join(mkdtempSync(join(tmpdir(), 'quail-db-')), 'quail.db');

afterEach(() => store.closeDb());

describe('getDb with a second quail process', () => {
  it('fails cleanly while another handle holds the write lock, then opens a complete database', () => {
    const path = tempDb();
    const other = new DatabaseSync(path);
    other.exec('PRAGMA journal_mode = WAL; CREATE TABLE other (x); BEGIN IMMEDIATE; INSERT INTO other VALUES (1);');
    expect(() => store.getDb(path, 50)).toThrow(/locked: another quail.*wait a minute, then start quail again/i);
    other.exec('COMMIT');
    other.close();
    // The failed attempt must not be cached: this call initialises a fresh handle with every table.
    const db = store.getDb(path);
    expect(() => db.prepare('SELECT COUNT(*) FROM sessions').get()).not.toThrow();
    const cols = (db.prepare('PRAGMA table_info(memories)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('embedding');
  });

  it('waits for a lock held briefly by another process instead of throwing', async () => {
    const path = tempDb();
    const { spawn } = await import('node:child_process');
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `const { DatabaseSync } = require('node:sqlite');
         const db = new DatabaseSync(${JSON.stringify(path)});
         db.exec('PRAGMA journal_mode = WAL; CREATE TABLE other (x); BEGIN IMMEDIATE; INSERT INTO other VALUES (1);');
         process.stdout.write('locked\\n');
         setTimeout(() => { db.exec('COMMIT'); db.close(); }, 400);`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((resolve) => holder.stdout.once('data', () => resolve()));
    const db = store.getDb(path);
    expect(() => db.prepare('SELECT COUNT(*) FROM sessions').get()).not.toThrow();
    await new Promise((resolve) => holder.once('exit', resolve));
  });

  // Switching a new file to WAL doesn't wait like other statements: SQLite says "locked" at once (#380).
  it('waits for another process that is making the same new database', async () => {
    const path = tempDb();
    const { spawn } = await import('node:child_process');
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `const { DatabaseSync } = require('node:sqlite');
         const db = new DatabaseSync(${JSON.stringify(path)});
         db.exec('BEGIN IMMEDIATE; CREATE TABLE other (x);');
         process.stdout.write('locked\\n');
         setTimeout(() => { db.exec('COMMIT'); db.close(); }, 400);`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((resolve) => holder.stdout.once('data', () => resolve()));
    expect(() => store.getDb(path, 50)).toThrow(/locked/);
    expect(store.getDb(path).prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    await new Promise((resolve) => holder.once('exit', resolve));
  });

  it('waits longer while it opens than for a write later on', () => {
    const waits: number[] = [];
    const exec = DatabaseSync.prototype.exec;
    // What is in force when the schema is brought up to date, which another process may be doing just now.
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'BEGIN IMMEDIATE') waits.push(Number(this.prepare('PRAGMA busy_timeout').get()?.timeout));
      return exec.call(this, sql);
    });
    const db = store.getDb(tempDb());
    vi.restoreAllMocks();
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(30_000);
    expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
  });

  it('names the conversations of an older version, each differently, and leaves the names there are', () => {
    const path = tempDb();
    const older = new DatabaseSync(path);
    older.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, model TEXT NOT NULL, title TEXT, cwd TEXT NOT NULL,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, messages TEXT NOT NULL DEFAULT '[]', uid TEXT)`);
    const add = older.prepare("INSERT INTO sessions VALUES (?, 'chat', 'm', NULL, '/', 1, 1, '[]', ?)");
    add.run('a', null);
    add.run('b', null);
    add.run('c', 'named');
    older.close();
    const rows = store.getDb(path).prepare('SELECT uid, rev FROM sessions ORDER BY id').all();
    expect(rows[2].uid).toBe('named');
    const names = rows.flatMap(({ uid, rev }) => [uid, rev]);
    expect(names).not.toContain(null);
    expect(new Set(names).size).toBe(6);
  });

  it('forgets which conversations were open in engines that were killed, and keeps those of running ones', () => {
    const path = tempDb();
    const db = store.getDb(path);
    const note = db.prepare('INSERT INTO open_conversations (engine, uid, pid) VALUES (?, ?, ?)');
    note.run('killed', 'one', spawnSync('true').pid);
    note.run('running', 'two', process.ppid);
    // An earlier process that had the id this one has now.
    note.run('earlier', 'three', process.pid);
    store.closeDb();
    const left = store.getDb(path).prepare('SELECT engine FROM open_conversations').all();
    expect(left).toEqual([{ engine: 'running' }]);
  });

  it('tolerates a column another process added first', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (a)');
    store.addColumn(db, 't', 'b', 'BLOB');
    expect(() => store.addColumn(db, 't', 'b', 'BLOB')).not.toThrow();
    db.close();
  });
});

describe('session id prefixes are matched literally', () => {
  const save = (id: string) =>
    store.saveSession({ id, mode: 'chat', model: 'm', title: id, cwd: '/x' }, [{ role: 'user', content: 'hi' }]);

  it('does not treat % or _ in a prefix as wildcards', () => {
    store.getDb(tempDb());
    save('aaaa1111');
    save('bbbb2222');
    expect(store.loadSession('%')).toBeUndefined();
    expect(store.loadSession('a_aa')).toBeUndefined();
    expect(store.deleteSessions(['%%%%']).deleted).toBe(0);
    expect(store.deleteSessions(['____']).deleted).toBe(0);
    expect(store.sessionStats().count).toBe(2);
    expect(store.loadSession('aaaa')?.id).toBe('aaaa1111');
    expect(store.deleteSessions(['bbbb']).deleted).toBe(1);
  });

  it('searches for a backslash literally', async () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'cccc3333', mode: 'chat', model: 'm', title: 'open C:\\Users\\me', cwd: '/x' }, []);
    save('dddd4444');
    expect((await store.searchSessions('C:\\Users')).map((s) => s.id)).toEqual(['cccc3333']);
    expect(await store.searchSessions('\\%')).toEqual([]);
  });
});

describe('a session whose saved messages are damaged', () => {
  /** Stored messages that stop in the middle of a string, and ones that parse but are not a list of messages. */
  const CUT = '[{"role":"user","content":"cut of';
  const WRONG_SHAPE = '{"role":"user"}';
  const save = (id: string, messages?: string) => {
    store.saveSession({ id, mode: 'chat', model: 'm', title: id, cwd: '/x' }, [{ role: 'user', content: 'hi' }]);
    if (messages !== undefined)
      store.getDb().prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(messages, id);
  };
  const savedIds = () =>
    store
      .listSessions(undefined, 50)
      .map((r) => r.id)
      .sort();

  it('is found and deleted by its whole id, without its messages being read', () => {
    store.getDb(tempDb());
    save('aaaa1111', CUT);
    save('bbbb2222', WRONG_SHAPE);
    save('cccc3333');
    expect(() => store.loadSession('aaaa1111')).toThrow();
    expect(['aaaa1111', 'bbbb2222', 'cccc3333'].map(store.hasSession)).toEqual([true, true, true]);
    expect(store.deleteSessionsById(['aaaa1111', 'bbbb2222'])).toBe(2);
    expect(savedIds()).toEqual(['cccc3333']);
  });

  it('is renamed, since a rename touches only the title', () => {
    store.getDb(tempDb());
    save('aaaa1111', CUT);
    expect(store.renameSession('aaaa1111', 'Lost notes')).toBe(true);
    expect(store.listSessions(undefined, 5)).toMatchObject([{ id: 'aaaa1111', title: 'Lost notes' }]);
  });

  it('is deleted by quail sessions rm, by a prefix of its id', async () => {
    store.getDb(tempDb());
    save('aaaa1111', CUT);
    save('bbbb2222', WRONG_SHAPE);
    save('cccc3333');
    const { sessionsCommand } = await import('../src/cli/sessions');
    const said: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...words) => void said.push(words.join(' ')));
    try {
      sessionsCommand({} as never, { rest: ['rm', 'aaaa', 'bbbb2222'] } as never);
    } finally {
      log.mockRestore();
    }
    expect(said).toEqual(['Deleted 2 sessions.']);
    expect(savedIds()).toEqual(['cccc3333']);
  });
});

describe('a session is found and deleted by its whole id', () => {
  const save = (id: string) =>
    store.saveSession({ id, mode: 'chat', model: 'm', title: id, cwd: '/x' }, [{ role: 'user', content: 'hi' }]);

  it('matches the id as it is written: no prefix, no wildcard, no other case', () => {
    store.getDb(tempDb());
    save('abcd1111');
    save('abcd1111-longer');
    const near = ['abcd', 'abcd111', 'abcd1111-', '%', 'abcd____', 'abcd1111%', 'ABCD1111', 'abcd1111 ', 'abcd1111\0'];
    expect(near.filter(store.hasSession)).toEqual([]);
    expect(store.deleteSessionsById(near)).toBe(0);
    expect(store.sessionStats().count).toBe(2);
    // The shorter id is its own session, not a prefix of the longer one.
    expect(store.hasSession('abcd1111')).toBe(true);
    expect(store.deleteSessionsById(['abcd1111', 'abcd1111', 'nobody'])).toBe(1);
    expect(store.listSessions(undefined, 5).map((r) => r.id)).toEqual(['abcd1111-longer']);
  });
});

describe('deleting a session takes its capture cursor with it', () => {
  // The cursor (how many of a session's messages automatic memory capture has read) means something only while
  // the session is saved; nothing else reads it. The episode is memory, and stays: see the last test.
  const cursors = () =>
    (
      store.getDb().prepare('SELECT session_id FROM memory_capture ORDER BY session_id').all() as {
        session_id: string;
      }[]
    ).map((r) => r.session_id);
  function saved(...ids: string[]) {
    store.getDb(tempDb());
    for (const id of ids) {
      store.saveSession({ id, mode: 'chat', model: 'm', title: id, cwd: '/tmp' }, [{ role: 'user', content: 'hi' }]);
      setCapturedUpto(id, 1);
    }
  }

  it('by its whole id, as the Conversations page deletes', () => {
    saved('aaaa1111-keep', 'bbbb2222-gone', 'cccc3333-gone');
    expect(store.deleteSessionsById(['bbbb2222-gone', 'cccc3333-gone', 'bbbb2222'])).toBe(2);
    expect(cursors()).toEqual(['aaaa1111-keep']);
    expect(capturedUpto('aaaa1111-keep')).toBe(1);
  });

  it('by the start of its id, as quail sessions rm deletes, and not when the start names two', () => {
    saved('aaaa1111-keep', 'bbbb2222-gone', 'cccc3333-one', 'cccc3333-two');
    expect(store.deleteSessions(['bbbb2222', 'cccc3333']).deleted).toBe(1);
    expect(cursors()).toEqual(['aaaa1111-keep', 'cccc3333-one', 'cccc3333-two']);
  });

  it('when quail sessions prune deletes it for its age', () => {
    saved('aaaa1111-keep', 'bbbb2222-old', 'cccc3333-old');
    const tenDaysAgo = Date.now() - 10 * 86_400_000;
    store.getDb().prepare(`UPDATE sessions SET updated = ? WHERE id LIKE '%-old'`).run(tenDaysAgo);
    expect(store.pruneSessions(7)).toEqual({ deleted: 2, keptPinned: 0 });
    expect(cursors()).toEqual(['aaaa1111-keep']);
    expect(store.listSessions(undefined, 10).map((r) => r.id)).toEqual(['aaaa1111-keep']);
  });

  it('when its saved messages are damaged', () => {
    saved('aaaa1111-damaged');
    store.getDb().prepare(`UPDATE sessions SET messages = '[{"role":"user","content":"cut of'`).run();
    expect(store.deleteSessionsById(['aaaa1111-damaged'])).toBe(1);
    expect(cursors()).toEqual([]);
  });

  it('and leaves what quail remembers of the conversation: its episode', () => {
    saved('aaaa1111-gone');
    store
      .getDb()
      .prepare(
        `INSERT INTO episodes (session_id, title, summary, topics, mode, cwd, at) VALUES (?, 't', 's', '[]', 'chat', '/tmp', 1)`,
      )
      .run('aaaa1111-gone');
    expect(store.deleteSessionsById(['aaaa1111-gone'])).toBe(1);
    expect(store.getDb().prepare('SELECT session_id FROM episodes').all()).toEqual([{ session_id: 'aaaa1111-gone' }]);
  });
});

describe('a session id written in full means that session', () => {
  const save = (id: string, title = id) =>
    store.saveSession({ id, mode: 'chat', model: 'm', title, cwd: '/x' }, [{ role: 'user', content: title }]);

  it('loads the session with exactly that id, though a newer one has an id that starts with it', () => {
    store.getDb(tempDb());
    save('abcd1111');
    save('abcd1111-longer');
    store.getDb().prepare(`UPDATE sessions SET updated = updated + 1000 WHERE id = 'abcd1111-longer'`).run();
    expect(store.sessionIdFor('abcd1111')).toBe('abcd1111');
    expect(store.loadSession('abcd1111')?.id).toBe('abcd1111');
    // The start of an id that is nobody's whole id still means the newest session it starts.
    expect(store.sessionIdFor('abcd')).toBe('abcd1111-longer');
    expect(store.loadSession('abcd1111-')?.id).toBe('abcd1111-longer');
    expect(store.sessionIdFor('nobody')).toBeUndefined();
    expect(store.sessionIdFor('%')).toBeUndefined();
  });

  it('finds the id of a session whose saved messages are damaged, without reading them', () => {
    store.getDb(tempDb());
    save('abcd1111');
    store.getDb().prepare(`UPDATE sessions SET messages = 'not json'`).run();
    expect(store.sessionIdFor('abcd')).toBe('abcd1111');
  });
});

describe('searching sessions matches the text of messages, not their JSON', () => {
  it('finds quoted text as the user typed it, and ignores JSON keys', async () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'ssss7777', mode: 'chat', model: 'm', title: 'quoted', cwd: '/x' }, [
      { role: 'user', content: 'read "config" file' },
    ]);
    store.saveSession({ id: 'tttt8888', mode: 'chat', model: 'm', title: 'greeting', cwd: '/x' }, [
      { role: 'user', content: 'hello world' },
    ]);
    const ids = async (q: string) => (await store.searchSessions(q)).map((s) => s.id);
    expect(await ids('"config"')).toEqual(['ssss7777']);
    expect(await ids('read "config"')).toEqual(['ssss7777']);
    expect(await ids('role')).toEqual([]);
    expect(await ids('content')).toEqual([]);
    expect(await ids('hello')).toEqual(['tttt8888']);
  });

  it('still finds a session by its title', async () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'uuuu9999', mode: 'code', model: 'm', title: 'Fix parser', cwd: '/x' }, [
      { role: 'user', content: 'look at the lexer' },
    ]);
    expect((await store.searchSessions('parser')).map((s) => s.id)).toEqual(['uuuu9999']);
  });
});

describe('searching sessions finds the words in any case, in any alphabet', () => {
  const save = (id: string, title: string, content: string) =>
    store.saveSession({ id, mode: 'chat', model: 'm', title, cwd: '/x' }, [{ role: 'user', content }]);
  const ids = async (q: string) => (await store.searchSessions(q)).map((s) => s.id).sort();

  it.each([
    ['Cyrillic', 'Привет, Мир', 'привет, мир', ['привет, мир', 'ПРИВЕТ, МИР', 'Привет, Мир', 'пРиВеТ', 'мир']],
    ['umlauts', 'Ein Äpfel-Kuchen', 'ein äpfel-kuchen', ['äpfel', 'ÄPFEL', 'EIN ÄPFEL-KUCHEN', 'äPfEl-kUcHeN']],
    ['an accent inside a word', 'Une Idée Géniale', 'UNE IDÉE GÉNIALE', ['idée', 'IDÉE', 'une idée g', 'géniale']],
    // A sigma that ends a word has a small letter of its own, and one capital with the other.
    ['Greek', 'Ο ΛΌΓΟΣ ΑΥΤΌΣ', 'ο λόγος αυτός', ['λόγος', 'ΛΌΓΟΣ', 'λόγοσ', 'αυτός']],
  ])('%s: in a title and in a message', async (_name, one, other, searches) => {
    store.getDb(tempDb());
    save('title-1', one, 'hello');
    save('title-2', other, 'hello');
    save('words-1', 'Chat', `we said ${one} twice`);
    save('words-2', 'Chat', `we said ${other} twice`);
    save('neither', 'Chat', 'something else');
    for (const q of searches) expect(await ids(q), q).toEqual(['title-1', 'title-2', 'words-1', 'words-2']);
  });

  it.each([
    ['é, in a word with a capital', 'Une Idée géniale', 'idée'],
    ['й', 'Йога по утрам', 'йога'],
    ['Hangul', '서울 여행', '서울'],
  ])('finds %s, stored as one character or as a letter with its mark after it', async (_name, text, word) => {
    store.getDb(tempDb());
    const forms = ['NFC', 'NFD'].map((form) => text.normalize(form));
    for (const [i, form] of forms.entries()) {
      save(`title-${i}`, form, 'hello');
      save(`words-${i}`, 'Chat', `we said ${form} twice`);
    }
    save('neither', 'Chat', 'something else');
    for (const form of ['NFC', 'NFD']) {
      const hits = await store.searchSessions(word.normalize(form));
      expect(hits.map((r) => r.id).sort(), form).toEqual(['title-0', 'title-1', 'words-0', 'words-1']);
      // The line under a hit shows the words as they were written.
      const lines = Object.fromEntries(hits.map((r) => [r.id, r.snippet]));
      expect([lines['words-0'], lines['words-1']]).toEqual(forms.map((form) => `we said ${form} twice`));
    }
  });

  it.each([
    ['English letters', 'café', 'The café is open', 'The cafe by the door'],
    ['other letters', 'йога', 'Йога по утрам', 'иога'],
    ['Hangul', '서울', '서울 여행', '서점'],
  ])('looks for a mark after its letter only in a text that has that mark (%s)', async (_name, word, text, other) => {
    const db = store.getDb(tempDb());
    const [composed, marked] = ['NFC', 'NFD'].map((form) => text.normalize(form));
    save('composed', 'Chat', composed);
    save('marked', 'Chat', marked);
    save('neither', 'Chat', other.normalize('NFC'));
    // SQLite's own LIKE and GLOB, replaced to hear what is compared with what.
    const compared: [pattern: string, text: string][] = [];
    const compare = (pattern: unknown, said: unknown) => {
      compared.push([String(pattern), String(said)]);
      // As the patterns are written: %café% and *[йЙ][оО]…*, each set starting with the letter typed.
      const words = String(pattern).toLowerCase();
      const plain = words.replace(/\[(.)[^\]]*\]/gu, '$1').replace(/^[%*]|[%*]$/g, '');
      return String(said).toLowerCase().includes(plain) ? 1 : 0;
    };
    db.function('like', (pattern, said, _escape) => compare(pattern, said));
    db.function('glob', (pattern, said) => compare(pattern, said));
    expect(await ids(word)).toEqual(['composed', 'marked']);
    const isMarked = (pattern: string) => /\p{M}|[\u1100-\u11ff]/u.test(pattern);
    expect(compared.some(([pattern]) => !isMarked(pattern))).toBe(true);
    expect([...new Set(compared.flatMap(([pattern, said]) => (isMarked(pattern) ? [said] : [])))]).toEqual([marked]);
  });

  it('ends when it is no longer wanted', async () => {
    store.getDb(tempDb());
    for (let i = 0; i < 40; i++) save(`s-${i}`, 'Chat', 'a table');
    // The test's clock: every query takes a second, so the search makes way after each.
    let clock = 0;
    const timed = vi.spyOn(performance, 'now').mockImplementation(() => {
      clock += 1000;
      return clock;
    });
    const typedOver = new AbortController();
    const search = store.searchSessions('table', 50, typedOver.signal);
    typedOver.abort(new Error('Typed over.'));
    await expect(search.finally(() => timed.mockRestore())).rejects.toThrow('Typed over.');
    // One look at the clock as it starts, and one after its only query.
    expect(clock).toBe(2000);
    expect(await store.searchSessions('table', 50)).toHaveLength(40);
  });

  it('shows the words found, as they were written', async () => {
    store.getDb(tempDb());
    save('far', 'Chat', `${'раз два три '.repeat(80)}Большой ПРИВЕТ всем ${'раз два три '.repeat(80)}`);
    expect((await store.searchSessions('привет'))[0]?.snippet).toMatch(/^….* Большой ПРИВЕТ всем .*…$/);
  });

  it('takes % _ * ? and [ literally beside such letters', async () => {
    store.getDb(tempDb());
    save('percent', 'Chat', 'Рост 50% за год');
    save('under', 'Chat', 'Рост 50_ за год');
    save('star', 'Chat', 'Рост 50* за [год]?');
    expect(await ids('рост 50%')).toEqual(['percent']);
    expect(await ids('рост 50_')).toEqual(['under']);
    expect(await ids('рост 50*')).toEqual(['star']);
    expect(await ids('ЗА [ГОД]?')).toEqual(['star']);
    expect(await ids('за [а-я]')).toEqual([]);
    expect(await ids('рост 5?')).toEqual([]);
  });

  it('still leaves out what quail put in front of a message', async () => {
    store.getDb(tempDb());
    const context = '<context>\n- живёт в Москве (#3)\n</context>\n\n';
    save('added', 'Chat', `${context}what should I do?`);
    save('typed', 'Chat', `${context}стол в москве`);
    expect(await store.searchSessions('МОСКВЕ')).toMatchObject([{ id: 'typed', snippet: 'стол в москве' }]);
  });

  it('takes a very long pasted search, where SQLite refuses a long pattern', async () => {
    store.getDb(tempDb());
    const pasted = 'Привет, мир. '.repeat(10_000);
    save('short', 'Chat', 'Привет, мир.');
    save('pasted', 'Chat', pasted);
    expect(await ids(pasted.toLowerCase())).toEqual(['pasted']);
    expect(await ids('hello '.repeat(20_000))).toEqual([]);
  });
});

describe('searching sessions skips what quail added to a message', () => {
  /** The <context> chat mode puts in front of each message the owner sends, with one remembered fact in it. */
  const remembered = (fact: string) =>
    [
      '<context>',
      'Current time: Mon 14 Dec 2026, 09:00',
      'What you remember about the user:',
      `- ${fact} (#3)`,
      '</context>',
      '',
      '',
    ].join('\n');
  /** Saves a conversation last touched at `updated`, so the order of the hits is known. */
  const save = (id: string, updated: number, messages: { role: string; content: string }[], title = 'Untitled') => {
    store.saveSession({ id, mode: 'chat', model: 'm', title, cwd: '/x' }, messages);
    store.getDb().prepare('UPDATE sessions SET updated = ? WHERE id = ?').run(updated, id);
  };
  const ids = async (q: string, limit?: number) => (await store.searchSessions(q, limit)).map((r) => r.id);

  it('does not match a remembered fact in a message’s <context>, and matches the words typed or answered', async () => {
    store.getDb(tempDb());
    const fact = remembered('lives in Lisbon');
    save('ctx-only', 1, [
      { role: 'user', content: `${fact}what should I do this weekend?` },
      { role: 'assistant', content: 'A walk by the river.' },
    ]);
    save('typed', 2, [{ role: 'user', content: `${fact}book a table in Lisbon for Friday` }]);
    save('answered', 3, [
      { role: 'user', content: `${fact}where should we eat?` },
      { role: 'assistant', content: 'Try the tascas of Lisbon’s Alfama.' },
    ]);
    expect(await ids('lisbon')).toEqual(['answered', 'typed']);
  });

  it('finds words typed in a later message when an earlier one has them only in its context, with that line', async () => {
    store.getDb(tempDb());
    const fact = remembered('lives in Lisbon');
    save('later', 1, [
      { role: 'user', content: `${fact}what should I do this weekend?` },
      { role: 'assistant', content: 'A walk by the river.' },
      { role: 'user', content: `${fact}and is the tram to Lisbon airport quick?` },
    ]);
    const [hit, ...rest] = await store.searchSessions('lisbon');
    expect(rest).toEqual([]);
    expect(hit).toMatchObject({ id: 'later', snippet: 'and is the tram to Lisbon airport quick?' });
  });

  it('does not match words only in git status, web results, an attached file or a reminder', async () => {
    store.getDb(tempDb());
    save('git', 1, [
      { role: 'user', content: '<git_status>\nbranch lisbon-trip, clean\n</git_status>\n\nfix the build' },
    ]);
    save('web', 2, [
      {
        role: 'user',
        content:
          '<web_results query="trams">\n[1] Lisbon trams\nURL: https://x\n</web_results>\nUse these.\n\nhow late?',
      },
    ]);
    save('file', 3, [
      {
        role: 'user',
        content: 'read @notes.md\n\n<attached_files>\n<file path="notes.md">Lisbon trip</file>\n</attached_files>',
      },
    ]);
    save('reminder', 4, [{ role: 'user', content: 'go on\n\n<reminder>\nThe trip is to Lisbon.\n</reminder>' }]);
    save('typed', 5, [{ role: 'user', content: '<git_status>\nclean\n</git_status>\n\nrename lisbon.ts' }]);
    expect(await ids('lisbon')).toEqual(['typed']);
  });

  it('still finds a conversation by its title when its messages hold the words only in their context', async () => {
    store.getDb(tempDb());
    save('titled', 1, [{ role: 'user', content: `${remembered('lives in Lisbon')}hello` }], 'Moving to Lisbon');
    const [hit, ...rest] = await store.searchSessions('lisbon');
    expect(rest).toEqual([]);
    expect(hit.id).toBe('titled');
    expect(hit).not.toHaveProperty('snippet');
  });

  it('returns as many real hits as the limit asks, however many newer conversations hold the words in context', async () => {
    store.getDb(tempDb());
    const fact = remembered('lives in Lisbon');
    for (let n = 1; n <= 3; n++) save(`real${n}`, n, [{ role: 'user', content: `${fact}flights to Lisbon ${n}` }]);
    for (let n = 1; n <= 25; n++) save(`ctx${n}`, 100 + n, [{ role: 'user', content: `${fact}something else` }]);
    expect(await ids('lisbon', 2)).toEqual(['real3', 'real2']);
    expect(await ids('lisbon', 20)).toEqual(['real3', 'real2', 'real1']);
  });

  it('finds words only in a compaction summary, the one record left of the turns it replaced', async () => {
    store.getDb(tempDb());
    const summary =
      '<conversation_summary>\nTask: plan the Lisbon trip. Booked the flights.\n</conversation_summary>\n\n';
    save('summed', 1, [
      { role: 'user', content: `${summary}${remembered('likes trams')}what next?` },
      { role: 'assistant', content: 'The hotel.' },
    ]);
    const [hit, ...rest] = await store.searchSessions('lisbon');
    expect(rest).toEqual([]);
    expect(hit.id).toBe('summed');
    expect(hit.snippet).toContain('Task: plan the Lisbon trip.');
    // The <context> after the summary is still skipped, and so are the summary's own tags.
    expect(await ids('trams')).toEqual([]);
    expect(await ids('conversation_summary')).toEqual([]);
  });

  it('finds words in a ! command the owner ran and in its output, but not in the tags around them', async () => {
    store.getDb(tempDb());
    save('ran', 1, [
      {
        role: 'user',
        content: '<user_shell command="cat trip.txt" exit="0">\nFlights to Lisbon on Friday\n</user_shell>',
      },
      { role: 'assistant', content: 'Noted.' },
    ]);
    expect(await store.searchSessions('cat trip')).toMatchObject([
      { id: 'ran', snippet: '! cat trip.txt Flights to Lisbon on Friday' },
    ]);
    expect(await ids('lisbon')).toEqual(['ran']);
    expect(await ids('exit')).toEqual([]);
    expect(await ids('user_shell')).toEqual([]);
  });

  it('finds the line typed for a command, and shows it, though the message sent is what it stands for (#500)', async () => {
    store.getDb(tempDb());
    const command = (typedLine: unknown, content = 'Write a recipe for: crepes\nLong house rules.') =>
      [
        { role: 'user', content: 'hello' },
        { role: 'user', content, typedLine },
      ] as { role: string; content: string }[];
    save('typed', 1, command('/recipe crepes for Lisbon'));
    const hit = { id: 'typed', snippet: '/recipe crepes for Lisbon' };
    expect(await store.searchSessions('/recipe')).toMatchObject([hit]);
    // Words in both are shown as typed; words only in what was sent still find it.
    expect(await store.searchSessions('crepes')).toMatchObject([hit]);
    expect((await store.searchSessions('house rules'))[0].snippet).toContain('Long house rules.');
    expect(await ids('ЛИССАБОН')).toEqual([]);
    save('cyrillic', 2, command('/рецепт блины, Лиссабон'));
    expect(await ids('ЛИССАБОН')).toEqual(['cyrillic']);
    // Only a line typed for a user's message: not one that isn't text, nor one on another message.
    save('odd', 3, command({ note: 'zebra' }));
    save('other', 4, [{ role: 'assistant', content: 'Hi.', typedLine: 'zebra' } as { role: string; content: string }]);
    expect(await ids('zebra')).toEqual([]);
  });

  it('finds an edited command by the text it was changed to, and one saved without its line by what was sent', async () => {
    store.getDb(tempDb());
    const content = 'Write a recipe for: waffles';
    const edited = { role: 'user', content, ownWords: content, typedLine: '/recipe crepes\nwaffles' };
    save('edited', 1, [edited]);
    save('older', 2, [{ role: 'user', content }]);
    expect(await store.searchSessions('waffles')).toMatchObject([
      { id: 'older', snippet: content },
      { id: 'edited', snippet: content },
    ]);
    expect(await ids('/recipe')).toEqual([]);
  });

  it('does not match the reminder quail appended to a tool’s result, and matches the result itself', async () => {
    store.getDb(tempDb());
    const reminder = '\n\n<reminder>\nPLAN MODE (read-only): investigate with the plan tool\n</reminder>';
    save('listed', 1, [
      { role: 'user', content: 'what is in here?' },
      { role: 'assistant', content: '' },
      { role: 'tool', content: `notes.md\ntrip.txt${reminder}` },
    ]);
    expect(await ids('read-only')).toEqual([]);
    expect(await ids('plan tool')).toEqual([]);
    expect(await store.searchSessions('trip.txt')).toMatchObject([{ id: 'listed', snippet: 'notes.md trip.txt' }]);
  });

  it('does not match the <api_reference> quail appended to an automatic check or a tool’s result', async () => {
    store.getDb(tempDb());
    const hints = '\n\n<api_reference>\nuseState, useEffect\n</api_reference>';
    save('checked', 1, [
      { role: 'user', content: 'add the hook' },
      { role: 'tool', content: `wrote app.tsx\n\nerror: no member useStat${hints}` },
      {
        role: 'user',
        content: `[automatic check] \`tsc\` failed: no member useStat${hints}\n\n<reminder>\nr\n</reminder>`,
      },
    ]);
    expect(await ids('useEffect')).toEqual([]);
    expect(await ids('useStat')).toEqual(['checked']);
  });

  it('searches a crafted 1 MB message, many openings of a reminder and no closing tag, in well under a second', async () => {
    store.getDb(tempDb());
    const open = '\n\n<reminder>';
    save('crafted', 1, [{ role: 'user', content: `Lisbon${open.repeat(1_000_000 / open.length)}` }]);
    const start = performance.now();
    expect(await ids('lisbon')).toEqual(['crafted']);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

/** Where the words start at the latest: two lines of a phone hold about 70 letters, or 35 Chinese ones. */
const SHOWN_WITHIN = 25;

describe('a search hit in the messages carries the text around the words', () => {
  const words = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `w${from + i}`).join(' ');

  it('sends the start of the first message that holds them, with the words in it, about 120 characters long', async () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'snip0001', mode: 'chat', model: 'm', title: 'Trip', cwd: '/x' }, [
      { role: 'user', content: 'plan the trip' },
      { role: 'assistant', content: `${words(60)} the Passkey\n\nenrolment   link ${words(60, 100)}` },
      { role: 'user', content: 'a later passkey that is not the first' },
    ]);
    const [hit] = await store.searchSessions('passkey');
    expect(hit.snippet).toBeDefined();
    const snippet = hit.snippet ?? '';
    // Cut at both ends, between words, with the whitespace of the message run together.
    expect(snippet).toMatch(/^…w\d+ .* the Passkey enrolment link w\d+.*…$/);
    expect(snippet.length).toBeGreaterThan(100);
    expect(snippet.length).toBeLessThanOrEqual(124);
    // The words come soon, where a line cut to a narrow screen still shows them.
    expect(snippet.indexOf('Passkey')).toBeLessThanOrEqual(SHOWN_WITHIN);
  });

  it('cuts nothing from a short message, and gives more after the words when they open it', async () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'snip0002', mode: 'chat', model: 'm', title: 'Short', cwd: '/x' }, [
      { role: 'user', content: 'the lexer drops a token' },
    ]);
    store.saveSession({ id: 'snip0003', mode: 'chat', model: 'm', title: 'Long', cwd: '/x' }, [
      { role: 'user', content: `zebrafish ${words(80)}` },
    ]);
    const byId = Object.fromEntries((await store.searchSessions('lexer')).map((r) => [r.id, r.snippet]));
    expect(byId).toEqual({ snip0002: 'the lexer drops a token' });
    const [long] = await store.searchSessions('zebrafish');
    expect(long.snippet).toMatch(/^zebrafish w0 w1 .*…$/);
    expect((long.snippet ?? '').length).toBeGreaterThan(100);
  });

  it('sends none for a conversation found by its title, and none for a damaged one', async () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'snip0004', mode: 'chat', model: 'm', title: 'Passkey notes', cwd: '/x' }, [
      { role: 'user', content: 'the passkey again' },
    ]);
    store.saveSession({ id: 'snip0005', mode: 'chat', model: 'm', title: 'passkey lost', cwd: '/x' }, []);
    store
      .getDb()
      .prepare(`UPDATE sessions SET messages = '[{"role":"user","content":"passkey' WHERE id = ?`)
      .run('snip0005');
    const hits = await store.searchSessions('passkey');
    expect(hits.map((r) => r.id).sort()).toEqual(['snip0004', 'snip0005']);
    expect(hits.every((r) => !('snippet' in r))).toBe(true);
  });

  it('shows a message as quail shows it: words only in what quail put in front or after it are no hit', async () => {
    store.getDb(tempDb());
    const remembered = [
      '<context>',
      'Current time: Mon 14 Dec 2026, 09:00',
      'What you remember about the user:',
      '- lives in Lisbon (#3)',
      '</context>',
    ].join('\n');
    const attached = '\n\n<attached_files>\n<file path="notes.md">Lisbon trip, May</file>\n</attached_files>';
    store.saveSession({ id: 'snip0007', mode: 'chat', model: 'm', title: 'Weekend', cwd: '/x' }, [
      { role: 'user', content: `${remembered}\n\nwhat should I do this weekend?${attached}` },
      { role: 'assistant', content: 'A walk by the river.' },
    ]);
    store.saveSession({ id: 'snip0008', mode: 'chat', model: 'm', title: 'Dinner', cwd: '/x' }, [
      { role: 'user', content: `${remembered}\n\nbook a table in Lisbon for Friday${attached}` },
    ]);
    store.saveSession({ id: 'snip0009', mode: 'code', model: 'm', title: 'Branch', cwd: '/x' }, [
      { role: 'user', content: '<git_status>\nbranch lisbon-trip, clean\n</git_status>\n\nfix the build' },
    ]);
    const hits = await store.searchSessions('lisbon');
    // The other two hold the words only in what quail added, which the owner never typed.
    expect(hits.map((r) => r.id)).toEqual(['snip0008']);
    // The line is the message as typed, without the remembered fact in front of it or the file after it.
    expect(hits[0].snippet).toBe('book a table in Lisbon for Friday');
  });

  it('finds the words as typed: % and _ are not wildcards there either', async () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'snip0006', mode: 'chat', model: 'm', title: 'Odds', cwd: '/x' }, [
      { role: 'user', content: 'growth was 50% over plan' },
      { role: 'user', content: 'a 50_ or 50x reading' },
    ]);
    expect((await store.searchSessions('50%')).map((r) => r.snippet)).toEqual(['growth was 50% over plan']);
  });
});

describe('the text around a search hit', () => {
  it('is about 120 characters round the words, cut between words, with an ellipsis where it was cut', () => {
    const text = `${'alpha '.repeat(30)}needle ${'omega '.repeat(30)}`;
    const snippet = store.searchSnippet(text, 'needle') ?? '';
    expect(snippet.startsWith('…alpha')).toBe(true);
    expect(snippet.endsWith('omega…')).toBe(true);
    expect(snippet).toContain('needle');
    expect(snippet.length).toBeLessThanOrEqual(124);
  });

  it.each([
    ['at the end of a long message', `${'alpha '.repeat(30)}needle`],
    ['in the middle of one', `${'alpha '.repeat(30)}needle ${'omega '.repeat(30)}`],
    ['in one without spaces', `${'字'.repeat(150)}needle${'字'.repeat(150)}`],
  ])('has the words near its start when they are %s, so a narrow list shows them', (_, text) => {
    const snippet = store.searchSnippet(text, 'needle') ?? '';
    expect(snippet).toMatch(/^…[^…]/);
    expect(snippet.indexOf('needle')).toBeGreaterThan(5);
    expect(snippet.indexOf('needle')).toBeLessThanOrEqual(SHOWN_WITHIN);
  });

  it('finds the words in any case, and keeps the message’s own', () => {
    expect(store.searchSnippet('Use the PassKey here', 'passkey')).toBe('Use the PassKey here');
  });

  it('runs the whitespace of a message together, so the line reads as one', () => {
    expect(store.searchSnippet('one\n\n  two\tthree', 'two')).toBe('one two three');
  });

  it.each([0, 1])('never cuts an emoji in half at either end (%i letters off)', (n) => {
    const birds = '🪶'.repeat(150);
    const snippet = store.searchSnippet(`${birds}${'x'.repeat(n)}needle${birds}`, 'needle');
    expect(snippet).toMatch(/^…🪶.*needle.*🪶…$/u);
    expect(snippet).not.toMatch(/\p{Surrogate}/u);
  });

  it('prints as one plain line under a session, whatever the saved message holds', () => {
    const hit = { id: 's1', snippet: 'a \u001b[2J\u001b]0;title\u0007red \u202eneedle' } as store.SearchHit;
    expect(store.lineUnder(hit)).toBe('a red needle');
    expect(store.lineUnder({ ...hit, snippet: undefined, description: '\u001b[31mred' })).toBe('red');
    expect(store.lineUnder({ ...hit, snippet: undefined })).toBeUndefined();
  });

  it('is none when the text does not hold the words: a line without them would say they were there', () => {
    expect(store.searchSnippet('nothing to see here', 'passkey')).toBeUndefined();
    expect(store.searchSnippet('nothing to see here', '  ')).toBeUndefined();
  });
});

describe('searching sessions when one has damaged saved messages', () => {
  /** Stored messages that do not parse, and ones that parse but are not a list of messages. */
  const DAMAGED = [
    '[{"role":"user","content":"hello cut of',
    '',
    '{"role":"user","content":"hello"}',
    '"hello"',
    '7',
    'null',
    '["hello", 5, null, [], {"role":"user"}, {"role":"user","content":["hello"]}, {"content":{"text":"hello"}}]',
  ];
  const seed = () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'good1111', mode: 'chat', model: 'm', title: 'greeting', cwd: '/x' }, [
      { role: 'user', content: 'hello world' },
    ]);
    for (const [n, messages] of DAMAGED.entries()) {
      const id = `bad${n}-0000`;
      store.saveSession({ id, mode: 'chat', model: 'm', title: `Lost notes ${n}`, cwd: '/x' }, []);
      store.getDb().prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(messages, id);
    }
    store.saveSession({ id: 'good2222', mode: 'chat', model: 'm', title: 'later', cwd: '/x' }, [
      { role: 'user', content: 'nothing' },
      { role: 'assistant', content: 'hello again' },
    ]);
  };
  const ids = async (q: string) => (await store.searchSessions(q, 50)).map((s) => s.id).sort();

  it('finds the healthy sessions that match, whatever the damaged ones hold', async () => {
    seed();
    expect(await ids('hello')).toEqual(['good1111', 'good2222']);
    expect(await ids('nobody wrote this')).toEqual([]);
  });

  it('finds a damaged session by its title', async () => {
    seed();
    expect(await ids('lost notes')).toEqual(DAMAGED.map((_, n) => `bad${n}-0000`));
    expect(await ids('notes 3')).toEqual(['bad3-0000']);
  });
});

describe('loading a session whose saved messages are damaged', () => {
  /** Stored messages that do not parse, and ones that parse but are not a list of messages. */
  const DAMAGED: [why: string, messages: string][] = [
    ['cut in the middle of a string', '[{"role":"user","content":"cut of'],
    ['empty', ''],
    ['an object, not a list', '{"role":"user","content":"hello"}'],
    ['a string', '"hello"'],
    ['a number', '7'],
    ['null', 'null'],
    ['a list holding a string', '[{"role":"user","content":"hello"}, "hello"]'],
    ['a list holding null', '[null]'],
    ['a list holding a list', '[[]]'],
    ['a message with no content', '[{"role":"user"}]'],
    ['a message whose content is null', '[{"role":"user","content":"hello"},{"role":"assistant","content":null}]'],
    ['a message whose content is a list', '[{"role":"user","content":["hello"]}]'],
    ['a message with no role', '[{"content":"hello"}]'],
    // Tool calls are read by name wherever a conversation is resumed, replayed or sent: `call.function.name`.
    ['tool calls that are a string', '[{"role":"assistant","content":"","tool_calls":"x"}]'],
    ['tool calls that are an object', '[{"role":"assistant","content":"","tool_calls":{"function":{"name":"x"}}}]'],
    ['tool calls that are null', '[{"role":"assistant","content":"","tool_calls":null}]'],
    [
      'a tool call that is null',
      '[{"role":"assistant","content":"","tool_calls":[null]},{"role":"tool","content":"x"}]',
    ],
    ['a tool call with no function', '[{"role":"assistant","content":"","tool_calls":[{}]}]'],
    ['a tool call whose function is a string', '[{"role":"assistant","content":"","tool_calls":[{"function":"x"}]}]'],
    ['a tool call with no name', '[{"role":"assistant","content":"","tool_calls":[{"function":{"arguments":{}}}]}]'],
    [
      'a tool call whose name is not text',
      '[{"role":"assistant","content":"","tool_calls":[{"function":{"name":"x","arguments":{}}},{"function":{"name":7}}]}]',
    ],
  ];
  const save = (id: string, o: { title?: string; cwd?: string; messages?: string } = {}) => {
    store.saveSession({ id, mode: 'chat', model: 'm', title: o.title ?? id, cwd: o.cwd ?? '/x' }, [
      { role: 'user', content: 'hi' },
    ]);
    if (o.messages !== undefined)
      store.getDb().prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(o.messages, id);
  };
  /** What a call threw, or undefined when it returned. */
  const thrownBy = (run: () => unknown): unknown => {
    try {
      run();
    } catch (e) {
      return e;
    }
    return undefined;
  };

  // The sentence ends with the command and no full stop: a double or triple click copies to the end of the line, and
  // `quail sessions rm 1a2b3c4d.` matches no conversation.
  it('says the same sentence everywhere, ending with the command that deletes the conversation', () => {
    expect(store.damagedSessionText('1a2b3c4d-0000-4000-8000-000000000000')).toBe(
      "That conversation's saved messages are damaged and cannot be read. Delete it from the Conversations page, or run: quail sessions rm 1a2b3c4d",
    );
    const command = store.damagedSessionText('1a2b3c4d-0000-4000-8000-000000000000').split('run: ')[1];
    store.getDb(tempDb());
    save('1a2b3c4d-0000-4000-8000-000000000000', { messages: 'not json' });
    expect(command).toBe('quail sessions rm 1a2b3c4d');
    expect(store.deleteSessions(command.split(' ').slice(3))).toEqual({ deleted: 1, ambiguous: [], missing: [] });
  });

  it.each(DAMAGED)('loadSession throws DamagedSession for messages that are %s', (_why, messages) => {
    store.getDb(tempDb());
    save('aaaa1111-0000', { title: 'Lost notes', messages });
    const thrown = thrownBy(() => store.loadSession('aaaa1111'));
    expect(thrown).toBeInstanceOf(store.DamagedSession);
    expect(thrown).toMatchObject({
      id: 'aaaa1111-0000',
      title: 'Lost notes',
      message: store.damagedSessionText('aaaa1111-0000'),
    });
    // Nothing is repaired: the row is as it was.
    const row = store.getDb().prepare('SELECT messages FROM sessions').get() as { messages: string };
    expect(row.messages).toBe(messages);
  });

  it('loads a session whose messages are a list of messages, and one with none', () => {
    store.getDb(tempDb());
    save('aaaa1111');
    save('bbbb2222', { messages: '[]' });
    const full = '[{"role":"assistant","content":"","tool_calls":[{"function":{"name":"x","arguments":{}}}]}]';
    save('cccc3333', { messages: full });
    expect(store.loadSession('aaaa1111')?.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(store.loadSession('bbbb2222')?.messages).toEqual([]);
    expect(store.loadSession('cccc3333')?.messages).toEqual(JSON.parse(full));
  });

  it('latestSession throws for a damaged newest session, and never falls back to an older one', () => {
    store.getDb(tempDb());
    save('older000', { cwd: '/p' });
    save('newer111', { cwd: '/p', title: 'Lost notes', messages: '[{"role":"user","content":"cut of' });
    store.getDb().prepare(`UPDATE sessions SET updated = updated + 1000 WHERE id = 'newer111'`).run();
    // The caller asked for "the newest", not for this conversation, so the error says which one it found.
    for (const [mode, which] of [
      [undefined, 'The newest conversation in this folder is “Lost notes” (newer111).'],
      ['chat', 'The newest chat conversation in this folder is “Lost notes” (newer111).'],
    ] as const) {
      const thrown = thrownBy(() => store.latestSession(mode, '/p'));
      expect(thrown).toBeInstanceOf(store.DamagedSession);
      expect(thrown).toMatchObject({
        id: 'newer111',
        title: 'Lost notes',
        message: `${which} ${store.damagedSessionText('newer111')}`,
      });
    }
    // One with no title is named as the lists name it.
    store.getDb().prepare(`UPDATE sessions SET title = NULL WHERE id = 'newer111'`).run();
    expect(thrownBy(() => store.latestSession(undefined, '/p'))).toMatchObject({
      message: `The newest conversation in this folder is “untitled” (newer111). ${store.damagedSessionText('newer111')}`,
    });
    // A conversation asked for by its id is not introduced: the caller named it.
    expect(thrownBy(() => store.loadSession('newer111'))).toMatchObject({
      message: store.damagedSessionText('newer111'),
    });
    // Another folder's newest session is not this one's business.
    save('other222', { cwd: '/q' });
    expect(store.latestSession(undefined, '/q')?.id).toBe('other222');
  });

  it('latestSession loads the newest session itself, not a newer one whose id starts with its id', () => {
    store.getDb(tempDb());
    save('abcd', { cwd: '/p' });
    save('abcd-longer', { cwd: '/elsewhere' });
    store.getDb().prepare(`UPDATE sessions SET updated = updated + 1000 WHERE id = 'abcd-longer'`).run();
    expect(store.latestSession(undefined, '/p')?.id).toBe('abcd');
  });

  it('lists, describes and retitles damaged sessions without throwing', () => {
    store.getDb(tempDb());
    for (const [n, [, messages]] of DAMAGED.entries()) save(`bad${n}-0000`, { title: `<context> ${n}`, messages });
    expect(() => store.repairTitles(titleFrom)).not.toThrow();
    const rows = store.describeSessions(store.listSessions(undefined, 50));
    expect(rows).toHaveLength(DAMAGED.length);
    // A title is only ever words: nothing that was not a message's text became one.
    for (const row of rows) expect(row.title === null || row.title === 'hello').toBe(true);
  });

  it('marks every damaged session where sessions are listed, and no session that loads', () => {
    store.getDb(tempDb());
    expect(store.DAMAGED_DESCRIPTION).toBe('Its saved messages are damaged and cannot be read.');
    for (const [n, [, messages]] of DAMAGED.entries()) save(`bad${n}-0000`, { messages });
    save('good-hello', { title: 'A greeting', messages: '[{"role":"user","content":"What is the capital of Peru?"}]' });
    save('good-empty', { messages: '[]' });
    save('good-calls', {
      messages:
        '[{"role":"assistant","content":"","tool_calls":[{"function":{"name":"x"}}]},{"role":"tool","content":"y"}]',
    });
    const described = store.describeSessions(store.listSessions(undefined, 50));
    const marked = described.filter((r) => r.description === store.DAMAGED_DESCRIPTION).map((r) => r.id);
    expect(marked.sort()).toEqual(DAMAGED.map((_, n) => `bad${n}-0000`).sort());
    // What a list marks is what loading refuses, and nothing else.
    for (const row of described) {
      const refused = thrownBy(() => store.loadSessionById(row.id)) instanceof store.DamagedSession;
      expect(refused, row.id).toBe(row.description === store.DAMAGED_DESCRIPTION);
    }
    expect(described.find((r) => r.id === 'good-hello')?.description).toBe('What is the capital of Peru?');
  });
});

describe('pinned facts and summary are saved with the session', () => {
  const pinned = { task: 'add tabs', constraints: ['use tabs'], decisions: ['keep the API'], files: [], progress: '' };
  it('loads back the pinned facts and summary it was saved with', () => {
    store.getDb(tempDb());
    store.saveSession(
      { id: 'pppp1010', mode: 'code', model: 'm', title: 'pinned', cwd: '/x' },
      [{ role: 'user', content: 'hi' }],
      '',
      { pinned, summary: 'Task: add tabs' },
    );
    const row = store.loadSession('pppp1010');
    expect(row?.pinned).toEqual(pinned);
    expect(row?.summary).toBe('Task: add tabs');
  });

  it('loads a session saved without them (before this was kept) with no pinned facts', () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'qqqq1111', mode: 'chat', model: 'm', title: 'old', cwd: '/x' }, []);
    const row = store.loadSession('qqqq1111');
    expect(row?.pinned).toBeUndefined();
    expect(row?.summary).toBeUndefined();
  });

  it('loads undefined pinned facts when the stored JSON is damaged', () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'rrrr1212', mode: 'chat', model: 'm', title: 'bad', cwd: '/x' }, [], '', { pinned });
    store.getDb().prepare(`UPDATE sessions SET pinned = '{not json' WHERE id = ?`).run('rrrr1212');
    expect(store.loadSession('rrrr1212')?.pinned).toBeUndefined();
  });

  it('opens a database made before the pinned column existed, and loads its sessions', () => {
    const path = tempDb();
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, mode TEXT NOT NULL, model TEXT NOT NULL, title TEXT,
      cwd TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, messages TEXT NOT NULL DEFAULT '[]',
      egress TEXT)`);
    old.exec(`INSERT INTO sessions VALUES ('oldd0001', 'chat', 'm', 't', '/x', 1, 1, '[]', NULL)`);
    old.close();
    store.closeDb();
    store.getDb(path);
    const row = store.loadSession('oldd0001');
    expect(row?.title).toBe('t');
    expect(row?.pinned).toBeUndefined();
  });
});

describe('a reply its owner has not seen', () => {
  const save = (id: string) =>
    store.saveSession({ id, mode: 'chat', model: 'm', title: `Title of ${id}`, cwd: '/x' }, [
      { role: 'user', content: 'hi' },
    ]);
  const column = (id: string, name: 'uid' | 'updated') =>
    (store.getDb().prepare(`SELECT ${name} AS value FROM sessions WHERE id = ?`).get(id) as { value: never }).value;
  const unseen = () => store.unseenSessions().map((s) => s.id);

  it('is kept with the conversation until it is seen, and never moves it in the lists', () => {
    const path = tempDb();
    store.getDb(path);
    save('seen0001');
    store.getDb().prepare('UPDATE sessions SET updated = 1000 WHERE id = ?').run('seen0001');
    expect(store.unseenSessions()).toEqual([]);
    expect(store.markUnseen(column('seen0001', 'uid'))).toBe(true);
    expect(store.unseenSessions()).toEqual([{ id: 'seen0001', title: 'Title of seen0001', cwd: '/x' }]);
    expect(column('seen0001', 'updated')).toBe(1000);
    // Another start of quail reads the same.
    store.closeDb();
    store.getDb(path);
    expect(unseen()).toEqual(['seen0001']);
    expect(store.markSeen('seen0001')).toBe(true);
    expect(unseen()).toEqual([]);
    expect(store.markSeen('seen0001')).toBe(false);
    expect(column('seen0001', 'updated')).toBe(1000);
  });

  it('lists the newest reply first', () => {
    store.getDb(tempDb());
    const now = vi.spyOn(Date, 'now');
    for (const [at, id] of ['seen0002', 'seen0003', 'seen0004'].entries()) {
      save(id);
      now.mockReturnValue(5000 + at);
      store.markUnseen(column(id, 'uid'));
    }
    now.mockReturnValue(9000);
    store.markUnseen(column('seen0002', 'uid'));
    now.mockRestore();
    expect(unseen()).toEqual(['seen0002', 'seen0004', 'seen0003']);
  });

  it('stays with the conversation when it is saved again or cleared, and goes with one that is deleted', () => {
    store.getDb(tempDb());
    save('seen0005');
    const uid = column('seen0005', 'uid');
    store.markUnseen(uid);
    save('seen0005');
    expect(unseen()).toEqual(['seen0005']);
    store.archiveSession('seen0005', 'seen0006');
    expect(unseen()).toEqual(['seen0006']);
    store.deleteSessionsById(['seen0006']);
    expect(unseen()).toEqual([]);
    expect(store.markUnseen(uid)).toBe(false);
  });

  it('finds them without reading the conversations', () => {
    store.getDb(tempDb());
    const plan = store.getDb().prepare(`EXPLAIN QUERY PLAN ${store.UNSEEN_SESSIONS}`).all() as { detail: string }[];
    expect(plan.map((step) => step.detail).join()).toContain('USING INDEX sessions_unseen');
    expect(plan.map((step) => step.detail).join()).not.toContain('TEMP B-TREE');
  });
});

describe('the conversations of one folder', () => {
  const save = (id: string, cwd: string, updated: number) => {
    store.saveSession({ id, mode: 'chat', model: 'm', title: id, cwd }, [{ role: 'user', content: 'hi' }]);
    store.getDb().prepare('UPDATE sessions SET updated = ? WHERE id = ?').run(updated, id);
  };

  it('are those saved under any of its paths, the newest first, with how many there are', () => {
    store.getDb(tempDb());
    for (const [id, cwd, at] of [
      ['cwd00001', '/x', 1],
      ['cwd00002', '/real/x', 2],
      ['cwd00003', '/x', 3],
      ['cwd00004', '/x/y', 4],
      ['cwd00005', '/X', 5],
    ] as const)
      save(id, cwd, at);
    const { total, latest } = store.sessionsIn(['/x', '/real/x'], 2);
    expect([total, latest.map((s) => s.id)]).toEqual([3, ['cwd00003', 'cwd00002']]);
    expect(store.sessionsIn(['/x', '/x'], 5).total).toBe(2);
    expect(store.sessionsIn(['/nowhere'], 5)).toEqual({ total: 0, latest: [] });
  });

  // A page asks for up to a hundred folders at once, and a look through the table reads a page of every row.
  it('are found by an index, not by looking through them all', () => {
    store.getDb(tempDb());
    const prepare = vi.spyOn(store.getDb(), 'prepare');
    store.sessionsIn(['/x', '/real/x'], 3);
    const asked = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    expect(asked).toHaveLength(2);
    for (const sql of asked) {
      const plan = store.getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
      expect(plan.map((step) => step.detail).join()).toMatch(/SEARCH sessions USING (COVERING )?INDEX sessions_cwd/);
    }
  });
});

describe('when a folder was last used', () => {
  // The list of projects asks it of each, and a row holds the whole conversation.
  it('is read from the index alone', () => {
    store.getDb(tempDb());
    const prepare = vi.spyOn(store.getDb(), 'prepare');
    expect(store.lastUseIn(['/x', '/real/x'])).toEqual({});
    const asked = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    expect(asked).toHaveLength(2);
    for (const sql of asked) {
      const plan = store.getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
      expect(plan.map((step) => step.detail).join()).toMatch(/SEARCH sessions USING COVERING INDEX sessions_cwd/);
    }
  });
});

describe('pinning a conversation to the top of the lists', () => {
  const save = (id: string, mode = 'chat') =>
    store.saveSession({ id, mode, model: 'm', title: id, cwd: '/x' }, [{ role: 'user', content: 'hi' }]);
  const updatedOf = (id: string) =>
    (store.getDb().prepare('SELECT updated FROM sessions WHERE id = ?').get(id) as { updated: number }).updated;

  it('keeps the time it was pinned apart from compaction’s pinned facts, and leaves the conversation’s time alone', () => {
    store.getDb(tempDb());
    save('pin00001');
    store.getDb().prepare('UPDATE sessions SET updated = 1000 WHERE id = ?').run('pin00001');
    vi.spyOn(Date, 'now').mockReturnValue(5000);
    expect(store.pinSession('pin00001', true)).toBe(true);
    expect(updatedOf('pin00001')).toBe(1000);
    expect(store.pinnedSessions().map((r) => [r.id, r.pinnedAt])).toEqual([['pin00001', 5000]]);
    // Compaction's pinned facts are another column, untouched.
    expect(store.loadSession('pin00001')?.pinned).toBeUndefined();
    // Pinning a pinned conversation keeps its place; unpinning clears it, and the time still stands.
    vi.spyOn(Date, 'now').mockReturnValue(9000);
    expect(store.pinSession('pin00001', true)).toBe(true);
    expect(store.pinnedSessions()[0].pinnedAt).toBe(5000);
    expect(store.pinSession('pin00001', false)).toBe(true);
    expect(store.pinnedSessions()).toEqual([]);
    expect(updatedOf('pin00001')).toBe(1000);
    vi.restoreAllMocks();
  });

  it('is kept by quail sessions prune however old, which says how many it kept for their pin', async () => {
    store.getDb(tempDb());
    for (const id of ['old00001', 'old00002', 'old00003', 'new00001']) save(id);
    store.pinSession('old00002', true);
    store.pinSession('old00003', true);
    store
      .getDb()
      .prepare(`UPDATE sessions SET updated = ? WHERE id LIKE 'old%'`)
      .run(Date.now() - 10 * 86_400_000);
    expect(store.pruneSessions(7)).toEqual({ deleted: 1, keptPinned: 2 });
    expect(
      store
        .listSessions(undefined, 10)
        .map((r) => r.id)
        .sort(),
    ).toEqual(['new00001', 'old00002', 'old00003']);
    // Unpinned, it goes with the next prune.
    store.pinSession('old00002', false);
    const { sessionsCommand } = await import('../src/cli/sessions');
    const said: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...words) => void said.push(words.join(' ')));
    try {
      sessionsCommand({} as never, { rest: ['prune', '7'] } as never);
    } finally {
      log.mockRestore();
    }
    expect(said).toEqual([
      'Deleted 1 session older than 7 days. Kept 1 pinned session that old: unpin it to let prune delete it.',
    ]);
    expect(
      store
        .listSessions(undefined, 10)
        .map((r) => r.id)
        .sort(),
    ).toEqual(['new00001', 'old00003']);
  });

  it('stays pinned when the conversation is saved again', () => {
    store.getDb(tempDb());
    save('pin00002');
    store.pinSession('pin00002', true);
    save('pin00002');
    expect(store.pinnedSessions().map((r) => r.id)).toEqual(['pin00002']);
  });

  it('lists the pinned ones most recently pinned first, in one mode when asked', () => {
    store.getDb(tempDb());
    save('pin00003', 'code');
    save('pin00004', 'chat');
    save('pin00005', 'chat');
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1);
    store.pinSession('pin00003', true);
    now.mockReturnValue(2);
    store.pinSession('pin00004', true);
    vi.restoreAllMocks();
    expect(store.pinnedSessions().map((r) => r.id)).toEqual(['pin00004', 'pin00003']);
    expect(store.pinnedSessions('code').map((r) => r.id)).toEqual(['pin00003']);
  });

  it('pins only the conversation saved under exactly that id', () => {
    store.getDb(tempDb());
    save('abcd1111');
    for (const near of ['abcd', 'abcd111', '%', 'abcd____', 'ABCD1111', 'abcd1111 ']) {
      expect(store.pinSession(near, true), near).toBe(false);
    }
    expect(store.pinnedSessions()).toEqual([]);
  });

  it('pins a conversation whose saved messages are damaged, without reading them', () => {
    store.getDb(tempDb());
    save('dmgd0001');
    store.getDb().prepare(`UPDATE sessions SET messages = '{not json' WHERE id = ?`).run('dmgd0001');
    expect(store.pinSession('dmgd0001', true)).toBe(true);
    expect(store.pinnedSessions().map((r) => r.id)).toEqual(['dmgd0001']);
  });
});
