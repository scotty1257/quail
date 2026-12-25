import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionToContinue, sessionToResume } from '../src/cli/session';
import type { CommandHost, PickItem } from '../src/interaction/slash';
import { cmdResume } from '../src/interaction/slash/session';
import * as store from '../src/store/db';

/** Stored messages that stop in the middle of a string, and ones that parse but are not a list of messages. */
const CUT = '[{"role":"user","content":"cut of';
const WRONG_SHAPE = '{"role":"user"}';
const CUT_ID = 'aaaa1111-0000-4000-8000-000000000000';
const SHAPE_ID = 'bbbb2222-0000-4000-8000-000000000000';
const GOOD_ID = 'cccc3333-0000-4000-8000-000000000000';
const SENTENCE = (id: string) =>
  `That conversation's saved messages are damaged and cannot be read. Delete it from the Conversations page, or run: quail sessions rm ${id.slice(0, 8)}`;

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(mkdtempSync(join(tmpdir(), 'quail-damaged-')), 'q.db'));
  store.closeDb();
});
afterEach(() => {
  store.closeDb();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Saves a conversation in `cwd`, each newer than the one before, then overwrites its stored messages. */
let saved = 0;
function save(id: string, o: { cwd?: string; title?: string | null; mode?: string; messages?: string } = {}) {
  saved += 1;
  const title = o.title === undefined ? `Title of ${id.slice(0, 4)}` : o.title;
  store.saveSession({ id, mode: o.mode ?? 'chat', model: 'm', title, cwd: o.cwd ?? '/p/site' }, [
    { role: 'user', content: 'hello' },
  ]);
  const db = store.getDb();
  db.prepare('UPDATE sessions SET updated = ? WHERE id = ?').run(Date.now() + saved * 1000, id);
  if (o.messages !== undefined) db.prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(o.messages, id);
}
const storedMessages = (id: string) =>
  (store.getDb().prepare('SELECT messages FROM sessions WHERE id = ?').get(id) as { messages: string }).messages;

/** Runs a CLI step that may stop quail: what it returned, or the exit code and what it wrote to stderr. */
function run<T>(step: () => T): { returned?: T; exit?: number; stderr: string } {
  let stderr = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw Object.assign(new Error('exit'), { exitCode: code });
  }) as never);
  try {
    return { returned: step(), stderr };
  } catch (e) {
    const exit = (e as { exitCode?: number }).exitCode;
    if (exit === undefined) throw e;
    return { exit, stderr: stripVTControlCharacters(stderr) };
  }
}

describe('quail -r <id> on a conversation whose saved messages are damaged', () => {
  it.each([
    ['do not parse', CUT_ID, CUT],
    ['are not a list of messages', SHAPE_ID, WRONG_SHAPE],
  ])('stops with the sentence when they %s', (_why, id, messages) => {
    save(id, { messages });
    for (const typed of [id, id.slice(0, 8), id.slice(0, 4)]) {
      expect(run(() => sessionToResume(typed))).toEqual({ exit: 1, stderr: `✗ ${SENTENCE(id)}\n` });
    }
    expect(storedMessages(id)).toBe(messages);
  });

  it('still resumes a healthy conversation, and says when no conversation matches', () => {
    save(GOOD_ID);
    save(CUT_ID, { messages: CUT });
    expect(run(() => sessionToResume('cccc3333')).returned).toMatchObject({
      id: GOOD_ID,
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(run(() => sessionToResume('dddd4444'))).toEqual({ exit: 1, stderr: '✗ No session matching dddd4444\n' });
  });
});

describe('quail -c when the newest conversation in the folder has nothing said in it', () => {
  it('carries on with the one before, since a terminal shows nothing of the messages that wait in it', () => {
    save(GOOD_ID);
    save(CUT_ID, { messages: '[]' });
    for (const mode of [undefined, 'chat'] as const)
      expect(run(() => sessionToContinue(mode, '/p/site')).returned).toMatchObject({ id: GOOD_ID });
  });
});

describe('quail -c when the newest conversation in the folder is damaged', () => {
  it('names that conversation, says the sentence, and does not carry on with an older one', () => {
    save(GOOD_ID);
    save(CUT_ID, { title: 'Lost notes', messages: CUT });
    expect(run(() => sessionToContinue(undefined, '/p/site'))).toEqual({
      exit: 1,
      stderr: `✗ The newest conversation in this folder is “Lost notes” (aaaa1111). ${SENTENCE(CUT_ID)}\n`,
    });
    expect(storedMessages(CUT_ID)).toBe(CUT);
  });

  it('names the mode it looked in, and a conversation that has no title', () => {
    save(GOOD_ID, { mode: 'chat' });
    save(SHAPE_ID, { mode: 'code', title: null, messages: WRONG_SHAPE });
    expect(run(() => sessionToContinue('code', '/p/site'))).toEqual({
      exit: 1,
      stderr: `✗ The newest code conversation in this folder is “untitled” (bbbb2222). ${SENTENCE(SHAPE_ID)}\n`,
    });
    // In chat mode the newest conversation is the healthy one.
    expect(run(() => sessionToContinue('chat', '/p/site')).returned).toMatchObject({ id: GOOD_ID });
  });

  it('carries on with the newest conversation when it is healthy, whatever older ones hold', () => {
    save(CUT_ID, { messages: CUT });
    save(GOOD_ID);
    save(SHAPE_ID, { cwd: '/p/elsewhere', messages: WRONG_SHAPE });
    expect(run(() => sessionToContinue(undefined, '/p/site')).returned).toMatchObject({ id: GOOD_ID });
    expect(run(() => sessionToContinue(undefined, '/p/nothing-here'))).toEqual({ returned: undefined, stderr: '' });
  });
});

describe('/resume on a conversation whose saved messages are damaged', () => {
  /** A command host whose picker chooses `choice`, with the calls that would switch the conversation recorded. */
  function hostChoosing(choice: string | undefined) {
    const calls = {
      notice: vi.fn(),
      pick: vi.fn(async (_question: { items: PickItem[] }) => choice),
      replaceSession: vi.fn(),
      resetTranscript: vi.fn(async () => {}),
    };
    const host = {
      session: () => ({ id: 'current', mode: 'chat' }),
      busy: () => false,
      ...calls,
    } as unknown as CommandHost;
    return { host, ...calls };
  }

  it.each([
    ['do not parse', CUT_ID, CUT],
    ['are not a list of messages', SHAPE_ID, WRONG_SHAPE],
  ])(
    'lists it, and choosing it says the sentence and leaves this conversation as it is (they %s)',
    async (_why, id, messages) => {
      save(GOOD_ID);
      save(id, { title: 'Lost notes', messages });
      const { host, notice, pick, replaceSession, resetTranscript } = hostChoosing(id);
      await cmdResume({ host, cmd: '/resume', args: '', arg: '', rest: [] });
      expect(pick.mock.calls[0][0].items.map((i) => [i.label, i.value])).toEqual([
        ['Lost notes', id],
        [`Title of ${GOOD_ID.slice(0, 4)}`, GOOD_ID],
      ]);
      expect(notice.mock.calls).toEqual([[SENTENCE(id), 'error']]);
      expect(replaceSession).not.toHaveBeenCalled();
      expect(resetTranscript).not.toHaveBeenCalled();
      expect(storedMessages(id)).toBe(messages);
    },
  );

  it('/resume <id> says the sentence too', async () => {
    save(CUT_ID, { messages: CUT });
    const { host, notice, pick, replaceSession, resetTranscript } = hostChoosing(undefined);
    await cmdResume({ host, cmd: '/resume', args: 'aaaa1111', arg: 'aaaa1111', rest: ['aaaa1111'] });
    expect(notice.mock.calls).toEqual([[SENTENCE(CUT_ID), 'error']]);
    expect(pick).not.toHaveBeenCalled();
    expect(replaceSession).not.toHaveBeenCalled();
    expect(resetTranscript).not.toHaveBeenCalled();
  });
});
