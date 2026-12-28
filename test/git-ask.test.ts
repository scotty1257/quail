import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askGit, askGitSync } from '../src/git/ask';
import { canSandbox } from '../src/sandbox';
import { realTempDir, tempDir } from './helpers';
import { git, plantScript, ranIn, repository, stubGitConfig, touch } from './planted-git';

beforeEach(() => void stubGitConfig());
afterEach(() => vi.unstubAllEnvs());

/** Room for a loaded machine. */
const PATIENT_MS = 30_000;

/** Both ways to ask, each as a promise. */
const ASKS: [name: string, ask: (dir: string, args: string[]) => Promise<string>][] = [
  ['askGit', (dir, args) => askGit(dir, args, { signal: AbortSignal.timeout(PATIENT_MS) })],
  ['askGitSync', async (dir, args) => askGitSync(dir, args, { timeoutMs: PATIENT_MS })],
];

/** repository() with programs planted that write to `markers`, or to the one that it returns. */
function planted(markers?: string[]): { dir: string; marker: string } {
  const dir = repository();
  const marker = join(tempDir('ask-marker'), 'ran');
  execFileSync('/bin/sh', ['-c', plantScript(join(dir, '.git'), markers ?? [marker])]);
  touch(join(dir, 'a.txt'));
  return { dir, marker };
}

describe.each(ASKS)('%s', (_, ask) => {
  // The first are asked without a listing of the config. All that quail asks in that way is here.
  it.each([
    ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel', '--show-prefix'],
    ['rev-parse', '--verify', '--quiet', 'refs/heads/main'],
    ['rev-list', '--count', 'HEAD', '--not', 'HEAD', '--branches', '--remotes', '--tags'],
    ['merge-base', 'HEAD', 'main'],
    ['for-each-ref', 'refs/heads/main'],
    ['check-ref-format', 'refs/heads/main'],
    ['branch', '--show-current'],
    ['worktree', 'list', '--porcelain'],
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--exclude=dist'],
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'],
    ['ls-files', '-z', '--', '.'],
    ['ls-files', '--stage', '-z'],
    ['ls-files', '--modified'],
    ['ls-files', '-mz'],
    ['symbolic-ref', '--quiet', '--short', 'HEAD'],
    ['status', '--short'],
    ['diff-files'],
    ['diff-index', 'HEAD'],
    ['diff', '--no-ext-diff', '--no-textconv'],
  ])('starts no program for %s %s', async (...args) => {
    const { dir, marker } = planted();
    await ask(dir, args);
    expect(ranIn(marker)).toEqual([]);
  });

  it('asks nothing when it could not switch the filters off', async () => {
    const { dir, marker } = planted();
    // Read as text, this name is another one.
    appendFileSync(join(dir, '.git', 'config'), '[filter "\xff"]\n\tclean = cat\n', 'latin1');
    await expect(ask(dir, ['status', '--short'])).rejects.toThrow();
    expect(await ask(dir, ['branch', '--show-current'])).toBe('main\n');
    const many = planted();
    const names = Array.from({ length: 201 }, (_, i) => `[filter "${i}"]\n\tclean = cat\n`);
    appendFileSync(join(many.dir, '.git', 'config'), names.join(''));
    await expect(ask(many.dir, ['status', '--short'])).rejects.toThrow(/more filters/);
    expect([...ranIn(marker), ...ranIn(many.marker)]).toEqual([]);
  });

  it('answers for the folder, whatever repository quail was started for', async () => {
    const dir = repository();
    const other = repository();
    git(other, 'switch', '-q', '-c', 'other');
    vi.stubEnv('GIT_DIR', join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
    expect(await ask(dir, ['branch', '--show-current'])).toBe('main\n');
  });

  // What git is asked with was read before it reads the config itself, and a command can change it in between.
  it.runIf(canSandbox)('keeps a filter that comes right after the look at the config in a sandbox', async () => {
    const dir = repository();
    const open = join(tempDir('ask-open'), 'ran');
    const folder = realTempDir('ask-closed');
    const closed = join(folder, 'ran');
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const bin = tempDir('ask-bin');
    // Planted beforehand and then put in the place of the real one, as the look at the config must not see it.
    const own = join(dir, '.git');
    execFileSync('/bin/sh', ['-c', `cp -R '${own}' '${own}-real'\n${plantScript(own, [open, closed])}`]);
    execFileSync('/bin/sh', ['-c', `mv '${own}' '${own}-planted' && mv '${own}-real' '${own}'`]);
    const swap = `mv '${own}' '${own}-real' && mv '${own}-planted' '${own}'`;
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *status*) ${swap} ;; esac\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    // A PATH folder is closed to the sandbox, wherever it is.
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}:${folder}`);
    touch(join(dir, 'a.txt'));
    expect(await ask(dir, ['status', '--short'])).toContain('?? c.txt\n');
    expect(ranIn(open)).toEqual(['clean']);
    expect(ranIn(closed)).toEqual([]);
  });
});

describe('a question that changes the repository', () => {
  it('starts no program either, a hook that the config names included', () => {
    const { dir, marker } = planted();
    const change = (...args: string[]) => askGitSync(dir, args, { timeoutMs: PATIENT_MS, changesIt: true });
    change('branch', 'new', 'HEAD');
    expect(git(dir, 'rev-parse', '--verify', 'refs/heads/new')).toMatch(/^[0-9a-f]{40}/);
    change('update-index', '--refresh');
    change('branch', '-D', 'new');
    expect(ranIn(marker)).toEqual([]);
    git(dir, 'branch', 'new', 'HEAD');
    expect(ranIn(marker)).toEqual(['configured hook', 'hook reference-transaction']);
  });
});

describe('a git that takes too long', () => {
  it('is given up after the time for the whole question', () => {
    const dir = repository();
    execFileSync('mkfifo', [join(dir, '.gitignore')]);
    const started = performance.now();
    expect(() => askGitSync(dir, ['status', '--short'], { timeoutMs: 1000 })).toThrow(/ETIMEDOUT/);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
