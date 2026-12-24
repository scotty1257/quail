import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type FileHistory, openFileHistory } from '../src/agent/filehistory';
import { cmdRewind } from '../src/interaction/slash/history';

/**
 * Checkpoints refuse the home folder and a non-git folder directly under it (~/Documents): a snapshot would copy
 * everything there every turn. The owner has to hear that before relying on /rewind (#169). test/setup.ts gives every
 * test file a temp HOME, so these folders are under it.
 */
function folderUnderHome(name: string): string {
  const dir = join(homedir(), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'notes.txt'), 'one');
  return dir;
}

/** A conversation's file history in `cwd`, taking checkpoints. */
const historyIn = (cwd: string) => openFileHistory({ cwd, conversation: 'c', checkpoints: true });

/** What /rewind tells the owner in a session with this file history. */
async function rewindSays(history: FileHistory): Promise<string[]> {
  const said: string[] = [];
  const session = { history, mode: 'work', catchUp: () => undefined };
  const host = { session: () => session, notice: (text: string) => said.push(text) };
  await cmdRewind({ host, rest: [] } as never);
  return said;
}

const OFF =
  "Checkpoints are off in this folder: it is directly under your home folder and is not a git repository, so a snapshot would copy everything in it. /rewind and /retry can't restore files here. Run git init in it, or open a subfolder.";

describe('a folder where checkpoints can never be taken', () => {
  it('says so once, at the first turn, with what to do', async () => {
    const cps = historyIn(folderUnderHome('Documents'));
    expect(await cps.startTurn('t', 0)).toEqual({ checkpoint: false, notice: OFF });
    expect(await cps.startTurn('t2', 1)).toEqual({ checkpoint: false, notice: undefined });
  });

  it('/rewind says why there is nothing to rewind to, not "No checkpoints yet"', async () => {
    const cps = historyIn(folderUnderHome('Desktop'));
    expect(await rewindSays(cps)).toEqual([OFF]);
  });

  it('names the home folder itself', async () => {
    const cps = historyIn(homedir());
    expect((await cps.startTurn('t', 0)).notice).toBe(
      "Checkpoints are off in this folder: it is your home folder, so a snapshot would copy everything in it. /rewind and /retry can't restore files here. Open a project folder instead.",
    );
  });
});

describe('a folder where checkpoints work', () => {
  it('a git repository directly under home gets no notice, and /rewind says none was taken yet', async () => {
    const dir = folderUnderHome('project');
    mkdirSync(join(dir, '.git'));
    const cps = historyIn(dir);
    expect(cps.offReason).toBeUndefined();
    expect(await rewindSays(cps)).toEqual(['No checkpoints yet — one is taken at the start of every turn']);
    expect(await cps.startTurn('t', 0)).toEqual({ checkpoint: true, notice: undefined });
  });

  it('a subfolder of a folder under home gets no notice', async () => {
    const dir = join(folderUnderHome('Documents'), 'letters');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'one');
    expect(await historyIn(dir).startTurn('t', 0)).toEqual({ checkpoint: true, notice: undefined });
  });
});
