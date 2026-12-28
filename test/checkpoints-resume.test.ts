import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { openFileHistory } from '../src/agent/filehistory';
import { type Config, DEFAULTS } from '../src/config';
import { Checkpoints } from '../src/git/checkpoints';
import { savedConversation } from '../src/interaction/lifecycle';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { gitThrough, tempDir } from './helpers';

const config = (): Config => ({ ...structuredClone(DEFAULTS), checkpoints: true, grounding: 'off' });

describe('checkpoints after /resume (#42)', () => {
  it('a resumed session can rewind the turns from before the resume, and asks about later outside edits', async () => {
    const cwd = tempDir('resume-cp');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    const first = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    const history = first.history;
    await history.startTurn('first turn', 0);
    const endCall = await history.begin({ name: 'run_command', risk: 'exec' });
    writeFileSync(join(cwd, 'a.txt'), 'a1\n');
    await endCall();
    await history.endTurn();
    first.conversation.apply({
      kind: 'append',
      messages: [
        { role: 'user', kind: 'owner', content: 'first turn' },
        { role: 'assistant', content: 'done' },
      ],
    });
    first.save();

    writeFileSync(join(cwd, 'a.txt'), 'edited after the session ended\n');
    const resumed = createSession({ config: config(), mode: 'code', cwd, model: 'small', id: first.id });
    const again = await resumed.history.checkpoints();
    expect(again.map((c) => c.label)).toEqual(['first turn']);
    const plan = await resumed.history.planRestore(again[0]);
    expect(plan.conflicts).toEqual(['a.txt']);
  });

  it('drops a saved checkpoint whose commit is gone, instead of failing the rewind', async () => {
    const cwd = tempDir('resume-cp-gone');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    const first = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    await first.history.startTurn('real', 0);
    first.history.saved?.push({ sha: 'f'.repeat(40), label: 'gone', messageCount: 2, time: Date.now() });
    first.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: 'x' }] });
    first.save();
    const resumed = createSession({ config: config(), mode: 'code', cwd, model: 'small', id: first.id });
    expect((await resumed.history.checkpoints()).map((c) => c.label)).toEqual(['real']);
  });

  // One of its own turns that goes missing in the list hides what the owner changed after it.
  it.each<[string, string, string[]]>([
    ['is stopped', 'kill -TERM $$', ['one', 'two', 'three', 'four']],
    ['dies of something else', "echo 'fatal: Out of memory, malloc failed' >&2; exit 128", ['one', 'three', 'four']],
  ])("asks about the owner's changes also when the git that looks for a checkpoint %s", async (_, fails, offered) => {
    onTestFinished(() => void vi.unstubAllEnvs());
    const cwd = tempDir('resume-cp-stopped');
    const at = (name: string) => join(cwd, name);
    writeFileSync(at('a.txt'), 'a0\n');
    const before = new Checkpoints(cwd);
    /** A turn in which quail makes one file. */
    const turn = async (cps: Checkpoints, label: string) => {
      const cp = (await cps.snapshot(label, 0))!;
      const mark = await cps.beginTool();
      writeFileSync(at(`${label}.txt`), 'by quail\n');
      await cps.endTool(mark);
      await cps.settle();
      return cp;
    };
    await turn(before, 'one');
    writeFileSync(at('a.txt'), 'edited by the owner\n');
    writeFileSync(at('owner.txt'), 'the only copy\n');
    const second = await turn(before, 'two');
    await turn(before, 'three');
    const saved = structuredClone(before.saved);

    gitThrough((real) => `case " $* " in *' cat-file -e ${second.sha}'*) ${fails} ;; esac\nexec ${real} "$@"`);
    const cps = new Checkpoints(cwd);
    await cps.resume(saved);
    await turn(cps, 'four');
    expect(cps.list.map((cp) => cp.label)).toEqual(offered);
    // None is lost to the conversation, whatever git said.
    expect(cps.saved.map((cp) => cp.label).sort()).toEqual(['four', 'one', 'three', 'two']);
    const { conflicts } = await cps.planRestore(cps.list[0]!);
    expect(conflicts).toEqual(expect.arrayContaining(['a.txt', 'owner.txt']));
    await cps.restore(cps.list[0]!, { keep: conflicts });
    expect(readFileSync(at('owner.txt'), 'utf8')).toBe('the only copy\n');
    expect(readFileSync(at('a.txt'), 'utf8')).toBe('edited by the owner\n');
  });

  // `quail code --worktree -c`: each folder has a shadow repository of its own, and one can't restore the other's.
  it('a turn in a worktree leaves the checkpoints of the project saved, and the other way round', async () => {
    const project = tempDir('resume-cp-project');
    const worktree = tempDir('resume-cp-worktree');
    const first = createSession({ config: config(), mode: 'code', cwd: project, model: 'small' });
    /** Takes the conversation up in `cwd`, returns the turns /rewind offers there, and goes on with one more. */
    async function goOn(cwd: string, label: string): Promise<string[]> {
      const saved = savedConversation(store.loadSessionById(first.id));
      const s = createSession({ config: config(), mode: 'code', cwd, model: 'small', id: first.id, ...saved });
      const offered = (await s.history.checkpoints()).map((c) => c.label);
      await s.history.startTurn(label, 0);
      s.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: label }] });
      s.save();
      return offered;
    }
    expect(await goOn(project, 'one')).toEqual([]);
    expect(await goOn(worktree, 'two')).toEqual([]);
    expect(await goOn(project, 'three')).toEqual(['one']);
    expect(await goOn(worktree, 'four')).toEqual(['two']);
    expect(await goOn(project, 'five')).toEqual(['one', 'three']);
  });

  it('in a worktree, a turn that edits an ignored file goes back to how it began there', async () => {
    const [project, worktree] = [tempDir('resume-cp-project'), tempDir('resume-cp-worktree')];
    const at = (name: string) => join(worktree, name);
    writeFileSync(join(project, 'a.txt'), 'in the project');
    writeFileSync(at('.gitignore'), '.env\n');
    writeFileSync(at('.env'), 'KEY=mine');
    writeFileSync(at('a.txt'), 'a0');
    const before = new Checkpoints(project);
    await before.snapshot('one', 0);
    const cps = new Checkpoints(worktree);
    await cps.resume(before.saved);
    const cp = (await cps.snapshot('two', 2))!;
    const byQuail = async (change: () => void) => {
      const mark = await cps.beginTool();
      change();
      await cps.endTool(mark);
    };
    await byQuail(() => writeFileSync(at('a.txt'), 'a1'));
    await cps.adoptIgnored(at('.env')); // amends the checkpoint of this turn, not one of the project's
    await byQuail(() => writeFileSync(at('.env'), 'KEY=quail'));
    await cps.settle();
    expect(cps.saved.map((c) => c.sha)).toEqual([before.list[0].sha, cp.sha]);
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
    await cps.restore(cp);
    expect([readFileSync(at('a.txt'), 'utf8'), readFileSync(at('.env'), 'utf8')]).toEqual(['a0', 'KEY=mine']);
    expect(cps.saved.map((c) => c.label)).toEqual(['one', 'two']);
  });

  describe('are saved again with the conversation when it goes on', () => {
    afterEach(() => vi.unstubAllEnvs());

    /** Where no checkpoint can be taken, or none can be read back: a folder to go on in, with that set up. */
    const places: [string, () => string][] = [
      ['a folder directly under home, which gets no checkpoints', () => mkdtempSync(join(homedir(), 'plain-'))],
      [
        'a new folder without git on the Mac',
        () => {
          vi.stubEnv('PATH', tempDir('resume-cp-no-git'));
          return tempDir('resume-cp-new');
        },
      ],
      [
        'a new folder when quail can write no checkpoints',
        () => {
          const data = tempDir('resume-cp-data');
          writeFileSync(join(data, 'checkpoints'), 'a file where the folder goes');
          vi.stubEnv('QUAIL_DATA_DIR', data);
          return tempDir('resume-cp-new');
        },
      ],
    ];

    it.each(places)('in %s', async (_where, goOnIn) => {
      const project = new Checkpoints(tempDir('resume-cp-project'));
      await project.snapshot('one', 0);
      const cps = new Checkpoints(goOnIn());
      await cps.resume(project.saved);
      expect(await cps.snapshot('two', 1)).toBeUndefined();
      expect(cps.saved).toEqual(project.list);
      expect(cps.list).toEqual([]); // nothing to rewind to here
    });

    /** What keeps a snapshot from being taken in a folder that has some, given its checkpoint repository. */
    const obstacles: [string, (gitDir: string) => void][] = [
      ['git is missing', () => vi.stubEnv('PATH', tempDir('resume-cp-no-git'))],
      ['git ran out of time in a large folder, and left its lock', (dir) => mkdirSync(join(dir, 'index.lock'))],
      ['its checkpoints can only be read', (dir) => chmodSync(join(dir, 'info'), 0o500)],
    ];

    it.each(obstacles)('in the same folder, when %s', async (_what, getInTheWay) => {
      const cwd = tempDir('resume-cp-same');
      const first = new Checkpoints(cwd);
      await first.snapshot('one', 0);
      const cps = new Checkpoints(cwd);
      const { gitDir } = cps as unknown as { gitDir: string };
      onTestFinished(() => chmodSync(join(gitDir, 'info'), 0o700)); // or the test run can't delete its temp folder
      getInTheWay(gitDir);
      await cps.resume(first.saved);
      expect(await cps.snapshot('two', 1)).toBeUndefined();
      expect(cps.saved).toEqual(first.list);
    });

    it('and quail quits before it has read them all back', async () => {
      const cwd = tempDir('resume-cp-quit');
      const first = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
      await first.history.startTurn('one', 2);
      first.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: 'x' }] });
      first.save();
      const saved = store.loadSessionById(first.id);
      if (!saved) throw new Error('nothing was saved');
      const resumed = createSession({
        config: config(),
        mode: 'code',
        cwd,
        model: 'small',
        ...savedConversation(saved),
      });
      resumed.history.cut(1); // what an edit of an earlier message does to them counts too
      resumed.save();
      expect(store.loadCheckpoints(first.id)).toMatchObject([{ label: 'one', messageCount: 1 }]);
      expect(await resumed.history.checkpoints()).toMatchObject([{ label: 'one', messageCount: 1 }]);
    });
  });

  it('a /clear while the saved checkpoints are still being read keeps them out of the new conversation (#215)', async () => {
    const cwd = tempDir('resume-cp-clear');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    const first = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    await first.history.startTurn('old turn', 0);
    first.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: 'x' }] });
    first.save();

    // The read of the saved list is queued behind the repository's start; /clear comes before it finishes.
    const resumed = openFileHistory({ cwd, conversation: first.id, checkpoints: true, resume: true });
    resumed.newConversation('new-key');
    expect(await resumed.checkpoints()).toEqual([]);
    await resumed.startTurn('new turn', 0);
    expect((await resumed.checkpoints()).map((c) => c.label)).toEqual(['new turn']);
  });
});
