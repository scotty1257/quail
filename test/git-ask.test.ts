import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { askGit, askGitSync } from '../src/git/ask';
import { settingsEnv } from '../src/git/settingsenv';
import { gitThrough, realTempDir, tempDir } from './helpers';
import { canStartSandbox } from './own-sandbox';
import { git, plantScript, ranIn, repository, stubGitConfig, touch, withoutEventSwitch } from './planted-git';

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
    ['ls-files', '--stage', '-z', '--', ':/'],
    ['ls-files', '--', ':(top,attr:filter=x)'],
    ['ls-files', '--', ':/', ':(top,exclude,attr:!filter)', ':(top,exclude,attr:-filter)'],
    ['config', '--list', '--name-only', '-z'],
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
  it.runIf(canStartSandbox)('keeps a filter that comes right after the look at the config in a sandbox', async () => {
    const dir = repository();
    const open = join(tempDir('ask-open'), 'ran');
    const folder = realTempDir('ask-closed');
    const closed = join(folder, 'ran');
    plantedLater(dir, 'status', [open, closed]);
    // A PATH folder is closed to the sandbox, wherever it is.
    vi.stubEnv('PATH', `${process.env.PATH}:${folder}`);
    touch(join(dir, 'a.txt'));
    expect(await ask(dir, ['status', '--short'])).toContain('?? c.txt\n');
    expect(ranIn(open)).toEqual(['clean']);
    expect(ranIn(closed)).toEqual([]);
  });

  it('gives no answer when the listing of the config is cut short', async () => {
    const dir = repository();
    gitThrough((real) => `case "$*" in *'config --list'*) printf 'filter.x.cl'; exit ;; esac\nexec ${real} "$@"`);
    await expect(async () => ask(dir, ['status', '--short'])).rejects.toThrow('git listed its config in another form.');
  });

  // The conversation may have read a secret: its commands are offline then, and so is a program that one planted.
  it.runIf(canStartSandbox)('keeps such a filter off the network, and from the servers on this Mac', async () => {
    const dir = repository();
    const ran = join(tempDir('ask-net'), 'ran');
    filterLater(dir, `nc -z -w 5 127.0.0.1 ${await openPort()} </dev/null >/dev/null 2>&1; echo $? >> '${ran}'; cat`);
    touch(join(dir, 'a.txt'));
    await ask(dir, ['status', '--short']);
    expect(ranIn(ran)).toEqual(['1']);
    git(dir, 'status', '--short');
    expect(ranIn(ran)).toEqual(['0']);
  });
});

/** Has the repository's config name `clean` as the filter of all its files from right after quail's look at it. */
function filterLater(dir: string, clean: string): void {
  writeFileSync(join(dir, '.gitattributes'), '* filter=x\n');
  const lines = join(tempDir('ask-filter'), 'config');
  writeFileSync(lines, `[filter "x"]\n\tclean = "${clean}"\n`);
  const plant = `cat '${lines}' >> '${dir}/.git/config'`;
  gitThrough((real) => `case "$*" in *'config --list'*) ${real} "$@"; ${plant}; exit ;; esac\nexec ${real} "$@"`);
}

/** Has the programs of plantScript in the repository from the moment that git is started for `subcommand`. */
function plantedLater(dir: string, subcommand: string, markers: string[]): void {
  const own = join(dir, '.git');
  execFileSync('/bin/sh', ['-c', `cp -R '${own}' '${own}-real'\n${plantScript(own, markers)}`]);
  execFileSync('/bin/sh', ['-c', `mv '${own}' '${own}-planted' && mv '${own}-real' '${own}'`]);
  const swap = `[ -e '${own}-planted' ] && mv '${own}' '${own}-real' && mv '${own}-planted' '${own}'`;
  gitThrough((real) => `case " $* " in *' ${subcommand} '*) ${swap} ;; esac\nexec ${real} "$@"`);
}

/** A port on this Mac that takes a connection, for the time of the test. */
async function openPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => void server.close());
  return (server.address() as AddressInfo).port;
}

describe('a question that changes the repository', () => {
  it('starts no program either, a hook that the config names included', () => {
    const { dir, marker } = planted();
    const change = (...args: string[]) =>
      askGitSync(dir, args, { timeoutMs: PATIENT_MS, changes: [join(dir, '.git')] });
    change('branch', 'new', 'HEAD');
    expect(git(dir, 'rev-parse', '--verify', 'refs/heads/new')).toMatch(/^[0-9a-f]{40}/);
    change('update-index', '--refresh');
    change('branch', '-D', 'new');
    expect(ranIn(marker)).toEqual([]);
    git(dir, 'branch', 'new', 'HEAD');
    expect(ranIn(marker)).toEqual(['configured hook', 'hook reference-transaction']);
  });
});

/** Whether the git on PATH has a switch for all hooks of an event (withoutEventSwitch). */
function hasEventSwitch(): boolean {
  const { dir, marker } = planted();
  const env = { ...process.env, ...settingsEnv([['hook.reference-transaction.enabled', 'false']]) };
  execFileSync('git', ['branch', 'new', 'HEAD'], { cwd: dir, env });
  return !ranIn(marker).includes('configured hook');
}

describe('a git that has no switch for an event', () => {
  it('starts no hook either that the config names when quail looks at it', () => {
    withoutEventSwitch();
    expect(hasEventSwitch()).toBe(false);
    const { dir, marker } = planted();
    askGitSync(dir, ['branch', 'new', 'HEAD'], { timeoutMs: PATIENT_MS, changes: [join(dir, '.git')] });
    askGitSync(dir, ['status', '--short'], { timeoutMs: PATIENT_MS, index: join(dir, '.git', 'index') });
    expect(ranIn(marker)).toEqual([]);
  });
});

describe.each([
  ['the git that is here', () => {}],
  ['a git that has no switch for an event', withoutEventSwitch],
])('a hook that comes right after the look at the config, with %s', (_, prepare) => {
  /** What it adds its name to: a file in a temp folder, and one where the sandbox lets no command write. */
  let open: string;
  let closed: string;
  /** The hooks that git may start then. Without the switch it is those in the config, and the sandbox holds them. */
  let started: string[];
  beforeEach(() => {
    prepare();
    started = hasEventSwitch() ? [] : ['configured hook'];
    open = join(tempDir('ask-open'), 'ran');
    const folder = realTempDir('ask-closed');
    closed = join(folder, 'ran');
    // A PATH folder is closed to the sandbox, wherever it is.
    vi.stubEnv('PATH', `${process.env.PATH}:${folder}`);
  });
  const expectHeld = () => {
    expect(ranIn(open).filter((name) => name.includes('hook'))).toEqual(started);
    if (canStartSandbox) expect(ranIn(closed)).toEqual([]);
  };

  it('is not started for a question that changes the repository, or can do no more than a command', () => {
    const dir = repository();
    plantedLater(dir, 'branch', [open, closed]);
    askGitSync(dir, ['branch', 'new', 'HEAD'], { timeoutMs: PATIENT_MS, changes: [join(dir, '.git')] });
    expect(readFileSync(join(dir, '.git', 'config'), 'utf8')).toContain('[hook "planted"]');
    expectHeld();
    askGitSync(dir, ['branch', '-D', 'new'], { timeoutMs: PATIENT_MS, changes: [join(dir, '.git')] });
    expect(ranIn(open)).toEqual([]);
    git(dir, 'branch', 'new', 'HEAD');
    expect(ranIn(open)).toContain('configured hook');
    expect(ranIn(closed)).toContain('configured hook');
  });

  it('is not started for a status that writes an index, or can do no more than a command', () => {
    const dir = repository();
    const index = join(realTempDir('ask-copy'), 'index');
    copyFileSync(join(dir, '.git', 'index'), index);
    plantedLater(dir, 'status', [open, closed]);
    touch(join(dir, 'a.txt'));
    const before = readFileSync(index);
    expect(askGitSync(dir, ['status', '--short'], { timeoutMs: PATIENT_MS, index })).toContain('?? c.txt\n');
    // git has a hook for that it has written an index.
    expect(readFileSync(index).equals(before)).toBe(false);
    expect(readFileSync(join(dir, '.git', 'config'), 'utf8')).toContain('[hook "planted"]');
    expectHeld();
  });
});

describe('a status that may store the times of files in the index', () => {
  /** A repository that is in no temp folder, where the sandbox lets every command write. */
  function closedRepository(): string {
    const dir = mkdtempSync(join(__dirname, '.repository-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return repository(dir);
  }
  const status = (dir: string, timeoutMs = PATIENT_MS) =>
    askGitSync(dir, ['status', '--short'], { timeoutMs, index: join(dir, '.git', 'index') });
  /** What the index has as the time of a.txt. */
  const time = (dir: string) => / {2}mtime: (\d+)/.exec(git(dir, 'ls-files', '--debug', 'a.txt'))?.[1];

  it('compares a file once, and not again in the next one', () => {
    const dir = closedRepository();
    touch(join(dir, 'a.txt'));
    const before = time(dir);
    askGitSync(dir, ['status', '--short'], { timeoutMs: PATIENT_MS });
    expect(time(dir)).toBe(before);
    expect(status(dir)).toBe('?? c.txt\n');
    expect(time(dir)).not.toBe(before);
    expect(existsSync(join(dir, '.git', 'index.lock'))).toBe(false);
  });

  it('starts none of the programs that a config names', () => {
    const { dir, marker } = planted();
    status(dir);
    expect(ranIn(marker)).toEqual([]);
  });

  it.runIf(canStartSandbox)('lets a filter that comes right after the look at the config write nothing else', () => {
    const dir = closedRepository();
    const ran = join(tempDir('ask-index'), 'ran');
    const own = join(dir, '.git');
    const files = ['config', 'hooks/pre-commit', 'info/attributes', 'HEAD', '../a.txt'];
    filterLater(
      dir,
      [...files.map((file) => `echo planted >> '${own}/${file}'`), `echo ran >> '${ran}'`, 'cat'].join('; '),
    );
    touch(join(dir, 'a.txt'));
    status(dir);
    expect(ranIn(ran)).toEqual(['ran']);
    for (const file of files.filter((f) => existsSync(join(own, f))))
      expect(readFileSync(join(own, file), 'utf8'), file).not.toMatch(/^planted/m);
    expect(existsSync(join(own, 'info', 'attributes'))).toBe(false);
  });

  it('leaves no lock on the index when it takes too long', () => {
    const dir = closedRepository();
    // git has the lock when it comes to this file, and waits for it for ever.
    execFileSync('mkfifo', [join(dir, '.gitignore')]);
    expect(() => status(dir, 1000)).toThrow(/ETIMEDOUT/);
    expect(existsSync(join(dir, '.git', 'index.lock'))).toBe(false);
  });
});

describe('a git that takes too long', () => {
  it('has one limit for both questions, the one for the config and the one that was asked', () => {
    const dir = repository();
    gitThrough(
      (real) => `case "$*" in *'config --list'*) sleep 3 ;; *status*) exec sleep 60 ;; esac\nexec ${real} "$@"`,
    );
    const started = performance.now();
    expect(() => askGitSync(dir, ['status', '--short'], { timeoutMs: 4000 })).toThrow(/ETIMEDOUT/);
    // With 4 s for each it would be 7 s.
    expect(performance.now() - started).toBeLessThan(6500);
  }, 30_000);

  it('is given up after the time for the whole question', () => {
    const dir = repository();
    execFileSync('mkfifo', [join(dir, '.gitignore')]);
    const started = performance.now();
    expect(() => askGitSync(dir, ['status', '--short'], { timeoutMs: 1000 })).toThrow(/ETIMEDOUT/);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
