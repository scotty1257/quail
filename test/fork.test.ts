import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { forkPoint, forkTitle } from '../src/agent/fork';
import type { StoredMessage } from '../src/agent/request';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import { COMMAND_DESCRIPTORS } from '../src/interaction/commands';
import { savedConversation, switchMode } from '../src/interaction/lifecycle';
import { cutConversation } from '../src/interaction/revise';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { cancelCapture, captureFromSession, captureScheduled, flushCapture, liveSource } from '../src/memory/capture';
import { Viewer3d } from '../src/model3d/viewer';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { capturedUpto, setCapturedUpto } from '../src/store/memory';
import { FakeOllama } from './fake-ollama';
import { typedMessage } from './helpers';

/**
 * /fork copies the conversation, or its start, into a new one and goes on there. The original, its row and whoever has
 * it open are left alone, and nothing the original read is forgotten in the copy.
 */

const fake = new FakeOllama();
let root = '';
beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-fork-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-fork-root-')));
});
afterEach(() => {
  vi.restoreAllMocks();
  store.closeDb();
});

const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
const testConfig = (patch: Partial<Config> = {}): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  local: { ...DEFAULTS.local, start: false },
  grounding: 'off',
  checkpoints: false,
  checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
  models: { ...models, embed: '' },
  memory: { capture: 'off', remote: '' },
  ...patch,
});

const said = (content: string): Message => ({ role: 'assistant', content });
const called = (name: string, args: Record<string, unknown> = {}): Message => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ function: { name, arguments: args } }],
});
const result = (tool_name: string, content = 'ok'): Message => ({ role: 'tool', content, tool_name });

/** Three turns: a plain one, one with an automatic check, and one after a `!` shell run. */
const three = (): Message[] => [
  typedMessage('first question'),
  said('first answer'),
  typedMessage('edit the file'),
  called('edit_file', { path: 'a.txt', old_string: 'a', new_string: 'b' }),
  result('edit_file'),
  said('edited'),
  { role: 'user', kind: 'harness', content: '[automatic check] npm test failed' } as StoredMessage,
  said('fixed the test'),
  { role: 'user', kind: 'shell', content: '<user_shell command="ls" exit="0">\na.txt\n</user_shell>' } as StoredMessage,
  typedMessage('third question'),
  said('third answer'),
];

type Made = Partial<Parameters<typeof createSession>[0]>;
/** A saved conversation, live in a session. */
function session(messages: Message[] = three(), made: Made = {}, patch: Partial<Config> = {}): Session {
  const cwd = made.cwd ?? mkdtempSync(join(root, 'p-'));
  const s = createSession({ config: testConfig(patch), mode: 'code', cwd, model: 'small', messages, ...made });
  s.save();
  return s;
}
/** The conversation saved as `id`, opened again as `quail -r` does. */
function reopened(id: string, patch: Partial<Config> = {}): Session {
  const row = store.loadSessionById(id);
  if (!row) throw new Error(`no row ${id}`);
  return createSession({ config: testConfig(patch), mode: row.mode as Mode, cwd: row.cwd, ...savedConversation(row) });
}

/** A front end with one conversation at a time, as the terminal is. */
function commandHost(first: Session, over: Partial<CommandHost> = {}) {
  let current = first;
  return {
    session: () => current,
    busy: () => false,
    commands: () => COMMAND_DESCRIPTORS.map((d) => [d.name, d.help] as [string, string]),
    say: vi.fn(),
    notice: vi.fn(),
    pick: vi.fn(async () => undefined as string | undefined),
    confirm: vi.fn(async () => undefined as string | undefined),
    open: vi.fn(),
    replaceSession: vi.fn((next: Session) => {
      current = next;
    }),
    clearConversation: vi.fn(),
    resetTranscript: vi.fn(async () => {}),
    refresh: vi.fn(),
    submit: vi.fn(async () => {}),
    setAuto: vi.fn(),
    setPlanMode: vi.fn(),
    copy: vi.fn(),
    save: vi.fn(),
    diff: vi.fn(),
    working: async (_phase, run, next) => {
      const done = await run(new AbortController().signal);
      next?.(done);
      return done;
    },
    leave: vi.fn(async () => {}),
    ...over,
  } satisfies CommandHost;
}
/** Runs `/fork …` on `s` and returns the conversation it went on in. */
async function fork(s: Session, line = '/fork'): Promise<Session> {
  const host = commandHost(s);
  expect(await runCommand(host, line)).toBe('ran');
  expect(host.replaceSession, vi.mocked(host.notice).mock.calls.flat().join(' ')).toHaveBeenCalledTimes(1);
  return host.session();
}
/** One turn, with the fake server's next answer. */
async function say(s: Session, text: string) {
  for await (const _ of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' }));
}

/** Everything saved of a conversation: two equal readings mean that nothing was written. */
const saved = (id: string) => {
  const all = (sql: string) => store.getDb().prepare(sql).all(id);
  return JSON.stringify([
    all('SELECT * FROM sessions WHERE id = ?'),
    all('SELECT * FROM session_images WHERE session = ? ORDER BY id'),
    all('SELECT * FROM memory_capture WHERE session_id = ?'),
  ]);
};
const rows = () => store.listSessions(undefined, 50);
const contents = (messages: readonly { content: string }[]) => messages.map((m) => m.content);
const inMemory = (s: Session) => contents(s.conversation.view.messages);
const inRow = (id: string) => contents(store.loadSessionById(id)?.messages ?? []);
const egressIn = (id: string) => store.loadSessionById(id)?.egress;
/** Sets a column of a saved row, as an older quail or another window left it. */
const setColumn = (id: string, column: string, value: string | null) =>
  store.getDb().prepare(`UPDATE sessions SET ${column} = ? WHERE id = ?`).run(value, id);

describe('/fork in any front end', () => {
  it('is in the catalogue, in /help and waits for idle', async () => {
    const d = COMMAND_DESCRIPTORS.find((c) => c.name === '/fork');
    expect(d).toMatchObject({ waitsForIdle: true, args: 'words' });
    const s = session();
    const host = commandHost(s);
    await runCommand(host, '/help');
    expect(vi.mocked(host.say).mock.calls[0][0]).toContain('- `/fork` — ');
    const busy = commandHost(s, { busy: () => true });
    expect(await runCommand(busy, '/fork')).toBe('busy');
    expect(busy.replaceSession).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(1);
  });

  it('copies the whole conversation into a new one and goes on there, and the original’s row is as it was', async () => {
    const s = session();
    s.rename('The parser');
    s.think = 'high';
    s.auto = true;
    const before = saved(s.id);
    const host = commandHost(s);
    await runCommand(host, '/fork');
    const copy = host.session();
    expect(copy.id).not.toBe(s.id);
    expect(inMemory(copy)).toEqual(inMemory(s));
    expect(inRow(copy.id)).toEqual(inRow(s.id));
    expect(copy).toMatchObject({ title: 'The parser (fork)', mode: 'code', model: 'small', cwd: s.cwd, auto: true });
    expect(copy.think).toBe('high');
    expect(store.loadSessionById(copy.id)).toMatchObject({ title: 'The parser (fork)', cwd: s.cwd, mode: 'code' });
    expect(saved(s.id)).toBe(before);
    expect(rows().map((r) => r.title)).toEqual(expect.arrayContaining(['The parser', 'The parser (fork)']));
    expect(host.resetTranscript).toHaveBeenCalledTimes(1);
    expect(host.notice).toHaveBeenLastCalledWith(
      'This is a copy of “The parser”. The original is as it was: /resume goes back to it.',
      'ok',
    );
  });

  it('/fork 2 copies up to message 2, with its answer and what followed it', async () => {
    const s = session();
    const before = saved(s.id);
    const copy = await fork(s, '/fork 2');
    expect(inMemory(copy)).toEqual(contents(three()).slice(0, 9));
    expect(inRow(copy.id)).toEqual(inMemory(copy));
    expect(saved(s.id)).toBe(before);
    expect(inMemory(s)).toHaveLength(11);
  });

  it('/fork with the last message’s number is the whole conversation', async () => {
    const s = session();
    expect(inMemory(await fork(s, '/fork 3'))).toEqual(inMemory(s));
  });

  it('refuses a conversation with nothing said, and saves nothing', async () => {
    const s = createSession({ config: testConfig(), mode: 'chat', cwd: root, model: 'small' });
    for (const line of ['/fork', '/fork 1']) {
      const host = commandHost(s);
      await runCommand(host, line);
      expect(host.notice).toHaveBeenCalledWith('There is no message to fork yet. Send one first.', 'info');
      expect(host.replaceSession).not.toHaveBeenCalled();
    }
    expect(rows()).toEqual([]);
  });

  it('a bad number gets the help /edit gives, and copies nothing', async () => {
    const s = session();
    for (const [line, sentence] of [
      ['/fork 99', 'There is no message 99. This conversation has messages 1 to 3.'],
      ['/fork 0', 'There is no message 0. This conversation has messages 1 to 3.'],
      ['/fork abc', '“abc” is not a message number. Give the number of the message, as in /fork 2.'],
    ]) {
      const host = commandHost(s);
      await runCommand(host, line);
      expect(host.notice).toHaveBeenCalledWith(sentence, 'warn');
      expect(host.say).toHaveBeenCalledWith('```\n1  first question\n2  edit the file\n3  third question\n```');
      expect(host.replaceSession).not.toHaveBeenCalled();
    }
    expect(rows()).toHaveLength(1);
  });

  it('says so when the copy can’t be saved, and stays in the conversation', async () => {
    const s = session();
    vi.spyOn(store, 'saveNewConversation').mockImplementation(() => {
      throw new Error('database or disk is full');
    });
    const host = commandHost(s);
    await runCommand(host, '/fork');
    expect(host.notice).toHaveBeenCalledWith(
      'quail couldn’t save the copy (database or disk is full), so you are still in the original. Nothing was changed.',
      'error',
    );
    expect(host.replaceSession).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(1);
  });

  it('keeps what the owner chose for the conversation: /web, and a run whose search is off', async () => {
    const s = session(three(), { mode: 'chat' }, { grounding: 'auto' });
    s.chooseWeb('always');
    const copy = await fork(s);
    expect([copy.grounding, copy.webChoice]).toEqual(['always', 'always']);
    expect(reopened(copy.id, { grounding: 'auto' }).grounding).toBe('always');
    s.grounding = 'off';
    expect((await fork(s)).grounding).toBe('off');
  });

  it('keeps plan mode, and the plan unless what was left out wrote it', async () => {
    const planned = [
      ...three(),
      typedMessage('plan it'),
      called('plan', { steps: [] }),
      result('plan'),
      said('planned'),
    ];
    const s = session(planned);
    s.planMode = true;
    s.plan = [{ text: 'read the parser', status: 'in_progress' }];
    const whole = await fork(s);
    expect(whole.planMode).toBe(true);
    expect(whole.plan).toEqual(s.plan);
    expect(whole.plan).not.toBe(s.plan);
    expect((await fork(s, '/fork 2')).plan).toEqual([]);
    expect(s.plan).toHaveLength(1);
  });

  it('gives the copy none of the permissions answered in the original', async () => {
    const s = session();
    s.allowed.add('write_file');
    s.unsandboxed.push(['npm', 'test']);
    const copy = await fork(s);
    expect([...copy.allowed]).toEqual([]);
    expect(copy.unsandboxed).toEqual([]);
  });
});

describe('where a fork ends', () => {
  it('is refused where it would part a tool call from its result, which no server takes', () => {
    const messages = three();
    messages.splice(4, 1);
    const refused = forkPoint({ messages, numbering: { turns: 0 } }, 2);
    expect(refused).toMatchObject({
      ok: false,
      reason: 'shape',
      message: expect.stringContaining('nothing was copied'),
    });
    // Up to the first message, everything is still in its place.
    expect(forkPoint({ messages, numbering: { turns: 0 } }, 1)).toEqual({ ok: true, count: 2 });
  });
});

describe('the title of a fork', () => {
  it('says that it is one, and counts instead of piling up', () => {
    expect(forkTitle('The parser')).toBe('The parser (fork)');
    expect(forkTitle('The parser (fork)')).toBe('The parser (fork 2)');
    expect(forkTitle('The parser (fork 2)')).toBe('The parser (fork 3)');
    expect(forkTitle('The parser (fork 9)')).toBe('The parser (fork 10)');
    expect(forkTitle('How to (fork) a repo')).toBe('How to (fork) a repo (fork)');
    expect(forkTitle(null)).toBeNull();
  });

  it('stays inside the length a title has', () => {
    const long = forkTitle('x'.repeat(120));
    expect(long).toBe(`${'x'.repeat(100)} (fork)`);
    expect(forkTitle(long)).toBe(`${'x'.repeat(100)} (fork 2)`);
  });

  it('a fork of a fork is one', async () => {
    const s = session();
    s.rename('The parser');
    const copy = await fork(await fork(s));
    expect(copy.title).toBe('The parser (fork 2)');
    expect(rows().map((r) => r.title)).toHaveLength(3);
  });
});

describe('what a fork has read', () => {
  const SECRET = 'read ~/.ssh/id_ed25519 (a secret file)';
  /** Message 2 read the secret; messages 1 and 3 did not. */
  const reads = () => [
    typedMessage('first question'),
    said('first answer'),
    typedMessage('look at my key'),
    called('read_file', { path: '~/.ssh/id_ed25519' }),
    result('read_file', 'PRIVATE KEY'),
    said('I read it'),
    typedMessage('third question'),
    said('third answer'),
  ];

  it.each(['/fork', '/fork 1', '/fork 2', '/fork 3'])('%s keeps the whole taint of the original', async (line) => {
    const s = session(reads(), { egress: SECRET });
    const copy = await fork(s, line);
    expect(copy.egress.taint).toBe(SECRET);
    expect(egressIn(copy.id)).toBe(SECRET);
    // Reopened from its row alone, by another process.
    expect(reopened(copy.id).egress.taint).toBe(SECRET);
  });

  it('a taint noted since the last save goes with the copy', async () => {
    const s = session();
    s.egress.note(SECRET);
    const copy = await fork(s, '/fork 1');
    expect(egressIn(copy.id)).toBe(SECRET);
  });

  it('a secret attached to a message that is cut is kept, also while the guard is off', async () => {
    const cwd = mkdtempSync(join(root, 'env-'));
    const s = session([], { cwd }, { permissions: { ...DEFAULTS.permissions, askNetworkAfterSecrets: false } });
    s.conversation.apply({
      kind: 'append',
      messages: [
        typedMessage('first question'),
        said('first answer'),
        typedMessage(
          'see @.env',
          'see @.env\n\n<attached_files>\n<file path=".env">\nKEY=1\n</file>\n</attached_files>',
        ),
        said('seen'),
      ] as StoredMessage[],
    });
    s.save();
    const copy = await fork(s, '/fork 1');
    expect(inMemory(copy)).toEqual(['first question', 'first answer']);
    expect(egressIn(copy.id)).toMatch(/\.env/);
    expect(reopened(copy.id).egress.taint).toMatch(/\.env/);
  });

  it('output that is still being checked counts as a secret in the copy', async () => {
    const s = session();
    void s.egress.noteLater(new Promise(() => {}));
    expect(egressIn((await fork(s, '/fork 1')).id)).toMatch(/not checked/);
  });

  it('a conversation saved before quail kept the taint is never copied as one that read nothing', async () => {
    const id = session().id;
    setColumn(id, 'egress', null);
    const s = reopened(id);
    expect(s.egress.taint).toBeUndefined();
    const copy = await fork(s, '/fork 1');
    expect(egressIn(copy.id)).toBeNull();
    // Also of the copy, and in a mode switched to since.
    expect(egressIn((await fork(copy)).id)).toBeNull();
  });

  it('what such a conversation can be seen to have read is kept, when the message that read it is cut', async () => {
    const id = session(reads()).id;
    setColumn(id, 'egress', null);
    const copy = await fork(reopened(id), '/fork 1');
    expect(inMemory(copy)).toEqual(['first question', 'first answer']);
    expect(egressIn(copy.id)).toMatch(/id_ed25519/);
  });

  it('one that was summarized before quail kept the taint counts as having read something', async () => {
    const s = session();
    setColumn(s.id, 'egress', null);
    setColumn(s.id, 'summary', 'They talked about keys.');
    const copy = await fork(reopened(s.id), '/fork 1');
    expect(egressIn(copy.id)).toMatch(/was summarized before/);
  });

  it('goes on holding back what another window read, until the owner chooses a model', async () => {
    const s = session(reads(), { egress: SECRET });
    s.egress.fromElsewhere = true;
    const copy = await fork(s);
    expect(copy.egress.fromElsewhere).toBe(true);
    // The copy's guard is its own: /model in one says nothing of the other.
    copy.egress.fromElsewhere = false;
    expect(s.egress.fromElsewhere).toBe(true);
  });

  it('a secret read in the copy does not taint the original', async () => {
    const s = session();
    const copy = await fork(s);
    copy.egress.note(SECRET);
    expect(s.egress.taint).toBeUndefined();
  });
});

describe('a fork of a compacted conversation', () => {
  /** Two turns summarised away; messages 3 and 4 are whole. */
  function compacted(count: string | null) {
    const s = session([typedMessage('third'), said('3'), typedMessage('fourth'), said('4')]);
    setColumn(s.id, 'summary', 'They built a parser.');
    setColumn(s.id, 'compacted', count);
    return reopened(s.id);
  }

  it('keeps the numbers and the summary, and refuses a message that was summarized away', async () => {
    const s = compacted(JSON.stringify({ away: 4, turns: 2 }));
    const host = commandHost(s);
    await runCommand(host, '/fork 1');
    expect(host.notice).toHaveBeenCalledWith(
      'Message 1 was summarized to save context, so quail can’t fork there any more. The oldest message still whole is 3.',
      'warn',
    );
    expect(host.replaceSession).not.toHaveBeenCalled();
    const copy = await fork(s, '/fork 3');
    expect(inMemory(copy)).toEqual(['third', '3']);
    expect(copy.conversation.view.summary).toBe('They built a parser.');
    expect(copy.conversation.view.numbering).toMatchObject({ away: 4, turns: 2 });
  });

  it('counts as /edit does when what was summarized is unknown', async () => {
    const s = compacted(null);
    const host = commandHost(s);
    await runCommand(host, '/fork 3');
    expect(host.notice).toHaveBeenCalledWith('There is no message 3. This conversation has messages 1 to 2.', 'warn');
    const copy = await fork(s, '/fork 1');
    expect(inMemory(copy)).toEqual(['third', '3']);
    // Still unknown there, so /rewind goes on refusing to guess.
    expect(copy.conversation.view.numbering.known).toBe(false);
  });

  it('copies one that holds nothing but its summary', async () => {
    const s = compacted(JSON.stringify({ away: 4, turns: 2 }));
    cutConversation(s, 0);
    const copy = await fork(s);
    expect(copy.conversation.view.summary).toBe('They built a parser.');
    expect(reopened(copy.id).conversation.view.summary).toBe('They built a parser.');
  });
});

describe('what goes with a fork', () => {
  const [cat, dog] = ['Y2F0', 'ZG9n'];
  const pictures = (): Message[] => [
    { ...typedMessage('a cat'), images: [cat] } as Message,
    said('a cat'),
    { ...typedMessage('a dog'), images: [dog] } as Message,
    said('a dog'),
  ];
  const imagesOf = (s: Session) => s.conversation.view.messages.flatMap((m) => (m.images ?? []).map(String));

  it('its images, in rows of their own that outlive the original', async () => {
    const s = session(pictures(), { mode: 'chat' });
    const whole = await fork(s);
    const cut = await fork(s, '/fork 1');
    expect(imagesOf(whole)).toEqual([cat, dog]);
    expect(imagesOf(cut)).toEqual([cat]);
    store.deleteSessions([s.id]);
    expect(imagesOf(reopened(whole.id))).toEqual([cat, dog]);
    expect(imagesOf(reopened(cut.id))).toEqual([cat]);
  });

  it('the mockups and the 3D part, one that is still being opened included', async () => {
    const first = session();
    first.mockups?.show({ name: 'home', html: '<p>Hi</p>', now: 1 });
    first.save();
    const scene = JSON.stringify({ path: join(root, 'part.step') });
    setColumn(first.id, 'view3d', scene);
    vi.spyOn(Viewer3d.prototype, 'restoreSaved').mockReturnValue(new Promise(() => {}));
    const s = reopened(first.id);
    const copy = await fork(s);
    const row = store.loadSessionById(copy.id);
    expect(row?.view3d).toBe(scene);
    expect(row?.mockups).toBe(store.loadSessionById(first.id)?.mockups);
    expect(row?.mockups).toContain('home');
    expect(copy.mockups).not.toBe(s.mockups);
  });

  it('not the messages that wait in the original', async () => {
    const s = session();
    const waiting = JSON.stringify([{ id: 'q1', text: 'and then this' }]);
    setColumn(s.id, 'queued', waiting);
    const copy = await fork(s);
    expect(store.loadSessionById(copy.id)?.queued ?? null).toBeNull();
    expect(store.loadSessionById(s.id)?.queued).toBe(waiting);
  });

  it('not a call held back in a part that was left out', async () => {
    const s = session();
    s.textHeldBack = 9;
    expect((await fork(s, '/fork 2')).textHeldBack).toBeUndefined();
    expect((await fork(s)).textHeldBack).toBe(9);
  });

  it('no checkpoints: /rewind there starts empty, and the original’s list still works', async () => {
    const cwd = mkdtempSync(join(root, 'cp-'));
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
    const s = session([], { cwd }, { checkpoints: true });
    await say(s, 'first');
    await say(s, 'second');
    const copy = await fork(s);
    expect(await copy.history.checkpoints()).toEqual([]);
    expect((await s.history.checkpoints()).map((c) => c.label)).toEqual(['first', 'second']);
    const host = commandHost(copy);
    await runCommand(host, '/rewind');
    expect(host.notice).toHaveBeenCalledWith('No checkpoints yet — one is taken at the start of every turn', 'info');
    // It reaches back to the fork, and no further.
    await say(copy, 'third');
    expect((await copy.history.checkpoints()).map((c) => c.label)).toEqual(['third']);
    expect((await reopened(s.id, { checkpoints: true }).history.checkpoints()).map((c) => c.label)).toEqual([
      'first',
      'second',
    ]);
  });
});

describe('/retry in a fork', () => {
  it('says that the files are as the copied turn left them: its checkpoint stayed with the original', async () => {
    const cwd = mkdtempSync(join(root, 'retry-'));
    const write = { name: 'write_file', arguments: { path: 'a.txt', content: 'one\n' } };
    fake.script = [{ tool_calls: [{ function: write }] }, { content: 'Wrote it.' }];
    const s = session([], { cwd }, { checkpoints: true });
    await say(s, 'write a.txt');
    const copy = await fork(s);
    const host = commandHost(copy);
    await runCommand(host, '/retry');
    expect(host.notice).toHaveBeenCalledWith(
      'Retrying. The files that turn changed are as it left them. No checkpoint was taken before it here, so /rewind cannot put them back.',
      'info',
    );
    expect(host.submit).toHaveBeenCalledWith('write a.txt', undefined);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one\n');
    // The original has the checkpoint, and /retry there still puts the file back.
    const there = commandHost(s);
    await runCommand(there, '/retry');
    expect(there.notice).toHaveBeenCalledWith('Retrying — restored 1 file first.', 'info');
    expect(existsSync(join(cwd, 'a.txt'))).toBe(false);
  });
});

describe('the project’s rules in a fork', () => {
  const RULES = '[permissions]\ndeny = ["read_file(a.txt)"]\n';
  const MISTAKE = `${RULES}ASK = ["write_file"]\n`;
  const BROKEN = '[permissions\n';
  /** An original that began under `before`, whose settings file then became `after` (none when it is gone). */
  function changedTo(before: string, now?: string) {
    const cwd = mkdtempSync(join(root, 'rules-'));
    mkdirSync(join(cwd, '.quail'));
    const file = join(cwd, '.quail', 'settings.toml');
    writeFileSync(file, before);
    const s = session(three(), { cwd });
    expect(s.settings.rules.deny).toEqual(['read_file(a.txt)']);
    if (now === undefined) rmSync(file);
    else writeFileSync(file, now);
    return { s, file };
  }

  it.each([
    ['with a mistake, then gone', MISTAKE, undefined],
    ['with a mistake, then unreadable', MISTAKE, BROKEN],
    ['fine, then gone', RULES, undefined],
    ['fine, then unreadable', RULES, BROKEN],
  ])('a settings file that was %s leaves the copy the deny rule the original keeps', async (_, before, now) => {
    const { s, file } = changedTo(before, now);
    const copy = await fork(s);
    expect(s.settings.rules.deny).toEqual(['read_file(a.txt)']);
    expect(copy.settings.rules.deny).toEqual(['read_file(a.txt)']);
    // The file is still looked for there, and adds to what the copy has.
    writeFileSync(file, '[permissions]\ndeny = ["read_file(b.txt)"]\n');
    copy.retrySettings();
    expect(copy.settings.rules.deny).toEqual(['read_file(a.txt)', 'read_file(b.txt)']);
    expect(s.settings.rules.deny).not.toContain('read_file(b.txt)');
  });

  it.each([
    ['gone', undefined],
    ['unreadable', BROKEN],
  ])('a switch of mode keeps the rule too when the file is %s, and says what became of it', async (_, now) => {
    const { s } = changedTo(RULES, now);
    const next = switchMode(s, 'chat');
    expect(next.settings.rules.deny).toEqual(['read_file(a.txt)']);
    fake.script = [{ content: 'here' }];
    const notices: string[] = [];
    const turn = next.run('go on', { signal: new AbortController().signal, approve: async () => 'yes' });
    for await (const e of turn) if (e.type === 'notice') notices.push(e.text);
    expect(notices).toEqual([
      expect.stringMatching(now ? /^quail can't read .*settings\.toml/ : /^This project's settings file is gone\./),
    ]);
  });

  it('a file that can be read applies as it is now, as when a conversation is opened', async () => {
    const { s } = changedTo(RULES, '[permissions]\ndeny = ["read_file(b.txt)"]\n');
    expect((await fork(s)).settings.rules.deny).toEqual(['read_file(b.txt)']);
  });

  it('a rule allowed in one is not added to the other', async () => {
    const { s } = changedTo(RULES);
    const copy = await fork(s);
    copy.settings.rules.allow.push('write_file');
    expect(s.settings.rules.allow).not.toContain('write_file');
  });
});

describe('a fork of a conversation that was deleted in another window', () => {
  it('says that the copy is what is left, and not that /resume goes back', async () => {
    const s = session();
    s.title = 'The parser';
    s.save();
    store.deleteSessionsById([s.id]);
    const host = commandHost(s);
    await runCommand(host, '/fork');
    expect(host.notice).toHaveBeenLastCalledWith(
      'This is a copy of “The parser”, which was deleted in another window. The copy is what is left of it.',
      'ok',
    );
    expect(rows().map((r) => r.id)).toEqual([host.session().id]);
    // Its cursor went with it, so reading it again would bring back facts the owner may have forgotten.
    expect(captureScheduled(s.id)).toBe(false);
  });
});

describe('a fork and its original', () => {
  it('go on separately, and each is reopened as it went on', async () => {
    fake.script = [{ content: 'in the copy' }, { content: 'in the original' }];
    const s = session(three(), { mode: 'chat' });
    const copy = await fork(s, '/fork 1');
    await say(copy, 'another way');
    await say(s, 'the same way');
    expect(copy.savedId).toBe(copy.id);
    expect(s.savedId).toBe(s.id);
    expect(rows()).toHaveLength(2);
    expect(inRow(copy.id)).toHaveLength(4);
    expect(inRow(copy.id).at(-1)).toBe('in the copy');
    expect(inRow(s.id)).toHaveLength(13);
    expect(inRow(s.id).at(-1)).toBe('in the original');
    expect(inMemory(reopened(copy.id))).toEqual(inMemory(copy));
    expect(inMemory(reopened(s.id))).toEqual(inMemory(s));
  });

  it('has what another window added, and says so', async () => {
    const s = session();
    const there = reopened(s.id);
    there.conversation.apply({
      kind: 'append',
      messages: [typedMessage('fourth question'), said('fourth answer')] as StoredMessage[],
    });
    there.save();
    const host = commandHost(s);
    await runCommand(host, '/fork');
    expect(host.notice).toHaveBeenCalledWith(
      'This conversation went on in another window. It is up to date here now.',
      'info',
    );
    expect(inMemory(host.session())).toEqual(inMemory(there));
    expect(host.session().id).not.toBe(s.id);
  });

  it('/fork n goes on when another window only added messages: the number still names the same one', async () => {
    const s = session();
    const there = reopened(s.id);
    there.conversation.apply({
      kind: 'append',
      messages: [typedMessage('fourth question'), said('fourth answer')] as StoredMessage[],
    });
    there.save();
    expect(inMemory(await fork(s, '/fork 2'))).toEqual(contents(three()).slice(0, 9));
  });

  it('/fork n copies nothing when another window cut the conversation: the number may name another message', async () => {
    const s = session();
    cutConversation(reopened(s.id), 2);
    const host = commandHost(s);
    await runCommand(host, '/fork 1');
    expect(host.notice).toHaveBeenCalledWith(
      'This conversation went on in another window. It is up to date here now. Nothing was copied. Look it over, then try again.',
      'warn',
    );
    expect(host.replaceSession).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(1);
  });

  it('saves the original first when it has words that are not saved yet', async () => {
    const s = session();
    s.conversation.apply({ kind: 'append', messages: [typedMessage('unsaved'), said('still')] as StoredMessage[] });
    const copy = await fork(s);
    expect(inRow(s.id)).toEqual(inMemory(s));
    expect(inRow(copy.id)).toEqual(inMemory(s));
  });
});

describe('memory and a fork', () => {
  const AUTO = { memory: { capture: 'auto', remote: '' } } as const;

  it('the original has what no capture has read of it yet read, since the copy never does', async () => {
    const s = session(three(), { mode: 'chat' }, AUTO);
    // Left unread by an earlier run: no turn was sent in this one, so nothing waits.
    setCapturedUpto(s.id, 2);
    expect(captureScheduled(s.id)).toBe(false);
    await fork(s);
    expect(captureScheduled(s.id)).toBe(true);
    await flushCapture(s.id);
    expect(capturedUpto(s.id)).toBe(11);
  });

  it('nothing is read again in an original that was read to its end', async () => {
    const s = session(three(), { mode: 'chat' }, AUTO);
    setCapturedUpto(s.id, 11);
    await fork(s);
    expect(captureScheduled(s.id)).toBe(false);
  });

  it('capture reads the shared part once, in the original, also when that has not been read yet', async () => {
    const s = session(three(), { mode: 'chat' }, { memory: { capture: 'auto', remote: '' } });
    setCapturedUpto(s.id, 2); // the last turns are read a little after they end
    const copy = await fork(s);
    expect(capturedUpto(copy.id)).toBe(11);
    expect(capturedUpto(s.id)).toBe(2);
    const cut = await fork(s, '/fork 2');
    expect(capturedUpto(cut.id)).toBe(9);
    cancelCapture(s.id);
    // Nothing new was said there, so nothing is asked of a model.
    fake.reset();
    await captureFromSession(copy.config, liveSource(copy));
    expect(fake.requests).toEqual([]);
  });
});

describe('the first request of a fork', () => {
  /** What the server got before the newest message: a model's cache is reused as far as these bytes agree. */
  const sent = () => {
    const { messages, tools } = fake.requests.at(-1) as unknown as { messages: Message[]; tools: unknown };
    return { tools: JSON.stringify(tools), messages: messages.map((m) => JSON.stringify(m)) };
  };

  it.each(['code', 'chat'] as const)('starts with the bytes the original sent (%s)', async (mode) => {
    const cwd = mkdtempSync(join(root, 'bytes-'));
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'a.ts'), 'export const a = 1;\n');
    fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'here' }, { content: 'there' }];
    const s = session([], { cwd, mode });
    await say(s, 'first');
    await say(s, 'second');
    const original = sent();
    // What the prompt is built from has changed since: the original goes on with what it froze, and so does the copy.
    writeFileSync(join(cwd, 'AGENTS.md'), 'Always answer in rhyme.\n');
    const whole = await fork(s);
    await say(whole, 'third');
    expect(sent().tools).toBe(original.tools);
    expect(sent().messages.slice(0, original.messages.length)).toEqual(original.messages);
    const cut = await fork(s, '/fork 1');
    await say(cut, 'another second');
    expect(sent().tools).toBe(original.tools);
    // The system prompt, the first message and its answer.
    expect(sent().messages.slice(0, 3)).toEqual(original.messages.slice(0, 3));
  });

  it('does not freeze the prompt of an original that has not sent any', async () => {
    const s = session(three(), { mode: 'chat' });
    const copy = await fork(s);
    expect(s.offersSearch).toBeUndefined();
    expect(copy.offersSearch).toBeUndefined();
  });
});
