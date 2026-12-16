import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Checkpoints } from '../src/git/checkpoints';
import { editFileTool } from '../src/tools/edit';
import { tempDir, toolCtx } from './helpers';

/** One file tool call the way the agent loop makes it: adopt, bracket with beginTool and endTool, settle. */
async function edit(cps: Checkpoints, proj: string, path: string, from: string, to: string) {
  await cps.adoptIgnored(join(proj, path));
  const mark = await cps.beginTool();
  await editFileTool.run({ path, old_string: from, new_string: to } as never, toolCtx(proj) as never);
  await cps.endTool(mark);
  await cps.settle();
}

const mode = (file: string) => (statSync(file).mode & 0o777).toString(8);

describe('rewind keeps permissions (#247)', () => {
  it('keeps a 0600 file 0600', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'secrets.toml');
    writeFileSync(file, 'key = "a"\n');
    chmodSync(file, 0o600);
    const cps = new Checkpoints(proj);
    const cp = (await cps.snapshot('turn', 0))!;
    await edit(cps, proj, 'secrets.toml', '"a"', '"b"');
    await cps.restore(cp);
    expect(readFileSync(file, 'utf8')).toBe('key = "a"\n');
    expect(mode(file)).toBe('600');
  });

  it('keeps a group-writable file and an executable script as they were', async () => {
    const proj = tempDir('proj');
    writeFileSync(join(proj, 'shared.txt'), 'a\n');
    chmodSync(join(proj, 'shared.txt'), 0o664);
    writeFileSync(join(proj, 'run.sh'), 'echo a\n');
    chmodSync(join(proj, 'run.sh'), 0o750);
    const cps = new Checkpoints(proj);
    const cp = (await cps.snapshot('turn', 0))!;
    await edit(cps, proj, 'shared.txt', 'a', 'b');
    await edit(cps, proj, 'run.sh', 'a', 'b');
    await cps.restore(cp);
    expect(mode(join(proj, 'shared.txt'))).toBe('664');
    expect(mode(join(proj, 'run.sh'))).toBe('750');
  });

  it('still rewinds a chmod of the executable bit', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'run.sh');
    writeFileSync(file, 'echo a\n');
    chmodSync(file, 0o755);
    const cps = new Checkpoints(proj);
    const cp = (await cps.snapshot('turn', 0))!;
    chmodSync(file, 0o644);
    writeFileSync(file, 'echo b\n');
    await cps.settle();
    await cps.restore(cp);
    expect(mode(file)).toBe('755');
  });
});

describe('rewind of a committed file under a build folder (#248)', () => {
  const repo = () => {
    const proj = tempDir('proj');
    mkdirSync(join(proj, 'build'));
    writeFileSync(join(proj, 'build', 'release.sh'), 'echo release\n');
    writeFileSync(join(proj, 'fixture.db'), 'rows\n');
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: proj });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'scripts');
    return proj;
  };

  it("restores quail's edit to a file the project's git tracks", async () => {
    const proj = repo();
    const file = join(proj, 'build', 'release.sh');
    const cps = new Checkpoints(proj);
    const cp = (await cps.snapshot('turn', 0))!;
    await edit(cps, proj, 'build/release.sh', 'release', 'broken');
    await cps.restore(cp);
    expect(readFileSync(file, 'utf8')).toBe('echo release\n');
  });

  it('restores a tracked fixture matching an excluded pattern', async () => {
    const proj = repo();
    const cps = new Checkpoints(proj);
    const cp = (await cps.snapshot('turn', 0))!;
    await edit(cps, proj, 'fixture.db', 'rows', 'junk');
    await cps.restore(cp);
    expect(readFileSync(join(proj, 'fixture.db'), 'utf8')).toBe('rows\n');
  });

  it('keeps untracked build output out of snapshots', async () => {
    const proj = repo();
    writeFileSync(join(proj, 'build', 'out.js'), 'x\n');
    const cps = new Checkpoints(proj);
    const cp = (await cps.snapshot('turn', 0))!;
    await edit(cps, proj, 'build/out.js', 'x', 'y');
    await cps.restore(cp);
    expect(readFileSync(join(proj, 'build', 'out.js'), 'utf8')).toBe('y\n');
  });

  it('does not call deleting tracked files in build/ free, but still does for untracked output', async () => {
    const proj = repo();
    mkdirSync(join(proj, 'dist'));
    writeFileSync(join(proj, 'dist', 'bundle.js'), 'x\n');
    const cps = new Checkpoints(proj);
    await cps.snapshot('turn', 0);
    expect(cps.canRestore([join(proj, 'dist')])).toBe(true);
    expect(cps.canRestore([join(proj, 'build')])).toBe(false);
    rmSync(join(proj, 'dist'), { recursive: true });
  });

  it('asks when git cannot say whether a build folder is tracked', async () => {
    const proj = tempDir('proj');
    mkdirSync(join(proj, 'build'));
    writeFileSync(join(proj, 'build', 'release.sh'), 'echo release\n');
    writeFileSync(join(proj, '.git'), 'not a gitfile\n'); // git fails on it, and not with "not a git repository"
    const cps = new Checkpoints(proj);
    await cps.snapshot('turn', 0);
    expect(cps.canRestore([join(proj, 'build')])).toBe(false);
  });
});
