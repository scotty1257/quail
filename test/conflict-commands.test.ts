import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import { openFileHistory } from '../src/agent/filehistory';
import type { Session } from '../src/agent/session';
import type { Untouched } from '../src/git/checkpoints';
import { editFileTool, undoLast } from '../src/tools/edit';
import type { ConflictPrompt } from '../src/ui/conflict';
import { helpList, type Picker, runSlash, type SlashHost } from '../src/ui/slash';
import { stubHome, tempDir, toolCtx } from './helpers';

/** A host whose every action is a spy, around a session in `cwd`. */
function fakeHost(cwd: string, session: Partial<Session> = {}) {
  // No compaction here, so a position is the message count itself.
  const s = {
    cwd,
    id: '',
    think: false,
    mode: 'code',
    conversation: Conversation.load(),
    history: openFileHistory({ cwd, conversation: '' }),
    catchUp: () => undefined,
    secretHeldBack: async () => undefined,
    ...session,
  } as unknown as Session;
  const host: SlashHost = {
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
    prepareSend: vi.fn(async () => ({ send: vi.fn() })),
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
  };
  return host;
}

const promptOf = (host: SlashHost) => vi.mocked(host.setConflict).mock.calls.at(-1)?.[0] as ConflictPrompt;

beforeEach(async () => {
  stubHome(tempDir('home'));
  vi.spyOn(console, 'clear').mockImplementation(() => {});
  while (await undoLast(''));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('/undo with a conflict', () => {
  async function editedThenChanged() {
    const proj = tempDir('proj');
    const file = join(proj, 'a.txt');
    writeFileSync(file, 'one\n');
    await editFileTool.run({ path: 'a.txt', old_string: 'one', new_string: 'two' } as never, toolCtx(proj) as never);
    writeFileSync(file, 'mine\n');
    return { proj, file };
  }

  it('asks with a diff of what would be lost, offering Cancel and Overwrite but not Skip', async () => {
    const { proj, file } = await editedThenChanged();
    const host = fakeHost(proj);
    await runSlash('/undo', host);
    const p = promptOf(host);
    expect(p.options.map((o) => o.value)).toEqual(['cancel', 'overwrite']);
    expect(p.preview).toContain('mine');
    expect(readFileSync(file, 'utf8')).toBe('mine\n');
    await p.onChoose('cancel');
    expect(readFileSync(file, 'utf8')).toBe('mine\n');
  });

  it('overwrites on the explicit choice', async () => {
    const { proj, file } = await editedThenChanged();
    const host = fakeHost(proj);
    await runSlash('/undo', host);
    await promptOf(host).onChoose('overwrite');
    expect(readFileSync(file, 'utf8')).toBe('one\n');
  });

  it('keeps a file’s name on one line, in the question, the diff and the notice', async () => {
    const proj = tempDir('proj');
    const [path, shown] = ['a\n✓ b.txt', 'a\\n✓ b.txt'];
    writeFileSync(join(proj, path), 'one\n');
    const edit = (from: string, to: string) =>
      editFileTool.run({ path, old_string: from, new_string: to } as never, toolCtx(proj) as never);
    await edit('one', 'two');
    writeFileSync(join(proj, path), 'mine\n');
    const host = fakeHost(proj);
    await runSlash('/undo', host);
    expect(promptOf(host).title).toContain(`${shown} changed after`);
    expect(promptOf(host).preview).not.toContain('✓ b.txt\n---');
    expect(promptOf(host).preview).toContain(shown);
    await promptOf(host).onChoose('cancel');
    expect(host.notice).toHaveBeenLastCalledWith(expect.stringContaining(`Left ${shown} as it is.`), 'info');
    await edit('mine', 'yours');
    await runSlash('/undo', host);
    expect(host.notice).toHaveBeenLastCalledWith(expect.stringContaining(shown), 'ok');
  });
});

describe('/rewind with a conflict', () => {
  async function rewindHost() {
    const cwd = tempDir('rewind');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    writeFileSync(join(cwd, 'b.txt'), 'b0\n');
    const cps = openFileHistory({ cwd, conversation: '', checkpoints: true });
    await cps.startTurn('first turn', 1);
    const [cp] = await cps.checkpoints();
    const endCall = await cps.begin({ name: 'run_command', risk: 'exec' }); // quail's edits, as the session brackets them
    writeFileSync(join(cwd, 'a.txt'), 'a1\n');
    writeFileSync(join(cwd, 'b.txt'), 'b1\n');
    await endCall();
    await cps.endTurn();
    writeFileSync(join(cwd, 'a.txt'), 'mine\n'); // the user's editor, after the turn
    const host = fakeHost(cwd, {
      history: cps,
      conversation: Conversation.load({ messages: [{ role: 'user', content: 'x' }] }),
      cutTo: vi.fn(),
      save: vi.fn(),
    });
    await runSlash('/rewind', host);
    const picker = vi.mocked(host.setPicker).mock.calls[0][0] as Picker;
    await picker.onSelect(cp.sha);
    return { cwd, cps, host };
  }

  it('holds the prompt while the files go back, then runs what was typed meanwhile', async () => {
    const { host } = await rewindHost();
    expect(host.setBusy).not.toHaveBeenCalled();
    await promptOf(host).onChoose('overwrite');
    expect(vi.mocked(host.setBusy).mock.calls).toEqual([[true], [false]]);
    expect(host.setPhase).toHaveBeenCalledWith('rewinding');
    expect(host.drainQueue).toHaveBeenCalledTimes(1);
  });

  it('cancel leaves the files and the conversation as they are', async () => {
    const { cwd, cps, host } = await rewindHost();
    const p = promptOf(host);
    expect(p.options.map((o) => o.value)).toEqual(['cancel', 'skip', 'overwrite']);
    await p.onChoose('cancel');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('mine\n');
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('b1\n');
    expect(host.s.cutTo).not.toHaveBeenCalled();
    expect(await cps.checkpoints()).toHaveLength(1);
  });

  it('skip keeps the conflicting file, restores the rest and trims the conversation', async () => {
    const { cwd, host } = await rewindHost();
    await promptOf(host).onChoose('skip');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('mine\n');
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('b0\n');
    expect(host.s.cutTo).toHaveBeenCalledWith(1, {});
  });

  it('overwrite restores everything and trims the conversation', async () => {
    const { cwd, host } = await rewindHost();
    await promptOf(host).onChoose('overwrite');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a0\n');
    expect(host.s.cutTo).toHaveBeenCalledWith(1, {});
  });

  /** The question of a rewind past two turns; the owner wrote ideas.md between them, and quail deleted it. */
  async function deletedHost(alsoEdit: boolean) {
    const cwd = tempDir('rewind-deleted');
    const cps = openFileHistory({ cwd, conversation: '', checkpoints: true });
    await cps.startTurn('first turn', 1);
    await cps.endTurn();
    const [cp] = await cps.checkpoints();
    writeFileSync(join(cwd, 'ideas.md'), 'my ideas\n');
    if (alsoEdit) writeFileSync(join(cwd, 'mine.md'), 'mine\n');
    await cps.startTurn('second turn', 1);
    const endCall = await cps.begin({ name: 'run_command', risk: 'exec' });
    rmSync(join(cwd, 'ideas.md'));
    await endCall();
    await cps.endTurn();
    const conversation = Conversation.load({ messages: [{ role: 'user', content: 'x' }] });
    const host = fakeHost(cwd, { history: cps, conversation, cutTo: vi.fn(), save: vi.fn() });
    await runSlash('/rewind', host);
    await (vi.mocked(host.setPicker).mock.calls[0][0] as Picker).onSelect(cp.sha);
    return { cwd, host, prompt: promptOf(host) };
  }

  it('offers to put back a file of the owner that quail deleted, and says when it did (#536)', async () => {
    const { cwd, host, prompt } = await deletedHost(false);
    expect(prompt.title).toBe('Rewinding to before “first turn” would lose 1 deleted file that may be yours');
    expect(prompt.options[1].label).toBe('Rewind, and put that file back');
    await prompt.onChoose('skip');
    expect(readFileSync(join(cwd, 'ideas.md'), 'utf8')).toBe('my ideas\n');
    expect(host.notice).toHaveBeenLastCalledWith(expect.stringMatching(/, put back 1 deleted file, /), 'ok');
  });

  it('and says of each file what keeping it means when others are there still', async () => {
    const { cwd, host, prompt } = await deletedHost(true);
    expect(prompt.title).toMatch(/would delete 1 file that may be yours and lose 1 deleted file that may be yours$/);
    expect(prompt.options[1].label).toBe('Rewind, but keep that file as it is and put the deleted one back');
    await prompt.onChoose('skip');
    expect(readFileSync(join(cwd, 'mine.md'), 'utf8')).toBe('mine\n');
    expect(host.notice).toHaveBeenLastCalledWith(
      expect.stringMatching(/, kept 1 file as it was, put back 1 deleted file, /),
      'ok',
    );
  });

  it('refuses when the files changed again while the dialog was open', async () => {
    const { cwd, host } = await rewindHost();
    writeFileSync(join(cwd, 'a.txt'), 'mine, edited more\n');
    await promptOf(host).onChoose('overwrite');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('mine, edited more\n');
    expect(host.s.cutTo).not.toHaveBeenCalled();
    expect(host.notice).toHaveBeenLastCalledWith(expect.stringMatching(/changed again/), 'warn');
  });

  it('/retry refuses instead of overwriting, since it has no dialog', async () => {
    const { cwd, cps, host } = await rewindHost();
    await promptOf(host).onChoose('cancel');
    const retry = fakeHost(cwd, {
      history: cps,
      conversation: Conversation.load({
        messages: [
          { role: 'assistant', content: 'hi' },
          { role: 'user', content: 'x' },
        ],
      }),
      cutTo: vi.fn(),
      save: vi.fn(),
    });
    await runSlash('/retry', retry);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('mine\n');
    expect(retry.s.cutTo).not.toHaveBeenCalled();
    expect(retry.notice).toHaveBeenCalledWith(expect.stringMatching(/Didn't retry/), 'warn');
  });
});

describe('what /retry says', () => {
  const NONE: Untouched = { nested: [], former: [], lost: [], leftOut: [], older: [], tooBig: [] };

  /** A session whose last message is the turn of `cp`, on checkpoints that answer as given. */
  function retryHost(plan: { conflicts: string[] }, untouched = NONE) {
    const cp = { sha: 'abc123', label: 'x', messageCount: 1, time: Date.now() };
    const restore = vi.fn(async () => ({ changed: ['M\ta.txt'], untouched }));
    const history = {
      checkpointing: true,
      checkpoints: async () => [cp],
      checkpointBefore: async (position: number) => (position === cp.messageCount ? cp : undefined),
      planRestore: vi.fn(async () => ({ ...plan, changed: [], untouched })),
      restore,
    };
    const host = fakeHost(tempDir('retry-says'), {
      history,
      conversation: Conversation.load({
        messages: [
          { role: 'assistant', content: 'hi' },
          { role: 'user', content: 'x' },
        ],
      }),
      cutTo: vi.fn(),
      save: vi.fn(),
    } as never);
    return { host, restore };
  }

  // A file name is whatever its maker typed: an escape sequence in one would retitle the terminal.
  it('names the files it would overwrite on one line, as they are written', async () => {
    const { host, restore } = retryHost({ conflicts: ['x\x1b]0;TITLE\x07y\nz', 'b.txt'] });
    await runSlash('/retry', host);
    expect(restore).not.toHaveBeenCalled();
    expect(host.s.cutTo).not.toHaveBeenCalled();
    expect(vi.mocked(host.notice).mock.calls[0][0]).toMatch(
      /^Didn't retry: 2 files may hold changes of yours from during or since the turn \(x\\u001b\]0;TITLE\\u0007y\\nz, b\.txt\), and/,
    );
  });

  // The files in a nested repository were not put back: the retry starts from them as they are.
  it('warns about a nested repository it left alone, after saying what it restored', async () => {
    const { host, restore } = retryHost({ conflicts: [] }, { ...NONE, nested: ['app'] });
    await runSlash('/retry', host);
    expect(restore).toHaveBeenCalledOnce();
    expect(vi.mocked(host.notice).mock.calls).toEqual([
      ['Retrying — restored 1 file first.', 'info'],
      ['/retry left `app/` as it is: it is a git repository of its own.', 'warn'],
    ]);
  });

  it('says nothing more when everything went back', async () => {
    const { host } = retryHost({ conflicts: [] });
    await runSlash('/retry', host);
    expect(vi.mocked(host.notice).mock.calls).toEqual([['Retrying — restored 1 file first.', 'info']]);
  });
});

describe('/undo and later rewinds', () => {
  it('an undo marks only its own file as quail’s: other outside edits stay flagged', async () => {
    const cwd = tempDir('undo-settle');
    writeFileSync(join(cwd, 'foo.txt'), 'foo0\n');
    writeFileSync(join(cwd, 'bar.txt'), 'bar0\n');
    const cps = openFileHistory({ cwd, conversation: '', checkpoints: true });
    await cps.startTurn('turn', 0);
    const [cp] = await cps.checkpoints();
    const endCall = await cps.begin({ name: 'run_command', risk: 'exec' });
    await editFileTool.run({ path: 'bar.txt', old_string: 'bar0', new_string: 'bar1' } as never, toolCtx(cwd) as never);
    await editFileTool.run({ path: 'foo.txt', old_string: 'foo0', new_string: 'foo1' } as never, toolCtx(cwd) as never);
    await endCall();
    await cps.endTurn();
    writeFileSync(join(cwd, 'foo.txt'), 'mine\n'); // the user's editor, after the turn
    const asked = fakeHost(cwd, { history: cps });
    await runSlash('/undo', asked); // foo.txt: asks, nothing written
    await promptOf(asked).onChoose('cancel');
    await runSlash('/undo', fakeHost(cwd, { history: cps })); // bar.txt: reverted
    expect(readFileSync(join(cwd, 'bar.txt'), 'utf8')).toBe('bar0\n');
    const { conflicts } = await cps.planRestore(cp);
    expect(conflicts).toEqual(['foo.txt']);
  });
});
