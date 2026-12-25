import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SavedCopy, type Snapshot } from '../src/agent/savedcopy';
import * as store from '../src/store/db';

/*
 * A message that waited is noted as being sent from the moment it leaves the saved queue until its conversation is
 * saved with it (store.noteSending, #543). test/killed-engine.test.ts kills a real engine in between; these are the
 * cases a test can't bring about that way.
 */

let folder = '';
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'quail-sending-'));
  vi.stubEnv('QUAIL_DB', join(folder, 't.db'));
  store.closeDb();
});
afterEach(() => {
  store.closeDb();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

const words = (...said: string[]): store.SavedWords => ({
  messages: said.map((content) => ({ role: 'user', content })),
});
const about = store.aboutColumns({ mode: 'chat', model: 'small', title: 'first', egress: '' });
/** A saved conversation in which these messages wait; its uid. */
function waitingIn(queued: string | null = '[{"id":"b","text":"and the train"}]'): string {
  const { uid } = store.saveNewConversation({ id: 'chat', cwd: folder }, about, words('first'));
  store.changeQueue(uid, () => queued);
  return uid;
}
const queued = () => store.loadSessionById('chat')?.queued ?? null;
const HOTEL = '{"id":"a","text":"and the hotel"}';
const notes = () => store.getDb().prepare('SELECT id FROM sending_messages').all().length;
/** The note is another process's, which has this pid and made it then. */
const notedBy = (pid: number, since = Date.now()) =>
  store.getDb().prepare("UPDATE sending_messages SET sender = 'another', pid = ?, since = ?").run(pid, since);
const endedPid = () => spawnSync('true').pid;
/** What an engine that has the conversation open does at each change of its queue. */
const look = (uid: string) => store.changeQueue(uid, (kept) => kept);

describe('a message noted as being sent', () => {
  it('stays with the process that sends it, and with another that runs', () => {
    const uid = waitingIn();
    store.noteSending({ uid, id: 'a' }, HOTEL);
    look(uid);
    notedBy(process.ppid);
    look(uid);
    store.closeDb();
    expect(queued()).toBe('[{"id":"b","text":"and the train"}]');
    expect(notes()).toBe(1);
  });

  it('waits in front again once its process has ended', () => {
    const uid = waitingIn();
    store.noteSending({ uid, id: 'a' }, HOTEL);
    notedBy(endedPid());
    look(uid);
    expect(queued()).toBe(`[${HOTEL},{"id":"b","text":"and the train"}]`);
    expect(notes()).toBe(0);
  });

  it.each([null, 'damaged'])('waits alone where the queue was %s', (before) => {
    const uid = waitingIn(before);
    store.noteSending({ uid, id: 'a' }, HOTEL);
    notedBy(endedPid());
    look(uid);
    expect(queued()).toBe(`[${HOTEL}]`);
  });

  it('waits again after a restart of the machine, although another program has the pid', () => {
    const uid = waitingIn(null);
    store.noteSending({ uid, id: 'a' }, HOTEL);
    notedBy(process.ppid, 1000);
    look(uid);
    expect(queued()).toBe(`[${HOTEL}]`);
  });

  it('waits again when quail starts with the pid of the one that was killed', () => {
    const uid = waitingIn(null);
    store.noteSending({ uid, id: 'a' }, HOTEL);
    notedBy(process.pid);
    store.closeDb();
    expect(queued()).toBe(`[${HOTEL}]`);
  });

  it('can be taken again once it is back, also when its conversation is deleted after that', () => {
    const uid = waitingIn(null);
    store.claimMessage(uid, 'a');
    store.noteSending({ uid, id: 'a' }, HOTEL);
    notedBy(endedPid());
    look(uid);
    store.deleteSessionsById(['chat']);
    expect(store.claimMessage(uid, 'a')).toBe(true);
  });

  it('can be taken by a window that lists it still when its conversation was deleted before its process ended', () => {
    const uid = waitingIn(null);
    store.claimMessage(uid, 'a');
    store.noteSending({ uid, id: 'a' }, HOTEL);
    store.deleteSessionsById(['chat']);
    notedBy(endedPid());
    look(uid);
    expect(store.claimMessage(uid, 'a')).toBe(true);
  });

  it('counts among those that wait, for a list, as soon as its process has ended', () => {
    const uid = waitingIn(null);
    store.noteSending({ uid, id: 'a' }, HOTEL);
    expect(store.queuedCounts().get('chat')).toBeUndefined();
    notedBy(endedPid());
    expect(store.queuedCounts().get('chat')).toBe(1);
    look(uid);
    expect(store.queuedCounts().get('chat')).toBe(1);
  });

  it('counts once beside those in the queue, not while a living process sends it, and with the database locked', () => {
    const uid = waitingIn();
    for (const id of ['a', 'c']) store.noteSending({ uid, id }, HOTEL);
    notedBy(process.ppid);
    expect(store.queuedCounts().get('chat')).toBe(1);
    notedBy(endedPid());
    const writer = new DatabaseSync(join(folder, 't.db'));
    writer.exec('BEGIN IMMEDIATE');
    const asked = performance.now();
    expect(store.queuedCounts().get('chat')).toBe(3);
    // The wait for the lock is seconds long.
    expect(performance.now() - asked).toBeLessThan(500);
    writer.exec('ROLLBACK');
    writer.close();
    look(uid);
    expect(store.queuedCounts().get('chat')).toBe(3);
  });

  it('is gone with a conversation that was deleted', () => {
    const uid = waitingIn();
    store.noteSending({ uid, id: 'a' }, HOTEL);
    store.deleteSessionsById(['chat']);
    notedBy(endedPid());
    look(uid);
    expect(notes()).toBe(0);
  });
});

describe('the save that puts it in the conversation', () => {
  let generation = 0;
  const snapshot = (...said: string[]): Snapshot => ({
    generation: ++generation,
    words: words(...said),
    about: { mode: 'chat', model: 'small', title: 'first', egress: '' },
    cwd: folder,
  });
  /** The conversation as a Session has it, with “and the hotel” in it and noted, and not saved with it yet. */
  function holding() {
    const copy = new SavedCopy('chat');
    copy.save(snapshot('first'));
    const uid = copy.uid ?? '';
    store.noteSending({ uid, id: 'a' }, HOTEL);
    copy.holds({ uid, id: 'a' });
    return copy;
  }

  it('ends the note', () => {
    holding().save(snapshot('first', 'and the hotel'));
    expect(notes()).toBe(0);
  });

  it('leaves the note when it fails, and the next one ends it', () => {
    const copy = holding();
    const fail = "BEFORE UPDATE OF messages ON sessions BEGIN SELECT RAISE(ABORT, 'disk full'); END";
    store.getDb().exec(`CREATE TRIGGER full_disk ${fail}`);
    copy.save(snapshot('first', 'and the hotel'));
    expect(copy.takeNotice()).toContain('disk full');
    expect(notes()).toBe(1);
    store.getDb().exec('DROP TRIGGER full_disk');
    copy.save(snapshot('first', 'and the hotel', 'and the train'));
    expect(notes()).toBe(0);
  });

  it('ends the note also when it is the first of the conversation that /clear began', () => {
    const uid = waitingIn(null);
    store.noteSending({ uid, id: 'a' }, HOTEL);
    const next = new SavedCopy('next');
    next.holds({ uid, id: 'a' });
    next.save(snapshot('and the hotel'));
    expect(notes()).toBe(0);
    expect(store.loadSessionById('next')?.messages).toHaveLength(1);
  });

  it('ends the note also when the conversation was deleted: the message was sent, and no other window may send it', () => {
    const copy = holding();
    store.deleteSessionsById(['chat']);
    copy.save(snapshot('first', 'and the hotel'));
    expect(notes()).toBe(0);
    store.noteSending({ uid: 'chat', id: 'b' }, HOTEL);
    copy.holds({ uid: 'chat', id: 'b' });
    copy.save(snapshot('first', 'and the hotel', 'and the train'));
    expect(notes()).toBe(0);
  });

  it('ends the note also when the conversation goes on as a second copy', () => {
    const copy = holding();
    store.getDb().exec("UPDATE sessions SET rev = 'changed elsewhere'");
    expect(copy.save(snapshot('first', 'and the hotel'))).toContain('second copy');
    expect(notes()).toBe(0);
  });
});
