import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type FileHistory, forwardFileHistory, openFileHistory } from '../src/agent/filehistory';
import * as store from '../src/store/db';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { realTempDir as tempDir, toolCtx } from './helpers';

/** A project folder with `a.txt`, and a history taking checkpoints in it. */
function project(name: string) {
  const cwd = tempDir(name);
  writeFileSync(join(cwd, 'a.txt'), 'a0\n');
  const history = openFileHistory({ cwd, conversation: `conv-${name}`, checkpoints: true });
  return { cwd, history };
}

/** Run `change` inside a bracket for `call`, as Session runs a tool call. */
async function inBracket(h: FileHistory, call: Parameters<FileHistory['begin']>[0], change: () => unknown) {
  const end = await h.begin(call);
  try {
    await change();
  } finally {
    await end();
  }
}

/** The project-relative paths a restore line names (`M\ta.txt`). */
const paths = (lines: string[]) => lines.map((l) => l.split('\t').at(-1));

describe('FileHistory', () => {
  it('leaves it to the tool to say that a path below a file is wrong', async () => {
    const cwd = tempDir('fh-below');
    writeFileSync(join(cwd, 'notes'), 'a file');
    const h = openFileHistory({ cwd, conversation: 'c', checkpoints: true });
    await h.startTurn('write below a file', 0);
    for (const path of ['notes/a.md', 'notes/sub/a.md']) {
      const end = await h.begin({ name: 'write_file', risk: 'write', path: join(cwd, path) });
      await end();
    }
    expect((await h.startTurn('the next one', 1)).checkpoint).toBe(true);
  });

  it("counts what a bracketed call changed as quail's, and what changed outside one as someone else's", async () => {
    const { cwd, history } = project('fh-bracket');
    writeFileSync(join(cwd, 'b.txt'), 'b0\n');
    expect(await history.startTurn('change  a\nand b', 0)).toEqual({ checkpoint: true, notice: undefined });
    await inBracket(history, { name: 'run_command', risk: 'exec' }, () => writeFileSync(join(cwd, 'a.txt'), 'a1\n'));
    writeFileSync(join(cwd, 'b.txt'), 'mine\n'); // the owner's editor, mid-turn
    await history.endTurn();
    const [cp] = await history.checkpoints();
    expect(cp.label).toBe('change a and b');
    const plan = await history.planRestore(cp);
    expect(paths(plan.changed).sort()).toEqual(['a.txt', 'b.txt']);
    expect(plan.conflicts).toEqual(['b.txt']);
    await history.restore(cp, { keep: ['b.txt'] });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a0\n');
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('mine\n');
  });

  it('a read-only call is not measured: what changed meanwhile is not taken for quail’s', async () => {
    const { cwd, history } = project('fh-safe');
    await history.startTurn('look', 0);
    await inBracket(history, { name: 'read_file', risk: 'safe' }, () => writeFileSync(join(cwd, 'a.txt'), 'x\n'));
    await history.endTurn();
    const [cp] = await history.checkpoints();
    expect((await history.planRestore(cp)).conflicts).toEqual(['a.txt']);
    expect(await history.changedByQuail(cp)).toBe(false);
  });

  it('finds the checkpoint before a turn by its position, and a cut points later ones at the cut', async () => {
    const { history } = project('fh-position');
    await history.startTurn('one', 0);
    await history.endTurn();
    await history.startTurn('two', 2);
    await history.endTurn();
    await history.startTurn('three', 4);
    await history.endTurn();
    expect((await history.checkpointBefore(2))?.label).toBe('two');
    expect(await history.checkpointBefore(3)).toBeUndefined();
    history.cut(2);
    expect((await history.checkpoints()).map((c) => c.messageCount)).toEqual([0, 2, 2]);
    // The newest checkpoint at a position is the one before the turn that starts there now.
    expect((await history.checkpointBefore(2))?.label).toBe('three');
    expect(history.saved?.map((c) => c.label)).toEqual(['one', 'two', 'three']);
  });

  it('tells whether quail changed files since a checkpoint, leaving out what changed outside quail', async () => {
    const { cwd, history } = project('fh-changed');
    await history.startTurn('edit', 0);
    const [cp] = await history.checkpoints();
    await history.endTurn();
    expect(await history.changedByQuail(cp)).toBe(false);
    await history.startTurn('edit again', 2);
    await inBracket(history, { name: 'write_file', risk: 'write', path: join(cwd, 'a.txt') }, () =>
      writeFileTool.run({ path: 'a.txt', content: 'a1\n' } as never, toolCtx(cwd) as never),
    );
    await history.endTurn();
    expect(await history.changedByQuail(cp)).toBe(true);
  });

  it('undoes the last edit of its conversation, and a later rewind takes the undone file as quail’s', async () => {
    const { cwd, history } = project('fh-undo');
    const ctx = { ...toolCtx(cwd), conversation: history.conversation } as never;
    await history.startTurn('edit', 0);
    const [cp] = await history.checkpoints();
    for (const [from, to] of [
      ['a0', 'a1'],
      ['a1', 'a2'],
    ])
      await inBracket(history, { name: 'edit_file', risk: 'write', path: join(cwd, 'a.txt') }, () =>
        editFileTool.run({ path: 'a.txt', old_string: from, new_string: to } as never, ctx),
      );
    await history.endTurn();
    expect(await history.undo()).toMatchObject({ ok: true, path: join(cwd, 'a.txt') });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a1\n');
    // a1 is not what the turn left (a2), but /undo put it there, so /rewind need not ask about it.
    expect((await history.planRestore(cp)).conflicts).toEqual([]);
    expect(await history.undo()).toMatchObject({ ok: true });
    expect(await history.undo()).toBeUndefined();
  });

  it('after /clear, /undo and the checkpoint list start over with the new conversation (#215)', async () => {
    const { cwd, history } = project('fh-clear');
    const ctx = { ...toolCtx(cwd), conversation: history.conversation } as never;
    await history.startTurn('edit', 0);
    await editFileTool.run({ path: 'a.txt', old_string: 'a0', new_string: 'a1' } as never, ctx);
    await history.endTurn();
    history.newConversation('conv-after-clear');
    expect(history.conversation).toBe('conv-after-clear');
    expect(await history.undo()).toBeUndefined();
    expect(await history.checkpoints()).toHaveLength(0);
    // The next turn's checkpoint is the new conversation's first.
    await history.startTurn('again', 0);
    expect((await history.checkpoints()).map((c) => c.label)).toEqual(['again']);
  });

  it('without checkpoints it still keeps /undo, and offers nothing to rewind to', async () => {
    const cwd = tempDir('fh-off');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    const history = openFileHistory({ cwd, conversation: 'conv-fh-off' });
    expect(history.checkpointing).toBe(false);
    expect(history.deleteRecoverable).toBeUndefined();
    expect(await history.startTurn('edit', 0)).toEqual({ checkpoint: false });
    const ctx = { ...toolCtx(cwd), conversation: history.conversation } as never;
    await inBracket(history, { name: 'edit_file', risk: 'write', path: join(cwd, 'a.txt') }, () =>
      editFileTool.run({ path: 'a.txt', old_string: 'a0', new_string: 'a1' } as never, ctx),
    );
    await history.endTurn();
    expect(await history.checkpoints()).toEqual([]);
    expect(await history.checkpointBefore(0)).toBeUndefined();
    expect(history.saved).toBeUndefined();
    expect(await history.undo()).toMatchObject({ ok: true });
  });
});

describe('a call that asks as a write does but writes nothing (ask_expert)', () => {
  it('is not measured: what the owner saves while it runs is theirs, so a rewind asks about it', async () => {
    const { cwd, history } = project('fh-never');
    await history.startTurn('ask', 0);
    await inBracket(history, { name: 'run_command', risk: 'exec' }, () => writeFileSync(join(cwd, 'made.txt'), 'm\n'));
    await inBracket(history, { name: 'ask_expert', risk: 'write', never: true }, () =>
      writeFileSync(join(cwd, 'a.txt'), 'mine\n'),
    );
    await inBracket(history, { name: 'run_command', risk: 'exec' }, () => {});
    await history.endTurn();
    const [cp] = await history.checkpoints();
    expect((await history.planRestore(cp)).conflicts).toEqual(['a.txt']);
  });
});

describe('a subagent’s forwarded history', () => {
  it('takes no checkpoints of its own, and undoes into its parent’s conversation', async () => {
    const { history } = project('fh-child');
    const child = forwardFileHistory(history);
    expect(child.checkpointing).toBe(false);
    expect(child.deleteRecoverable).toBeUndefined(); // a subagent's `rm -rf` always asks
    expect(child.conversation).toBe(history.conversation);
    expect(await child.startTurn('task', 0)).toEqual({ checkpoint: false });
    expect(await child.checkpoints()).toEqual([]);
    expect(await history.checkpoints()).toEqual([]);
    history.newConversation('conv-cleared');
    expect(child.conversation).toBe('conv-cleared');
  });

  it("puts the subagent's commands and writes into the parent's turn, so a rewind takes them as quail's", async () => {
    const { cwd, history } = project('fh-forward');
    const child = forwardFileHistory(history);
    await history.startTurn('delegate', 0);
    await inBracket(history, { name: 'task', risk: 'safe', always: true }, async () => {
      // A command, then a write: the write's bracket must not take the command's change for the owner's.
      await inBracket(child, { name: 'run_command', risk: 'exec' }, () => writeFileSync(join(cwd, 'made.txt'), 'm\n'));
      await inBracket(child, { name: 'write_file', risk: 'write', path: join(cwd, 'a.txt') }, () =>
        writeFileTool.run({ path: 'a.txt', content: 'a1\n' } as never, toolCtx(cwd) as never),
      );
      await child.endTurn();
    });
    await history.endTurn();
    const [cp] = await history.checkpoints();
    const plan = await history.planRestore(cp);
    expect(paths(plan.changed).sort()).toEqual(['a.txt', 'made.txt']);
    expect(plan.conflicts).toEqual([]);
    await history.restore(cp);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a0\n'); // there before the subagent's write: kept (#222)
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
  });

  it('sees a file the owner saved while the subagent worked as theirs, so a rewind asks about it', async () => {
    const { cwd, history } = project('fh-forward-owner');
    const child = forwardFileHistory(history);
    await history.startTurn('delegate', 0);
    await inBracket(history, { name: 'task', risk: 'safe', always: true }, async () => {
      await inBracket(child, { name: 'run_command', risk: 'exec' }, () => writeFileSync(join(cwd, 'made.txt'), 'm\n'));
      writeFileSync(join(cwd, 'a.txt'), 'mine\n'); // the owner's editor, between two of the subagent's calls
      await inBracket(child, { name: 'read_file', risk: 'safe' }, () => {});
      await inBracket(child, { name: 'run_command', risk: 'exec' }, () => {});
    });
    await history.endTurn();
    const [cp] = await history.checkpoints();
    expect((await history.planRestore(cp)).conflicts).toEqual(['a.txt']);
  });

  it('a file the project ignores joins the snapshots when the subagent writes it, as when the parent does (#49)', async () => {
    const { cwd, history } = project('fh-forward-ignored');
    writeFileSync(join(cwd, '.gitignore'), 'local.cfg\n');
    writeFileSync(join(cwd, 'local.cfg'), 'v1\n');
    const child = forwardFileHistory(history);
    await history.startTurn('delegate', 0);
    await inBracket(history, { name: 'task', risk: 'safe', always: true }, () =>
      inBracket(child, { name: 'write_file', risk: 'write', path: join(cwd, 'local.cfg') }, () =>
        writeFileTool.run({ path: 'local.cfg', content: 'v2\n' } as never, toolCtx(cwd) as never),
      ),
    );
    await history.endTurn();
    const [cp] = await history.checkpoints();
    await history.restore(cp);
    expect(readFileSync(join(cwd, 'local.cfg'), 'utf8')).toBe('v1\n');
  });
});

describe('saved checkpoints', () => {
  const row = (id: string, cwd: string) => ({ id, mode: 'code' as const, model: 'small', title: null, cwd });

  it('round-trip: a resumed conversation reads back the checkpoints saved with it, in order', async () => {
    const { cwd, history } = project('fh-roundtrip');
    await history.startTurn('one', 0);
    await history.endTurn();
    await history.startTurn('two', 2);
    await history.endTurn();
    store.saveSession(row('fh-roundtrip', cwd), [], '', { checkpoints: history.saved });
    const back = openFileHistory({ cwd, conversation: 'fh-roundtrip', checkpoints: true, resume: true });
    expect(await back.checkpoints()).toEqual(await history.checkpoints());
    expect(back.newestSaved).toBe(2);
  });

  it('reads checkpoints saved in the old shape, without the fields later quails added', async () => {
    const { cwd, history } = project('fh-old');
    await history.startTurn('one', 0);
    await history.endTurn();
    const [{ sha, time }] = await history.checkpoints();
    store.saveSession(row('fh-old', cwd), [], '');
    // As an early quail wrote them: no `settled`, no `leftOut`.
    const old = JSON.stringify([{ sha, label: 'one', messageCount: 3, time }]);
    store.getDb().prepare('UPDATE sessions SET checkpoints = ? WHERE id = ?').run(old, 'fh-old');
    const back = openFileHistory({ cwd, conversation: 'fh-old', checkpoints: true, resume: true });
    expect(await back.checkpoints()).toEqual([{ sha, label: 'one', messageCount: 3, time }]);
    expect(back.newestSaved).toBe(3);
    expect((await back.checkpointBefore(3))?.sha).toBe(sha);
  });

  it('a new conversation reads nothing back, and one with checkpoints off reads nothing either', async () => {
    const { cwd } = project('fh-fresh');
    expect(openFileHistory({ cwd, conversation: 'nope', checkpoints: true }).newestSaved).toBeUndefined();
    expect(openFileHistory({ cwd, conversation: 'nope', resume: true }).newestSaved).toBeUndefined();
  });
});
