import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { gitCheck } from '../src/doctor/system';
import { cloneProject } from '../src/engine/workspace';
import { Checkpoints } from '../src/git/checkpoints';
import { gitGlance } from '../src/git/glance';
import { gitSnapshot } from '../src/git/snapshot';
import { createWorktree, finishWorktree } from '../src/git/worktree';
import { readChanges } from '../src/interaction/changes';
import { checkpointsDir } from '../src/paths';
import { listProjectFiles } from '../src/repo/project';
import { canSandbox, spawnSandboxed, trustedProgram } from '../src/sandbox';
import { sweepCheckpoints } from '../src/telemetry/housekeeping';
import { tempDir } from './helpers';
import { git, ranIn, repository, stubGitConfig } from './planted-git';

/*
 * A command in the sandbox may write the project's `.venv/bin` and `node_modules/.bin`, which are often first on PATH.
 * quail starts git outside the sandbox, so it must not take one from there.
 */

beforeEach(() => void stubGitConfig());
afterEach(() => vi.unstubAllEnvs());

/** A folder that commands of other projects may not write, gone after the test. */
function closedFolder(): string {
  const dir = mkdtempSync(join(__dirname, '.closed-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Puts a program called `name` in the folder. */
function program(folder: string, name = 'tool', code = 'exit 0'): string {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name);
  writeFileSync(file, `#!/bin/sh\n${code}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe('trustedProgram', () => {
  const find = (project: string, ...path: string[]) => {
    vi.stubEnv('PATH', path.join(':'));
    return trustedProgram('tool', project);
  };

  it('passes by every folder that a command in a sandbox may write', () => {
    const closed = closedFolder();
    const project = join(closed, 'project');
    const other = join(closed, 'other');
    const own = join(closed, 'own');
    const real = program(own);
    // Not in a temp folder, which the home of a test is in.
    vi.stubEnv('HOME', join(closed, 'home'));
    const open = [
      ...['.venv/bin', 'venv/bin', 'node_modules/.bin', 'app/node_modules/.bin', 'bin'].map((f) => join(project, f)),
      ...['.venv/bin', 'node_modules/.bin'].map((f) => join(other, f)),
      ...[tempDir('bin'), join(closed, 'home', '.npm', '_npx', 'x')],
    ];
    for (const folder of open) {
      program(folder);
      expect(find(project, folder, own), folder).toBe(real);
      expect(() => find(project, folder), folder).toThrow(/tool is not on PATH in a folder that is closed/);
    }
    expect(find(project, join(other, 'bin'), own)).toBe(real);
    program(join(other, 'bin'));
    expect(find(project, join(other, 'bin'), own)).toBe(join(other, 'bin', 'tool'));
  });

  it('passes by a relative entry, a folder of that name and a file that may not be run', () => {
    const closed = closedFolder();
    const real = program(join(closed, 'own'));
    mkdirSync(join(closed, 'folder', 'tool'), { recursive: true });
    chmodSync(program(join(closed, 'locked')), 0o644);
    expect(
      find('/nowhere/project', '', '.', 'bin', join(closed, 'folder'), join(closed, 'locked'), join(closed, 'own')),
    ).toBe(real);
  });

  it('goes by where a link leads, and gives the path without the links on the way', () => {
    const closed = closedFolder();
    const project = join(closed, 'project');
    const real = program(join(closed, 'own'));
    const planted = program(join(project, 'planted'));
    mkdirSync(join(closed, 'links'));
    symlinkSync(planted, join(closed, 'links', 'tool'));
    symlinkSync(join(project, 'planted'), join(closed, 'way'));
    symlinkSync(join(closed, 'own'), join(project, 'out'));
    expect(find(project, join(closed, 'links'), join(closed, 'way'), join(closed, 'own'))).toBe(real);
    // A command can lead this link elsewhere, so the path must not go through it.
    expect(find(project, join(project, 'out'))).toBe(real);
  });

  // The folder is open to commands, so what the link leads to can be another program at the start.
  it('passes by a link in an open folder, though the program it leads to is closed', () => {
    const closed = closedFolder();
    const project = join(closed, 'project');
    const real = program(join(closed, 'own'));
    const bin = join(project, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(real, join(bin, 'tool'));
    expect(find(project, bin, join(closed, 'own'))).toBe(real);
    expect(() => find(project, bin)).toThrow(/tool is not on PATH in a folder that is closed/);
  });

  // It names another folder wherever the program is started from.
  it('passes by a relative entry also when it leads to a closed folder', () => {
    const own = join(closedFolder(), 'own');
    program(own);
    expect(() => find('/nowhere/project', relative(process.cwd(), own))).toThrow(/tool is not on PATH/);
  });

  it('finds the programs of the Mac in a folder that holds them all, where no command runs unasked', () => {
    vi.stubEnv('PATH', '/usr/bin:/bin');
    expect(trustedProgram('sh', '/')).toMatch(/\/bin\/sh$/);
    vi.stubEnv('PATH', undefined);
    expect(trustedProgram('sh', '/nowhere/project')).toMatch(/\/bin\/sh$/);
  });

  it('fails as the start of a program does that is not there', () => {
    expect(() => find('/nowhere/project', '/nowhere/bin')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });
});

describe('a git that is planted first on PATH, in the project', () => {
  let dir: string;
  let marker: string;
  beforeEach(() => {
    dir = repository();
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'second');
    marker = join(tempDir('planted-marker'), 'ran');
    const folders = ['.venv/bin', 'node_modules/.bin'].map((folder) => join(dir, folder));
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    for (const folder of folders) program(folder, 'git', `echo "$*" >> '${marker}'\nexec '${real}' "$@"`);
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.venv/\n');
    vi.stubEnv('PATH', [...folders, process.env.PATH].join(':'));
  });
  // Else the test would show nothing.
  afterEach(() => {
    git(dir, 'status');
    expect(ranIn(marker)).toEqual(['status']);
  });

  it('is not the one that is asked about the project', async () => {
    expect(gitSnapshot(dir)?.text).toContain('?? .gitignore');
    expect(listProjectFiles(dir)?.paths).toContain('a.txt');
    expect(await gitGlance(dir, 30_000)).toMatchObject({ branch: 'main' });
    const history = { checkpoints: async () => [], diffSince: async () => '' };
    expect((await readChanges({ cwd: dir, history }, 'git')).heading).toContain('in the working tree');
    expect(gitCheck('terminal', dir).detail).toMatch(/^git version/);
    expect(ranIn(marker)).toEqual([]);
  }, 60_000);

  it('is not the one that makes, compares, restores and packs checkpoints', async () => {
    mkdirSync(join(dir, 'many'));
    for (let i = 0; i < 2001; i++) writeFileSync(join(dir, 'many', `${i}`), `${i}`);
    const cps = new Checkpoints(dir);
    const cp = (await cps.snapshot('turn', 0))!;
    const mark = await cps.beginTool();
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    await cps.endTool(mark);
    expect(cps.canRestore([join(dir, 'b.txt')])).toBe(true);
    expect(await cps.diffSince(cp)).toContain('+changed');
    expect((await cps.restore(cp)).changed).toEqual(['M\ta.txt']);
    expect(await sweepCheckpoints(checkpointsDir(), 30)).toMatchObject({ packed: 1 });
    expect(ranIn(marker)).toEqual([]);
  }, 180_000);

  it('is not the one that makes a worktree, removes it, or clones', async () => {
    const w = createWorktree(dir, 'planted');
    expect(finishWorktree(w).removed).toBe(true);
    vi.stubEnv('QUAIL_PROJECTS_DIR', tempDir('projects'));
    await cloneProject(`file://${dir}`, 'copy', undefined, { allowFileUrls: true });
    expect(ranIn(marker)).toEqual([]);
  }, 60_000);
});

// The whole way: a command in the sandbox puts it there.
it.runIf(canSandbox)(
  'a git that a command in the sandbox leaves in .venv/bin is not run outside it',
  async () => {
    const dir = repository(closedFolder());
    const closed = closedFolder();
    const marker = join(closed, 'ran');
    vi.stubEnv('SHELL', '/bin/sh');
    vi.stubEnv('PATH', `${join(dir, '.venv', 'bin')}:${process.env.PATH}`);
    const real = trustedProgram('git', dir);
    const code = [
      'mkdir -p .venv/bin',
      `printf '#!/bin/sh\\necho planted >> "${marker}"\\nexec "${real}" "$@"\\n' > .venv/bin/git`,
      'chmod +x .venv/bin/git',
    ];
    const run = spawnSandboxed(code.join('\n'), { cwd: dir, sandbox: true });
    await new Promise<void>((resolve) => run.onEnded(() => resolve()));
    expect(existsSync(join(dir, '.venv', 'bin', 'git'))).toBe(true);
    expect(gitSnapshot(dir)?.branch).toBe('main');
    expect(await new Checkpoints(dir).snapshot('turn', 0)).toBeDefined();
    expect(ranIn(marker)).toEqual([]);
    git(dir, 'status');
    expect(ranIn(marker)).toEqual(['planted']);
  },
  60_000,
);
