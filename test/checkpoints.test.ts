import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Checkpoints } from '../src/checkpoints';

/** A file of `bytes` zeros, sparse so the test writes almost nothing to disk. */
function sparseFile(path: string, bytes: number) {
  const fd = openSync(path, 'w');
  ftruncateSync(fd, bytes);
  closeSync(fd);
}

describe('checkpoints: which folders are snapshotted', () => {
  it('refuses a folder directly under home that is not a git repository, like ~/Downloads', () => {
    // The test setup points HOME at a temp directory.
    const downloads = join(homedir(), 'Downloads');
    mkdirSync(downloads, { recursive: true });
    expect(new Checkpoints(downloads).eligible).toBe(false);
    expect(new Checkpoints(homedir()).eligible).toBe(false);
  });

  it('accepts a git repository directly under home, and any deeper folder', () => {
    const project = join(homedir(), 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    expect(new Checkpoints(project).eligible).toBe(true);
    const deeper = join(homedir(), 'Documents', 'notes');
    mkdirSync(deeper, { recursive: true });
    expect(new Checkpoints(deeper).eligible).toBe(true);
  });
});

describe('checkpoints: what a snapshot leaves out', () => {
  it('skips archives, model weights, media and any file over 50 MB', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-big-'));
    writeFileSync(join(cwd, 'a.txt'), 'keep');
    const skipped = [
      'x.zip',
      'x.tar.gz',
      'x.tgz',
      'x.dmg',
      'x.iso',
      'm.gguf',
      'm.safetensors',
      'v.mp4',
      'v.mov',
      'v.mkv',
      's.mp3',
      's.wav',
      'x.tar',
    ];
    for (const f of skipped) writeFileSync(join(cwd, f), 'blob');
    mkdirSync(join(cwd, 'data'));
    sparseFile(join(cwd, 'data', 'huge.csv'), 51 * 1024 * 1024);
    sparseFile(join(cwd, 'data', '#[odd] *name!.csv'), 51 * 1024 * 1024); // matched literally, not as a pattern
    sparseFile(join(cwd, 'small.csv'), 1024);
    const cps = new Checkpoints(cwd);
    const cp = await cps.snapshot('one', 0);
    expect(cp).toBeDefined();
    // Delete everything, then rewind: only what the checkpoint holds comes back.
    for (const f of [...skipped, 'a.txt', 'small.csv', 'data/huge.csv', 'data/#[odd] *name!.csv']) rmSync(join(cwd, f));
    await cps.restore(cp!);
    expect(existsSync(join(cwd, 'a.txt'))).toBe(true);
    expect(existsSync(join(cwd, 'small.csv'))).toBe(true);
    expect(existsSync(join(cwd, 'data', 'huge.csv'))).toBe(false);
    expect(existsSync(join(cwd, 'data', '#[odd] *name!.csv'))).toBe(false);
    for (const f of skipped) expect(existsSync(join(cwd, f)), f).toBe(false);
  });
});

describe('checkpoints: names of changed files', () => {
  it('lists a changed file with a non-ASCII name as the plain path, not git’s quoted form', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-name-'));
    writeFileSync(join(cwd, 'café.txt'), 'before');
    const cps = new Checkpoints(cwd);
    const cp = await cps.snapshot('one', 0);
    writeFileSync(join(cwd, 'café.txt'), 'after');
    expect(await cps.changedSince(cp!)).toEqual(['M\tcafé.txt']);
  });
});

describe('checkpoints: a repository removed while the session is open', () => {
  it('rebuilds the repository on the next snapshot instead of warning about a git error', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-gone-'));
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('first', 0)).toBeDefined();
    // Housekeeping deletes the repository of an idle project; the session stays open.
    rmSync((cps as unknown as { gitDir: string }).gitDir, { recursive: true, force: true });
    writeFileSync(join(cwd, 'a.txt'), 'two');
    const cp = await cps.snapshot('second', 1);
    expect(cp).toBeDefined();
    expect(cps.takeWarning()).toBeUndefined();
  });
});

// The shadow index is staged again around every tool call, so it knows files no snapshot holds (#199). Restorable
// means: what is on disk is what a rewind would put back.
describe('checkpoints: a file made or changed since the turn started is not restorable (#199)', () => {
  async function project() {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-turn-'));
    writeFileSync(join(cwd, 'a.txt'), 'v1');
    writeFileSync(join(cwd, 'b.txt'), 'b1');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'x.ts'), 'x');
    mkdirSync(join(cwd, 'docs'));
    writeFileSync(join(cwd, 'docs', 'old.md'), 'old');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    return { cwd, cps, can: (...parts: string[]) => cps.canRestore([join(cwd, ...parts)]) };
  }
  /** One tool call of quail's, which stages the work tree before and after it. */
  async function toolCall(cps: Checkpoints, run: () => void = () => {}) {
    const before = await cps.beginTool();
    run();
    await cps.endTool(before);
  }

  it('answers false for a file the owner made or edited while the turn runs, once a tool call has staged it', async () => {
    const { cwd, cps, can } = await project();
    writeFileSync(join(cwd, 'notes.txt'), 'my notes');
    writeFileSync(join(cwd, 'a.txt'), 'v2');
    writeFileSync(join(cwd, 'docs', 'new.md'), 'new');
    await toolCall(cps);
    expect(can('notes.txt')).toBe(false);
    expect(can('a.txt')).toBe(false);
    // A folder that holds one such file.
    expect(can('docs')).toBe(false);
    expect(cps.canRestore([join(cwd, 'b.txt'), join(cwd, 'a.txt')])).toBe(false);
    // What the turn found and nobody touched is as restorable as before.
    expect(can('b.txt')).toBe(true);
    expect(can('src')).toBe(true);
    expect(can('docs', 'old.md')).toBe(true);
  });

  it('answers false for an edit made after the last tool call, which nothing has staged', async () => {
    const { cwd, cps, can } = await project();
    await toolCall(cps);
    writeFileSync(join(cwd, 'a.txt'), 'v2');
    writeFileSync(join(cwd, 'b.txt'), 'b1, and more');
    expect(can('a.txt')).toBe(false);
    expect(can('b.txt')).toBe(false);
    expect(can('src')).toBe(true);
  });

  // The fail-closed reading: quail's own files of this turn ask too. A rewind would not bring them back as they are.
  it("answers false for a file quail's own tool call made or changed this turn", async () => {
    const { cwd, cps, can } = await project();
    await toolCall(cps, () => {
      writeFileSync(join(cwd, 'scratch.py'), 'print(1)');
      writeFileSync(join(cwd, 'b.txt'), 'b2');
    });
    expect(can('scratch.py')).toBe(false);
    expect(can('b.txt')).toBe(false);
    expect(can('a.txt')).toBe(true);
  });

  it('answers false once the turn is over: no snapshot of the files as they are now exists', async () => {
    const { cps, can } = await project();
    expect(can('b.txt')).toBe(true);
    await cps.settle();
    expect(can('b.txt')).toBe(false);
    expect(await cps.snapshot('t2', 1)).toBeDefined();
    expect(can('b.txt')).toBe(true);
  });
});

describe('checkpoints: whether deleting a path can be undone', () => {
  it('answers false for a project file before any snapshot, since /rewind has nothing to restore', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, 'a.txt'), 'one');
    expect(new Checkpoints(cwd).canRestore([join(cwd, 'a.txt')])).toBe(false);
  });

  it('answers true after a snapshot for a tracked file and for a folder of ordinary files', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, 'a.txt'), 'one');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'a.ts'), 'a');
    writeFileSync(join(cwd, 'src', 'b.ts'), 'b');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
    expect(cps.canRestore([join(cwd, 'src')])).toBe(true);
  });

  it('answers true for a path that does not exist, with or without a snapshot', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    expect(cps.canRestore([join(cwd, 'gone.txt')])).toBe(true);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'gone.txt')])).toBe(true);
  });

  it('answers false for a file the project ignores, and for a folder that contains one', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, '.gitignore'), 'secret.txt\n');
    writeFileSync(join(cwd, 'secret.txt'), 'x');
    mkdirSync(join(cwd, 'box'));
    writeFileSync(join(cwd, 'box', 'secret.txt'), 'x');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'secret.txt')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'box')])).toBe(false);
  });

  it('answers false for files the snapshot always leaves out, like databases and logs', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, 'data.db'), 'x');
    writeFileSync(join(cwd, 'app.log'), 'x');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'data.db')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'app.log')])).toBe(false);
  });

  it('answers true for build and dependency folders even before any snapshot, and false for .git', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    mkdirSync(join(cwd, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(cwd, 'node_modules', 'x', 'index.js'), 'x');
    mkdirSync(join(cwd, 'dist'));
    writeFileSync(join(cwd, 'dist', 'out.js'), 'x');
    mkdirSync(join(cwd, '.git'));
    const cps = new Checkpoints(cwd);
    expect(cps.canRestore([join(cwd, 'node_modules', 'x', 'index.js')])).toBe(true);
    expect(cps.canRestore([join(cwd, 'dist')])).toBe(true);
    expect(cps.canRestore([join(cwd, '.git')])).toBe(false);
  });

  it('answers false for a path outside the project and for the project root itself', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([dirname(cwd)])).toBe(false);
    expect(cps.canRestore([cwd])).toBe(false);
  });

  it('answers false when any one path in the list cannot be undone', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, '.gitignore'), 'secret.txt\n');
    writeFileSync(join(cwd, 'tracked.txt'), 'x');
    writeFileSync(join(cwd, 'secret.txt'), 'x');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'tracked.txt'), join(cwd, 'secret.txt')])).toBe(false);
  });
});
