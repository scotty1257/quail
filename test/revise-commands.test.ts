import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { StoredMessage } from '../src/agent/request';
import { userTurns } from '../src/agent/revise';
import type { Session } from '../src/agent/session';
import { stripContext } from '../src/attachments';
import { type Config, DEFAULTS } from '../src/config';
import { COMMAND_DESCRIPTORS } from '../src/interaction/commands';
import { reviseConversation } from '../src/interaction/revise';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { capturedUpto, setCapturedUpto } from '../src/store/memory';
import { complete } from '../src/ui/complete';
import { type EditPrompt, helpList, type Picker, runSlash, type SlashHost } from '../src/ui/slash';
import { typedMessage } from './helpers';

beforeAll(() => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-revise-cmd-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
});
afterEach(() => vi.restoreAllMocks());

const user = (content: string): StoredMessage => ({ role: 'user', kind: 'owner', content });
const harness = (content: string): StoredMessage => ({ role: 'user', kind: 'harness', content });
const shellRun = (content: string): StoredMessage => ({ role: 'user', kind: 'shell', content });
const said = (content: string): Message => ({ role: 'assistant', content });
const called = (name: string, args: Record<string, unknown> = {}): Message => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ function: { name, arguments: args } }],
});
const result = (tool_name: string, content = 'ok'): Message => ({ role: 'tool', content, tool_name });

/** Three turns: a plain one, one that edits a file and gets an automatic check, and one after a `!` shell run. */
const three = (): Message[] => [
  user('<context>\nCurrent time: noon\n</context>\n\nfirst question'),
  said('first answer'),
  user('edit the file'),
  called('edit_file', { path: 'a.txt', old_string: 'a', new_string: 'b' }),
  result('edit_file'),
  said('edited'),
  harness('[automatic check] npm test failed'),
  said('fixed the test'),
  shellRun('<user_shell command="ls" exit="0">\na.txt\n</user_shell>'),
  user('third question'),
  said('third answer'),
];

/** The same turns as quail saves them now, with the owner's words marked as theirs. */
const threeTyped = (): Message[] =>
  three().map((m) => ((m as StoredMessage).kind === 'owner' ? typedMessage(stripContext(m.content), m.content) : m));

function session(messages: Message[] = three(), patch: Partial<Config> = {}): Session {
  const cwd = mkdtempSync(join(tmpdir(), 'quail-revise-cmd-proj-'));
  const config: Config = { ...structuredClone(DEFAULTS), grounding: 'off', checkpoints: false, ...patch };
  const s = createSession({ config, mode: 'code', cwd, model: 'small', messages });
  s.save();
  return s;
}

/** A front end whose every action is a spy, around a real session. */
function commandHost(s: Session, over: Partial<CommandHost> = {}) {
  const host = {
    session: () => s,
    busy: () => false,
    commands: () => COMMAND_DESCRIPTORS.map((d) => [d.name, d.help] as [string, string]),
    say: vi.fn(),
    notice: vi.fn(),
    pick: vi.fn(async () => undefined as string | undefined),
    confirm: vi.fn(async () => undefined as string | undefined),
    open: vi.fn(),
    replaceSession: vi.fn(),
    clearConversation: vi.fn(),
    resetTranscript: vi.fn(async () => {}),
    refresh: vi.fn(),
    submit: vi.fn(async () => {}),
    setAuto: vi.fn(),
    setPlanMode: vi.fn(),
    copy: vi.fn(() => true),
    save: vi.fn(),
    diff: vi.fn(),
    working: async (_phase, run, next) => {
      const result = await run(new AbortController().signal);
      next?.(result);
      return result;
    },
    leave: vi.fn(async () => {}),
    ...over,
  } satisfies CommandHost;
  return host;
}

const texts = (s: Session) =>
  userTurns(s.conversation.view.messages, s.conversation.view.numbering.turns).map((t) => t.text);

describe('revising a conversation', () => {
  it('retries the last message: the turn goes, the transcript is redrawn, and the text is sent again', async () => {
    const s = session();
    const host = commandHost(s);
    expect(await reviseConversation(host, { action: 'retry' })).toEqual({
      ok: true,
      action: 'retry',
      turn: 3,
      later: 0,
    });
    expect(texts(s)).toEqual(['first question', 'edit the file']);
    // The shell run before the message stays: the cut is at the message itself.
    expect(s.conversation.view.messages.at(-1)!.content).toMatch(/^<user_shell/);
    expect(host.resetTranscript).toHaveBeenCalledTimes(1);
    expect(host.notice).toHaveBeenCalledWith('Retrying.', 'info');
    expect(host.submit).toHaveBeenCalledWith('third question', undefined);
  });

  it('retries on top of the turn’s own edits when no checkpoint can put them back, and says so', async () => {
    const s = session(three().slice(0, 8));
    const host = commandHost(s);
    expect(await reviseConversation(host, { action: 'retry' })).toMatchObject({ ok: true, turn: 2 });
    expect(vi.mocked(host.notice).mock.calls).toEqual([
      [
        'Retrying. The files that turn changed are as it left them. No checkpoint was taken before it here, so /rewind cannot put them back.',
        'info',
      ],
    ]);
    expect(host.submit).toHaveBeenCalledWith('edit the file', undefined);
  });

  it('retries with the images the message was sent with', async () => {
    const s = session([{ role: 'user', content: 'what is this?', images: ['aGk='] }, said('a picture')]);
    const host = commandHost(s);
    await reviseConversation(host, { action: 'retry' });
    expect(host.submit).toHaveBeenCalledWith('what is this?', { images: ['aGk='] });
  });

  it('says again that a message’s image is gone, on a retry and on an edit', async () => {
    const gone: StoredMessage = { ...user('what is this?'), ownWords: 'what is this?', imagesGone: 2 };
    const send = vi.fn();
    for (const ask of [{ action: 'retry' }, { action: 'edit', text: 'what are these?' }] as const) {
      const prepare = vi.fn(async () => ({ send }));
      await reviseConversation(commandHost(session([gone, said('a picture')]), { prepare }), ask);
      const text = 'text' in ask ? ask.text : 'what is this?';
      expect(prepare).toHaveBeenCalledWith(text, { own: true, imagesGone: 2 });
    }
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('edits a middle message: it and everything after go, and the new text is sent in its place', async () => {
    const s = session();
    const host = commandHost(s);
    const out = await reviseConversation(host, { action: 'edit', turn: 2, text: ' write the file instead ' });
    expect(out).toEqual({ ok: true, action: 'edit', turn: 2, later: 1 });
    expect(s.conversation.view.messages).toHaveLength(2);
    expect(texts(s)).toEqual(['first question']);
    expect(host.submit).toHaveBeenCalledWith('write the file instead', undefined);
    expect(host.notice).toHaveBeenCalledWith(
      'Message 2 was replaced and sent again, and the message after it was dropped. The files those turns changed are as they left them. No checkpoint was taken before them here, so /rewind cannot put them back.',
      'ok',
    );
    // The reset comes before the notice and the new turn, so both land under the redrawn conversation.
    const order = [host.resetTranscript, host.notice, host.submit].map((f) => vi.mocked(f).mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('deletes the last message with its answer, and a harness message from the turn before stays with that turn', async () => {
    const s = session();
    const host = commandHost(s);
    expect(await reviseConversation(host, { action: 'delete' })).toEqual({
      ok: true,
      action: 'delete',
      turn: 3,
      later: 0,
    });
    expect(s.conversation.view.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
      'assistant',
      'user',
    ]);
    expect(s.conversation.view.messages[6].content).toBe('[automatic check] npm test failed');
    expect(host.notice).toHaveBeenCalledWith('Deleted message 3.', 'ok');
    expect(host.submit).not.toHaveBeenCalled();
    expect(store.loadSession(s.id)!.messages).toHaveLength(9);
  });

  it('deletes a middle message with everything after it: a harness message never outlives its turn', async () => {
    const s = session();
    const host = commandHost(s);
    await reviseConversation(host, { action: 'delete', turn: 2 });
    expect(s.conversation.view.messages.map((m) => m.content)).toEqual([
      '<context>\nCurrent time: noon\n</context>\n\nfirst question',
      'first answer',
    ]);
    expect(host.notice).toHaveBeenCalledWith(
      'Deleted message 2 and the message after it. The files those turns changed are as they left them. No checkpoint was taken before them here, so /rewind cannot put them back.',
      'ok',
    );
  });

  it('deletes the first message, leaving an empty conversation that is no longer saved', async () => {
    const s = session();
    const host = commandHost(s);
    await reviseConversation(host, { action: 'delete', turn: 1 });
    expect(s.conversation.view.messages).toEqual([]);
    expect(store.loadSession(s.id)).toBeUndefined();
    expect(vi.mocked(host.notice).mock.calls[0][0]).toMatch(/^Deleted message 1 and the 2 messages after it\./);
  });

  describe('a message that would not be sent', () => {
    const refused = { refused: 'small can’t see images. Pick a model that can with /model.' };

    it('is refused before the cut: an edit leaves the conversation and its saved copy untouched', async () => {
      const s = session(threeTyped());
      const saved = JSON.stringify(store.loadSession(s.id));
      const prepare = vi.fn(async () => refused);
      const host = commandHost(s, { prepare });
      const out = await reviseConversation(host, { action: 'edit', turn: 1, text: 'first question shot.png' });
      expect(out).toEqual({ ok: false, reason: 'send', message: refused.refused });
      expect(prepare).toHaveBeenCalledWith('first question shot.png', { own: true });
      expect(s.conversation.view.messages).toHaveLength(11);
      expect(JSON.stringify(store.loadSession(s.id))).toBe(saved);
      expect(host.resetTranscript).not.toHaveBeenCalled();
      expect(host.notice).not.toHaveBeenCalled();
      expect(host.submit).not.toHaveBeenCalled();
    });

    it('is refused before a retry puts any file back', async () => {
      const s = session([{ role: 'user', content: 'what is this?', images: ['aGk='] }, said('a picture')]);
      const prepare = vi.fn(async () => refused);
      const host = commandHost(s, { prepare });
      expect(await reviseConversation(host, { action: 'retry' })).toMatchObject({ ok: false, reason: 'send' });
      expect(prepare).toHaveBeenCalledWith('what is this?', { images: ['aGk='] });
      expect(s.conversation.view.messages).toHaveLength(2);
    });

    it('once prepared, it is sent through what prepare handed back, after the cut and the notice', async () => {
      const s = session();
      const send = vi.fn();
      const host = commandHost(s, { prepare: vi.fn(async () => ({ send })) });
      const out = await reviseConversation(host, { action: 'edit', turn: 3, text: 'third, reworded' });
      expect(out).toMatchObject({ ok: true, action: 'edit', turn: 3 });
      expect(send).toHaveBeenCalledTimes(1);
      expect(host.submit).not.toHaveBeenCalled();
      const order = [host.resetTranscript, host.notice, send].map((f) => vi.mocked(f).mock.invocationCallOrder[0]);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    it('a delete sends nothing, so it prepares nothing', async () => {
      const s = session();
      const prepare = vi.fn(async () => refused);
      const host = commandHost(s, { prepare });
      expect(await reviseConversation(host, { action: 'delete', turn: 3 })).toMatchObject({ ok: true });
      expect(prepare).not.toHaveBeenCalled();
    });
  });

  describe('a conversation that changes while quail gets ready', () => {
    const CHANGED = 'The conversation changed while quail was getting ready, so nothing was changed. Try again.';

    it('is left alone when another revision got there first', async () => {
      const s = session();
      const host = commandHost(s);
      // Both are planned against three messages; the first to finish cuts, and the second no longer fits.
      const [first, second] = await Promise.all([
        reviseConversation(host, { action: 'delete', turn: 2 }),
        reviseConversation(host, { action: 'edit', turn: 3, text: 'third, changed' }),
      ]);
      expect(first).toMatchObject({ ok: true, action: 'delete', turn: 2 });
      expect(second).toEqual({ ok: false, reason: 'changed', message: CHANGED });
      expect(texts(s)).toEqual(['first question']);
      expect(host.submit).not.toHaveBeenCalled();
    });

    it('is left alone when the session was swapped meanwhile (/code)', async () => {
      const s = session();
      const other = session();
      let current = s;
      const host = commandHost(s, {
        session: () => current,
        prepare: vi.fn(async () => {
          current = other;
          return { send: vi.fn() };
        }),
      });
      expect(await reviseConversation(host, { action: 'edit', turn: 2, text: 'x' })).toMatchObject({
        ok: false,
        reason: 'changed',
      });
      expect(s.conversation.view.messages).toHaveLength(11);
      expect(other.conversation.view.messages).toHaveLength(11);
    });

    it('is left alone when a message was added meanwhile', async () => {
      const s = session();
      const host = commandHost(s, {
        prepare: vi.fn(async () => {
          s.conversation.apply({ kind: 'append', messages: [user('one more')] });
          return { send: vi.fn() };
        }),
      });
      expect(await reviseConversation(host, { action: 'retry' })).toMatchObject({ ok: false, reason: 'changed' });
      expect(s.conversation.view.messages).toHaveLength(12);
    });
  });

  it('keeps the saved conversation when its first message is edited or retried, and removes it on delete', async () => {
    const s = session();
    const created = store.listSessions().find((r) => r.id === s.id)!.created;
    await reviseConversation(commandHost(s), { action: 'edit', turn: 1, text: 'a new first question' });
    const row = store.listSessions().find((r) => r.id === s.id);
    expect(row?.created).toBe(created);
    expect(store.loadSession(s.id)!.messages).toEqual([]);
    const again = session([user('only question'), said('only answer')]);
    await reviseConversation(commandHost(again), { action: 'retry' });
    expect(store.loadSession(again.id)).toBeDefined();
    const gone = session([user('only question'), said('only answer')]);
    await reviseConversation(commandHost(gone), { action: 'delete' });
    expect(store.loadSession(gone.id)).toBeUndefined();
  });

  it('says nothing about files when the only edit in a deleted turn was declined', async () => {
    const s = session([
      user('one'),
      said('1'),
      user('edit it'),
      called('edit_file', { path: 'a.txt', old_string: 'a', new_string: 'b' }),
      result('edit_file', 'The user declined this edit_file call. Do not retry it unchanged.'),
      said('ok, I left it'),
    ]);
    const host = commandHost(s);
    await reviseConversation(host, { action: 'delete', turn: 2 });
    expect(host.notice).toHaveBeenCalledWith('Deleted message 2.', 'ok');
  });

  it('refuses while a turn runs, and changes nothing', async () => {
    const s = session();
    const host = commandHost(s, { busy: () => true });
    for (const action of ['retry', 'edit', 'delete'] as const) {
      expect(await reviseConversation(host, { action, turn: 3, text: 'x' })).toMatchObject({
        ok: false,
        reason: 'busy',
        message: 'quail is still working. Stop it with Esc, then try again.',
      });
    }
    expect(s.conversation.view.messages).toHaveLength(11);
    expect(host.resetTranscript).not.toHaveBeenCalled();
    expect(host.submit).not.toHaveBeenCalled();
  });

  it('refuses an unknown number, an empty edit and a summarised message without touching the conversation', async () => {
    const s = session();
    const host = commandHost(s);
    expect(await reviseConversation(host, { action: 'delete', turn: 7 })).toMatchObject({
      ok: false,
      reason: 'unknown',
    });
    expect(await reviseConversation(host, { action: 'edit', turn: 2, text: ' ' })).toMatchObject({
      ok: false,
      reason: 'empty',
    });
    // As if two earlier messages had been summarised away.
    s.conversation = Conversation.load({ ...s.conversation.view.saved, compacted: { away: 4, turns: 2 } });
    expect(await reviseConversation(host, { action: 'edit', turn: 2, text: 'x' })).toMatchObject({
      ok: false,
      reason: 'compacted',
    });
    expect(s.conversation.view.messages).toHaveLength(11);
    expect(host.resetTranscript).not.toHaveBeenCalled();
  });

  it('keeps the capture cursor inside the conversation', async () => {
    const s = session();
    setCapturedUpto(s.id, 11);
    await reviseConversation(commandHost(s), { action: 'delete', turn: 3 });
    expect(capturedUpto(s.id)).toBe(9);
    // A cursor before the cut has read nothing that was dropped, so it stays.
    setCapturedUpto(s.id, 1);
    await reviseConversation(commandHost(s), { action: 'delete', turn: 2 });
    expect(capturedUpto(s.id)).toBe(1);
    await reviseConversation(commandHost(s), { action: 'edit', turn: 1, text: 'again' });
    expect(capturedUpto(s.id)).toBe(0);
  });

  it('says nothing about files when the dropped turns changed none', async () => {
    const s = session([user('one'), said('1'), user('two'), said('2')]);
    const host = commandHost(s);
    await reviseConversation(host, { action: 'delete', turn: 2 });
    expect(host.notice).toHaveBeenCalledWith('Deleted message 2.', 'ok');
  });

  describe('with checkpoints', () => {
    /** A session whose second turn changed a.txt, bracketed as the session brackets a tool call. */
    async function edited() {
      const s = session([user('one'), said('1')], { checkpoints: true });
      const cps = s.history;
      writeFileSync(join(s.cwd, 'a.txt'), 'a0\n');
      await cps.startTurn('two', s.conversation.view.position());
      const cp = (await cps.checkpoints()).at(-1)!;
      s.conversation.apply({
        kind: 'append',
        messages: [user('two'), called('edit_file', { path: 'a.txt' }), result('edit_file'), said('2')],
      });
      const endCall = await cps.begin({ name: 'edit_file', risk: 'write', path: join(s.cwd, 'a.txt') });
      writeFileSync(join(s.cwd, 'a.txt'), 'a1\n');
      await endCall();
      await cps.endTurn();
      return { s, cps, cp };
    }

    it('leaves the files a deleted turn changed, says so, and /rewind can still put them back', async () => {
      const { s, cps, cp } = await edited();
      const host = commandHost(s);
      await reviseConversation(host, { action: 'delete', turn: 2 });
      expect(host.notice).toHaveBeenCalledWith(
        'Deleted message 2. The files that turn changed are as it left them. /rewind puts them back.',
        'ok',
      );
      expect(readFileSync(join(s.cwd, 'a.txt'), 'utf8')).toBe('a1\n');
      expect(await cps.checkpoints()).toEqual([cp]);
      expect(cp.messageCount).toBe(2);
      // /rewind to the kept checkpoint: the file goes back and the conversation stays cut where it is.
      const picked = commandHost(s, { pick: vi.fn(async () => cp.sha) });
      expect(await runCommand(picked, '/rewind')).toBe('ran');
      expect(readFileSync(join(s.cwd, 'a.txt'), 'utf8')).toBe('a0\n');
      expect(s.conversation.view.messages).toHaveLength(2);
    });

    it('an edit leaves the files too, and names the way back', async () => {
      const { s } = await edited();
      const host = commandHost(s);
      await reviseConversation(host, { action: 'edit', turn: 2, text: 'two, differently' });
      expect(host.notice).toHaveBeenCalledWith(
        'Message 2 was replaced and sent again. The files that turn changed are as it left them. /rewind puts them back.',
        'ok',
      );
      expect(readFileSync(join(s.cwd, 'a.txt'), 'utf8')).toBe('a1\n');
    });

    it('a retry still puts the turn’s files back first, as before', async () => {
      const { s } = await edited();
      const host = commandHost(s);
      await reviseConversation(host, { action: 'retry' });
      expect(readFileSync(join(s.cwd, 'a.txt'), 'utf8')).toBe('a0\n');
      expect(host.notice).toHaveBeenCalledWith('Retrying — restored 1 file first.', 'info');
      expect(host.submit).toHaveBeenCalledWith('two', undefined);
    });

    it('a retry refuses when a file changed outside quail since, and leaves the conversation alone', async () => {
      const { s } = await edited();
      writeFileSync(join(s.cwd, 'a.txt'), 'mine\n');
      const host = commandHost(s);
      expect(await reviseConversation(host, { action: 'retry' })).toMatchObject({ ok: false, reason: 'files' });
      expect(s.conversation.view.messages).toHaveLength(6);
      expect(readFileSync(join(s.cwd, 'a.txt'), 'utf8')).toBe('mine\n');
    });

    it('a retry names the nested repository it left as it is, in the words /rewind uses', async () => {
      const { s, cps } = await edited();
      const untouched = { nested: ['vendor/lib'], former: [], lost: [], leftOut: [], older: [], tooBig: [] };
      const restore = cps.restore.bind(cps);
      vi.spyOn(cps, 'restore').mockImplementation(async (cp) => ({ ...(await restore(cp)), untouched }));
      const host = commandHost(s);
      await reviseConversation(host, { action: 'retry' });
      expect(vi.mocked(host.notice).mock.calls.slice(-2)).toEqual([
        ['Retrying — restored 1 file first.', 'info'],
        ['/retry left `vendor/lib/` as it is: it is a git repository of its own.', 'warn'],
      ]);
      expect(host.submit).toHaveBeenCalledWith('two', undefined);
    });

    it('a retry whose files could not be put back says so in a sentence and leaves the conversation alone', async () => {
      const { s, cps } = await edited();
      vi.spyOn(cps, 'restore').mockRejectedValue(new Error('git checkout failed'));
      const host = commandHost(s);
      expect(await reviseConversation(host, { action: 'retry' })).toEqual({
        ok: false,
        reason: 'files',
        message: "Didn't retry: the files could not be put back (git checkout failed).",
        tone: 'error',
      });
      expect(s.conversation.view.messages).toHaveLength(6);
      expect(host.submit).not.toHaveBeenCalled();
    });

    it('says nothing about files when a deleted turn left them as they were', async () => {
      const s = session([user('one'), said('1')], { checkpoints: true });
      writeFileSync(join(s.cwd, 'a.txt'), 'a0\n');
      await s.history.startTurn('two', s.conversation.view.position());
      s.conversation.apply({ kind: 'append', messages: [user('two'), said('2')] });
      await s.history.endTurn();
      const host = commandHost(s);
      await reviseConversation(host, { action: 'delete', turn: 2 });
      expect(host.notice).toHaveBeenCalledWith('Deleted message 2.', 'ok');
    });
  });
});

describe('/retry, /edit and /delete in any front end', () => {
  it('are in the catalogue, wait for idle, and /help lists them', async () => {
    for (const name of ['/retry', '/edit', '/delete']) {
      const d = COMMAND_DESCRIPTORS.find((c) => c.name === name)!;
      expect(d.waitsForIdle, name).toBe(true);
      expect(d.category).toBe('restore');
    }
    const s = session();
    const host = commandHost(s);
    await runCommand(host, '/help');
    const help = vi.mocked(host.say).mock.calls[0][0] as string;
    expect(help).toContain('- `/edit` — put a message you sent back in the prompt to change and send again: /edit [n]');
    expect(help).toContain('- `/delete` — delete a message you sent, its answer and everything after it: /delete [n]');
    expect(await runCommand(commandHost(s, { busy: () => true }), '/delete')).toBe('busy');
  });

  it('complete in the slash menu', () => {
    const commands = helpList([]);
    expect(complete('/ed', 3, commands, [])?.items.map((i) => i.value)).toContain('/edit ');
    expect(complete('/del', 4, commands, [])?.items.map((i) => i.value)).toContain('/delete ');
  });

  it('/delete asks first with what goes, and No changes nothing', async () => {
    const s = session();
    const host = commandHost(s, { pick: vi.fn(async () => 'no') });
    await runCommand(host, '/delete 2');
    expect(host.pick).toHaveBeenCalledWith({
      title: 'Delete message 2, “edit the file”, and the message after it, with their answers?',
      items: [
        { label: 'No — keep the conversation as it is', value: 'no' },
        { label: 'Yes — delete', value: 'yes' },
      ],
    });
    expect(s.conversation.view.messages).toHaveLength(11);
    expect(host.notice).toHaveBeenCalledWith('Nothing was deleted.', 'info');
    // Esc is a no too.
    await runCommand(commandHost(s), '/delete');
    expect(s.conversation.view.messages).toHaveLength(11);
  });

  it('/delete with no number asks about the last message, and Yes deletes it', async () => {
    const s = session();
    const host = commandHost(s, { pick: vi.fn(async () => 'yes') });
    await runCommand(host, '/delete');
    expect(vi.mocked(host.pick).mock.calls[0][0].title).toBe('Delete message 3, “third question”, and its answer?');
    expect(texts(s)).toEqual(['first question', 'edit the file']);
    expect(host.resetTranscript).toHaveBeenCalledTimes(1);
    expect(host.notice).toHaveBeenLastCalledWith('Deleted message 3.', 'ok');
  });

  it('a bad number says so and lists the last messages with their numbers', async () => {
    const s = session();
    for (const [line, sentence] of [
      ['/delete 9', 'There is no message 9. This conversation has messages 1 to 3.'],
      ['/edit 0', 'There is no message 0. This conversation has messages 1 to 3.'],
      ['/edit two', '“two” is not a message number. Give the number of the message, as in /edit 2.'],
    ]) {
      const host = commandHost(s);
      await runCommand(host, line);
      expect(host.notice).toHaveBeenCalledWith(sentence, 'warn');
      expect(host.say).toHaveBeenCalledWith('```\n1  first question\n2  edit the file\n3  third question\n```');
      expect(host.pick).not.toHaveBeenCalled();
    }
    expect(s.conversation.view.messages).toHaveLength(11);
  });

  it('lists only the last few messages of a long conversation', async () => {
    const many = Array.from({ length: 12 }, (_, i) => [user(`question ${i + 1}\nwith a second line`), said('ok')]);
    const host = commandHost(session(many.flat()));
    await runCommand(host, '/delete 99');
    expect(host.say).toHaveBeenCalledWith(
      '```\n 8  question 8\n 9  question 9\n10  question 10\n11  question 11\n12  question 12\n```',
    );
  });

  it('refuses when the conversation changed while the question was open', async () => {
    const s = session();
    const host = commandHost(s, {
      pick: vi.fn(async () => {
        s.conversation.apply({ kind: 'append', messages: [user('a fourth'), said('4')] });
        return 'yes';
      }),
    });
    await runCommand(host, '/delete');
    expect(host.notice).toHaveBeenLastCalledWith(
      'The conversation changed while quail was waiting, so nothing was changed. Run /delete again.',
      'warn',
    );
    expect(s.conversation.view.messages).toHaveLength(13);
  });

  it('/edit hands the message to the prompt box, and what comes back is sent in its place', async () => {
    const s = session();
    const compose = vi.fn(async () => 'write the file instead');
    const host = commandHost(s, { compose });
    await runCommand(host, '/edit 2');
    expect(compose).toHaveBeenCalledWith({
      title: 'Editing message 2',
      text: 'edit the file',
      isTyped: expect.any(Function),
    });
    expect(texts(s)).toEqual(['first question']);
    expect(host.submit).toHaveBeenCalledWith('write the file instead', undefined);
  });

  it('/edit with no number takes the last message, and Esc leaves everything as it was', async () => {
    const s = session();
    const compose = vi.fn(async () => undefined);
    const host = commandHost(s, { compose });
    await runCommand(host, '/edit');
    expect(compose).toHaveBeenCalledWith({
      title: 'Editing message 3',
      text: 'third question',
      isTyped: expect.any(Function),
    });
    expect(s.conversation.view.messages).toHaveLength(11);
    expect(host.resetTranscript).not.toHaveBeenCalled();
    expect(host.submit).not.toHaveBeenCalled();
    expect(host.notice).toHaveBeenCalledWith('Left message 3 as it was.', 'info');
  });

  it('/edit says where it works in a front end with no prompt box to hand the message to', async () => {
    const s = session();
    const host = commandHost(s);
    await runCommand(host, '/edit');
    expect(host.notice).toHaveBeenCalledWith(
      '/edit puts a message back in the terminal’s prompt box. On this page, press Edit under the message: it goes back in the message box to change and send again.',
      'info',
    );
    expect(s.conversation.view.messages).toHaveLength(11);
  });
});

describe('/edit and /delete in the terminal', () => {
  /** The Ink app's side of a slash command, every action a spy. */
  function terminal(s: Session, over: Partial<SlashHost> = {}) {
    const send = vi.fn();
    const host: SlashHost & { send: typeof send } = {
      send,
      s,
      current: () => s,
      busy: () => false,
      isWorking: () => false,
      commands: helpList([]),
      notice: vi.fn(),
      md: vi.fn(),
      push: vi.fn(),
      reset: vi.fn(),
      clear: vi.fn(),
      clearScreen: vi.fn(),
      replay: vi.fn(),
      setPicker: vi.fn(),
      setEditing: vi.fn(),
      prepareSend: vi.fn(async (text: string) => ({ send: () => send(text) })),
      openModelBrowser: vi.fn(),
      openContext: vi.fn(),
      openTune: vi.fn(),
      setConflict: vi.fn(),
      setConnect: vi.fn(),
      openSettings: vi.fn(),
      requestExit: vi.fn(async () => {}),
      showLastOutput: vi.fn(),
      toggleAuto: vi.fn(),
      setPlanMode: vi.fn(),
      rerender: vi.fn(),
      phase: 'waiting',
      setBusy: vi.fn(),
      setPhase: vi.fn(),
      abortRef: { current: null },
      drainQueue: vi.fn(),
      enqueue: vi.fn(),
      settle: vi.fn(() => true),
      runTurn: vi.fn(async () => {}),
      submitMessage: vi.fn(async () => {}),
      stdout: process.stdout,
      switchSession: vi.fn(),
      ...over,
    };
    return host;
  }
  const editingOf = (host: SlashHost) => vi.mocked(host.setEditing).mock.calls.at(-1)?.[0] as EditPrompt;
  const pickerOf = (host: SlashHost) => vi.mocked(host.setPicker).mock.calls.at(-1)?.[0] as Picker;

  it('/edit opens the prompt box on the message; nothing is cut until Enter', async () => {
    const s = session(threeTyped());
    const host = terminal(s);
    await runSlash('/edit 2', host);
    expect(editingOf(host)).toMatchObject({ title: 'Editing message 2', text: 'edit the file' });
    expect(s.conversation.view.messages).toHaveLength(11);
    await editingOf(host).onDone('write the file instead');
    expect(texts(s)).toEqual(['first question']);
    expect(host.prepareSend).toHaveBeenCalledWith('write the file instead', { own: true });
    expect(host.send).toHaveBeenCalledWith('write the file instead');
    expect(host.reset).toHaveBeenCalledTimes(1);
  });

  it('a message the terminal would not send goes back in the box as typed, and nothing is cut', async () => {
    const s = session(threeTyped());
    const prepareSend = vi
      .fn<SlashHost['prepareSend']>()
      .mockResolvedValueOnce({ refused: 'small can’t see images.' })
      .mockResolvedValue({ send: vi.fn() });
    const host = terminal(s, { prepareSend });
    await runSlash('/edit 2', host);
    const first = editingOf(host);
    await first.onDone('edit the file shot.png');
    expect(host.notice).toHaveBeenCalledWith('small can’t see images.', 'warn');
    expect(s.conversation.view.messages).toHaveLength(11);
    expect(host.reset).not.toHaveBeenCalled();
    // The box is open again, a new drawing of it, holding what was typed.
    const second = editingOf(host);
    expect(second).toMatchObject({ title: 'Editing message 2', text: 'edit the file shot.png' });
    expect(second.id).not.toBe(first.id);
    await second.onDone('edit the file, no picture');
    expect(texts(s)).toEqual(['first question']);
    expect(prepareSend).toHaveBeenLastCalledWith('edit the file, no picture', { own: true });
  });

  it('says in the box that a message keeps the image it was sent with', async () => {
    const s = session([{ ...typedMessage('what is this?'), images: ['aGk='] }, said('a picture')]);
    const host = terminal(s);
    await runSlash('/edit', host);
    expect(editingOf(host).title).toBe('Editing message 1 (its image stays attached)');
    await editingOf(host).onDone('what is this, really?');
    expect(host.prepareSend).toHaveBeenCalledWith('what is this, really?', { images: ['aGk='], own: true });
  });

  it('Esc in the prompt box leaves the conversation alone', async () => {
    const s = session();
    const host = terminal(s);
    await runSlash('/edit', host);
    await editingOf(host).onDone(undefined);
    expect(s.conversation.view.messages).toHaveLength(11);
    expect(host.reset).not.toHaveBeenCalled();
    expect(host.prepareSend).not.toHaveBeenCalled();
    expect(host.notice).toHaveBeenCalledWith('Left message 3 as it was.', 'info');
  });

  it('/delete asks yes or no in the picker, and Yes cuts and redraws', async () => {
    const s = session();
    const host = terminal(s);
    await runSlash('/delete', host);
    expect(pickerOf(host).title).toBe('Delete message 3, “third question”, and its answer?');
    expect(pickerOf(host).items.map((i) => i.value)).toEqual(['no', 'yes']);
    expect(s.conversation.view.messages).toHaveLength(11);
    await pickerOf(host).onSelect('yes');
    expect(texts(s)).toEqual(['first question', 'edit the file']);
    expect(host.reset).toHaveBeenCalledTimes(1);
    expect(host.notice).toHaveBeenLastCalledWith('Deleted message 3.', 'ok');
  });

  it('wait until quail is idle', async () => {
    const s = session();
    const host = terminal(s, { busy: () => true });
    await runSlash('/edit', host);
    await runSlash('/delete', host);
    expect(host.notice).toHaveBeenCalledWith(
      '/edit has to wait until quail is done — press esc to interrupt first',
      'warn',
    );
    expect(host.setEditing).not.toHaveBeenCalled();
    expect(host.setPicker).not.toHaveBeenCalled();
  });
});
