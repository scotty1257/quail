import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, inject, it, vi } from 'vitest';
import type { TestProject } from 'vitest/node';
// @ts-expect-error: a plain .mjs script with no type declarations.
import { exitCodeOf, guardedFolders, guardProblem, guardProfile, testRun } from '../scripts/run-tests.mjs';
import {
  configDir,
  configPath,
  credentialsPath,
  dataDir,
  dbPath,
  epochPath,
  historyPath,
  profilesDir,
  stateDir,
} from '../src/paths';
import { sandboxProfile } from '../src/sandbox';
import setup, { ownTempFolder, withoutKeeperFiles } from './global-setup';
import { changedPaths, realQuailDirs, snapshotTrees } from './home-guard';

const inside = (p: string, root: string) => p === root || p.startsWith(root + sep);

afterEach(() => vi.unstubAllEnvs());

describe('test isolation', () => {
  it('gives every test file a temp HOME and temp quail directories', () => {
    expect(homedir().startsWith(tmpdir())).toBe(true);
    for (const p of [configDir(), dataDir(), configPath(), credentialsPath(), dbPath(), historyPath(), profilesDir()])
      expect(inside(p, homedir()), p).toBe(true);
    expect(inside(stateDir(), homedir())).toBe(true);
    // Read from the environment: a test that clears QUAIL_STATE_DIR falls back to this one.
    expect(inside(process.env.XDG_STATE_HOME ?? '', homedir())).toBe(true);
  });

  it("starts no real helper that reads the developer's calendar, messages or screen", () => {
    expect(inside(process.env.QUAIL_SENSE_HELPER ?? '', homedir())).toBe(true);
    expect(existsSync(process.env.QUAIL_SENSE_HELPER ?? '')).toBe(false);
  });

  it('drops the database paths a shell may export, so no test opens the real files', () => {
    expect(process.env.QUAIL_DB).toBeUndefined();
    expect(process.env.QUAIL_MONEY_DB).toBeUndefined();
  });

  it("never resolves a quail path into the developer's real folders", () => {
    const real = inject('realQuailDirs');
    expect(real.length).toBeGreaterThan(2); // the settings, the data and the state
    for (const p of [configDir(), dataDir(), dbPath(), credentialsPath(), stateDir()])
      for (const r of real) expect(inside(p, r), `${p} is inside ${r}`).toBe(false);
  });
});

/** Writes the file named last on the command line and prints `written`, or the code of the error. */
const WRITE = `try { require('node:fs').writeFileSync(process.argv.at(-1), 'x'); console.log('written'); }
catch (e) { console.log(e.code); }`;

/** What came of writing `path` from a program of its own, started by `command` (sandbox-exec) or right here. */
function writtenByChild(path: string, command: string[] = []): string {
  const [program, ...args] = [...command, process.execPath, '-e', WRITE, path];
  const { stdout, stderr } = spawnSync(program, args, { encoding: 'utf8' });
  return stdout.trim() || stderr;
}

/** What came of writing `path` in this process. */
function writtenHere(path: string): string {
  try {
    writeFileSync(path, 'x');
    return 'written';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code ?? String(e);
  }
}

describe.runIf(process.env.QUAIL_TESTS_GUARDED)('a test run that `npm test` started on a Mac', () => {
  /** A new file in each real folder, or the folder itself where there is none yet. */
  const marks = inject('realQuailDirs')
    .filter((folder) => existsSync(dirname(folder)))
    .map((folder) => (existsSync(folder) ? join(folder, `written-by-a-test-${randomUUID()}`) : folder));

  /** The marks that `write` could make, with what came of each. One that got through is taken away again. */
  const notRefused = (write: (path: string) => string) =>
    marks.flatMap((path) => {
      const result = write(path);
      if (result === 'written') rmSync(path, { force: true });
      return result === 'EPERM' ? [] : [`${path}: ${result}`];
    });

  it("can't write to a real quail folder", () => {
    expect(marks.length).toBeGreaterThan(0);
    expect(notRefused(writtenHere)).toEqual([]);
  });

  it("can't write to one through a program it starts either", () => {
    expect(notRefused(writtenByChild)).toEqual([]);
  });
});

describe('the sandbox `npm test` puts around the run', () => {
  it('covers the folders quail uses in this shell, whatever variable names them, and the usual ones', () => {
    const own = { QUAIL_CONFIG_DIR: '/own/config', QUAIL_DATA_DIR: '/own/data', QUAIL_STATE_DIR: '/own/state' };
    const xdg = { XDG_CONFIG_HOME: '/xdg/config', XDG_DATA_HOME: '/xdg/data', XDG_STATE_HOME: '/xdg/state' };
    const usualState = '/home/me/.local/state/quail';
    for (const [set, state] of [
      [{}, [usualState]],
      [xdg, [usualState, '/xdg/state/quail']],
      [{ ...xdg, ...own }, [usualState, '/own/state']],
    ] as const) {
      vi.stubEnv('HOME', '/home/me');
      for (const name of Object.keys({ ...own, ...xdg })) vi.stubEnv(name, (set as Record<string, string>)[name] ?? '');
      expect(guardedFolders().sort()).toEqual([...realQuailDirs(), ...state].sort());
      // The script can't load src/paths.ts, so it works the folder out by itself: the two have to agree.
      expect(guardedFolders()).toContain(stateDir());
    }
  });

  it('names Electron by its real path too, since node_modules can be a link in a worktree', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-guard-'));
    mkdirSync(join(dir, 'shared'));
    writeFileSync(join(dir, 'shared', 'Electron'), '');
    symlinkSync(join(dir, 'shared'), join(dir, 'node_modules'));
    const profile = guardProfile(['/a'], join(dir, 'node_modules', 'Electron'));
    expect(profile).toContain(`(literal "${join(dir, 'node_modules', 'Electron')}")`);
    expect(profile).toContain(`(literal "${join(dir, 'shared', 'Electron')}")`);
  });

  it('starts vitest in it and says so to the tests', () => {
    const run = testRun('/its/vitest', ['test/a.test.ts', '-t', 'one case'], '(version 1)', { PATH: '/bin' });
    expect([run.command, ...run.args.slice(0, 2)]).toEqual(['/usr/bin/sandbox-exec', '-p', '(version 1)']);
    expect(run.args.slice(2)).toEqual(['/its/vitest', 'run', 'test/a.test.ts', '-t', 'one case']);
    expect(run.env).toEqual({ PATH: '/bin', QUAIL_TESTS_GUARDED: '1' });
  });

  it('starts vitest alone where there can be none, and never says that there is one', () => {
    const run = testRun('/its/vitest', ['--reporter=dot'], undefined, { PATH: '/bin', QUAIL_TESTS_GUARDED: '1' });
    expect([run.command, ...run.args]).toEqual(['/its/vitest', 'run', '--reporter=dot']);
    expect(run.env).toEqual({ PATH: '/bin' });
  });

  it('is what `npm test` and the last step of `npm run check` use', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(scripts.test).toBe('node scripts/run-tests.mjs');
    expect(scripts.check.split(' && ').at(-1)).toBe('node scripts/run-tests.mjs');
  });

  // With other commands than vitest: a suite that starts itself, whatever its arguments, doesn't end.
  it('ends with the exit code of what it ran, so a run that fails still fails', async () => {
    const codeOf = (line: string) => exitCodeOf({ command: '/bin/sh', args: ['-c', line], env: process.env });
    expect(await codeOf('exit 0')).toBe(0);
    expect(await codeOf('exit 3')).toBe(3);
    expect(await codeOf('kill -KILL $$')).toBe(128 + 9);
    const problem = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await exitCodeOf({ command: '/no/such/program', args: [], env: process.env })).toBe(1);
    expect(problem.mock.calls.join()).toContain("The tests didn't start");
    problem.mockRestore();
  });

  it('stops what it ran when it is stopped itself', async () => {
    const runs = `const { exitCodeOf } = await import(${JSON.stringify(pathToFileURL(resolve('scripts/run-tests.mjs')))});
      const line = 'trap "exit 7" TERM; echo ready; n=0; while [ $((n=n+1)) -lt 100 ]; do sleep 0.05; done';
      process.exit(await exitCodeOf({ command: '/bin/sh', args: ['-c', line], env: process.env }));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', runs], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await once(child.stdout, 'data');
    child.kill('SIGTERM');
    expect(await once(child, 'exit')).toEqual([7, null]);
  });
});

describe('scripts/run-tests.mjs, started as a program', () => {
  const ELECTRON = 'electron/dist/Electron.app/Contents/MacOS/Electron';

  /** A program that prints its arguments and ends with 3. */
  function makeProgram(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '#!/bin/sh\necho "started with: $*"\nexit 3\n', { mode: 0o755 });
  }

  /**
   * A copy of the script in a worktree without node_modules, below a main checkout that has `installed` in its own.
   * Never the real script: that would start the suite this test is in.
   */
  function worktree(...installed: string[]) {
    const main = realpathSync(mkdtempSync(join(tmpdir(), 'quail-checkout-')));
    for (const path of installed) makeProgram(join(main, 'node_modules', path));
    const script = join(main, 'worktree', 'scripts', 'run-tests.mjs');
    mkdirSync(dirname(script), { recursive: true });
    copyFileSync('scripts/run-tests.mjs', script);
    return { main, script };
  }

  const started = (script: string) => spawnSync(process.execPath, [script, 'a.test.ts'], { encoding: 'utf8' });

  it('finds vitest in the node_modules of a folder above, as npm does, so a worktree needs none', () => {
    const { stdout, stderr, status } = started(worktree('.bin/vitest').script);
    expect(stdout, stderr).toContain('started with: run a.test.ts\n');
    expect(status).toBe(3);
  });

  it('lets out the Electron of a folder above too, which is the one the tests then start', async () => {
    const { main, script } = worktree(ELECTRON);
    const { guardProfile: profileThere } = await import(/* @vite-ignore */ pathToFileURL(script).href);
    expect(profileThere(['/a'])).toContain(`(literal "${join(main, 'node_modules', ELECTRON)}")`);
  });

  it('says what to do when vitest is nowhere, instead of leaving it to sandbox-exec', () => {
    const { stdout, stderr, status } = started(worktree().script);
    expect(stderr).toMatch(/^The tests didn't start: vitest isn't in node_modules\. Run npm ci in the main checkout\./);
    expect(stderr).toContain('ln -s <main checkout>/node_modules node_modules');
    expect([stdout, status]).toEqual(['', 1]);
  });

  it('starts them also through a link, or with its path in the wrong case, and never ends green without', () => {
    const { main, script } = worktree();
    makeProgram(join(main, 'worktree', 'node_modules', '.bin', 'vitest'));
    symlinkSync(script, join(main, 'tests.mjs'));
    const names = [join(main, 'tests.mjs'), join(main, 'Worktree', 'Scripts', 'run-tests.mjs')];
    for (const name of names.filter(existsSync)) // the second is there only where the disk ignores case, as a Mac's does
      expect(started(name), name).toMatchObject({ status: 3, stdout: expect.stringContaining('started with: run') });
  });
});

/** On Linux, or in a sandbox that lets no other one start (quail's own around a command). `npm test`'s own does. */
const noSandbox = !process.env.QUAIL_TESTS_GUARDED && guardProblem(guardProfile(guardedFolders()));

describe.skipIf(noSandbox)('that sandbox, tried on folders of its own', () => {
  const made = () => mkdtempSync(join(tmpdir(), 'quail-guard-'));
  const inGuard = (...folders: string[]) => ['/usr/bin/sandbox-exec', '-p', guardProfile(folders)];

  it('refuses a write to a folder it covers, and nothing beside it', () => {
    const dir = made();
    mkdirSync(join(dir, 'quail'));
    const guard = inGuard(join(dir, 'quail'));
    expect(writtenByChild(join(dir, 'quail', 'a'), guard)).toBe('EPERM');
    expect(writtenByChild(join(dir, 'quail-other'), guard)).toBe('written');
    expect(readdirSync(join(dir, 'quail'))).toEqual([]);
  });

  it('refuses to make a covered folder that is not there yet, also below a link', () => {
    const dir = made();
    mkdirSync(join(dir, 'dotfiles'));
    symlinkSync(join(dir, 'dotfiles'), join(dir, '.config'));
    const guard = inGuard(join(dir, 'quail'), join(dir, '.config', 'quail'));
    expect(writtenByChild(join(dir, 'quail'), guard)).toBe('EPERM');
    expect(writtenByChild(join(dir, 'dotfiles', 'quail'), guard)).toBe('EPERM');
  });

  it('refuses a covered folder that a variable names from the folder the run started in', () => {
    const dir = made();
    expect(writtenByChild(join(dir, 'a'), inGuard(relative(process.cwd(), dir)))).toBe('EPERM');
  });

  it('refuses a write by a program that the program in it starts', () => {
    const dir = made();
    const nested = `process.stdout.write(require('node:child_process').execFileSync(process.execPath, process.argv.slice(1)))`;
    const [program, ...args] = [...inGuard(dir), process.execPath, '-e', nested, '--', '-e', WRITE, join(dir, 'a')];
    expect(spawnSync(program, args, { encoding: 'utf8' }).stdout.trim()).toBe('EPERM');
  });

  it("lets out ps, top and quail's own sandbox, which macOS starts in no other", () => {
    const [program, ...guard] = inGuard(made());
    for (const command of [
      ['/bin/ps', '-p', '1'],
      ['/usr/bin/top', '-h'],
      ['/usr/bin/sandbox-exec', '-p', sandboxProfile(made()), '/usr/bin/true'],
    ])
      expect(spawnSync(program, [...guard, ...command]).status, command[0]).toBe(0);
  });
});

describe('a quail that a test starts as a program of its own', () => {
  // It gets an environment the test builds, so what test/setup.ts sets doesn't reach it. Without QUAIL_OLLAMA_BIN it
  // started a real `ollama serve` once the fake server had gone, and that kept running after the tests.
  it('is told where Ollama is not, wherever its environment names the fake server', () => {
    const files = readdirSync(import.meta.dirname).filter((f) => /\.tsx?$/.test(f));
    const names = files.filter((f) => /\bOLLAMA_HOST: /.test(readFileSync(join(import.meta.dirname, f), 'utf8')));
    expect(names.length).toBeGreaterThan(0);
    const without = names.filter(
      (f) => !/\bQUAIL_OLLAMA_BIN: /.test(readFileSync(join(import.meta.dirname, f), 'utf8')),
    );
    expect(without).toEqual([]);
  });
});

describe("the run's temp folder", () => {
  it('is its own, so that a run leaves nothing in the shared one', () => {
    expect(basename(tmpdir())).toMatch(/^quail-run-/);
  });

  it('is in /tmp, also when TMPDIR names the temp folder a Mac gives each user, or one that is gone', () => {
    for (const TMPDIR of [undefined, '/var/folders/ab/cd/T/', '/tmp/quail-no-such-folder', process.cwd()]) {
      const env: NodeJS.ProcessEnv = { TMPDIR };
      const remove = ownTempFolder(env);
      expect(dirname(env.TMPDIR ?? ''), `${TMPDIR}`).toBe(realpathSync('/tmp'));
      remove();
      expect(env.TMPDIR).toBe(TMPDIR);
    }
  });

  it('is in the folder TMPDIR names when that is in /tmp', () => {
    const mine = mkdtempSync('/tmp/quail-own-');
    const env: NodeJS.ProcessEnv = { TMPDIR: mine };
    const remove = ownTempFolder(env);
    expect(dirname(env.TMPDIR ?? '')).toBe(realpathSync(mine));
    remove();
    rmSync(mine, { recursive: true, force: true });
  });

  it('goes with everything in it, and the environment is as it was', () => {
    const env: NodeJS.ProcessEnv = { TMPDIR: '/before' };
    const remove = ownTempFolder(env);
    const own = env.TMPDIR ?? '';
    writeFileSync(join(own, 'left.txt'), 'x');
    remove();
    expect(existsSync(own)).toBe(false);
    expect(env.TMPDIR).toBe('/before');
  });
});

describe('home guard', () => {
  it('reports created, modified and removed paths, and nothing for an untouched tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'quail-guard-'));
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'keep.txt'), 'a');
    writeFileSync(join(root, 'edit.txt'), 'a');
    writeFileSync(join(root, 'gone.txt'), 'a');
    const before = snapshotTrees([root, join(root, 'missing')]);
    expect(changedPaths(before, snapshotTrees([root, join(root, 'missing')]))).toEqual([]);

    writeFileSync(join(root, 'edit.txt'), 'ab');
    utimesSync(join(root, 'edit.txt'), new Date(0), new Date(1000));
    rmSync(join(root, 'gone.txt'));
    writeFileSync(join(root, 'sub', 'new.txt'), 'x');
    mkdirSync(join(root, 'missing'));
    const changes = changedPaths(before, snapshotTrees([root, join(root, 'missing')]));
    expect(changes).toContain(`modified ${join(root, 'edit.txt')}`);
    expect(changes).toContain(`removed  ${join(root, 'gone.txt')}`);
    expect(changes).toContain(`created  ${join(root, 'sub', 'new.txt')}`);
    expect(changes).toContain(`created  ${join(root, 'missing')}`);
    expect(changes.some((c) => c.includes('keep.txt'))).toBe(false);
  });

  /** Made-up quail folders, and the changes between two looks at them as global-setup.ts compares them. */
  function lookedAt() {
    const root = mkdtempSync(join(tmpdir(), 'quail-guard-'));
    const [config, data] = [join(root, 'config'), join(root, 'data')];
    const state = join(data, 'run', 'state'); // where QUAIL_STATE_DIR may put it
    for (const folder of [config, state, join(data, 'cache')]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(data, 'quail.db'), 'a');
    const look = () => withoutKeeperFiles(snapshotTrees([config, data]), [config, data], [state]);
    const before = look();
    return { config, data, state, changes: () => changedPaths(before, look()) };
  }

  it('leaves out what a quail that is open writes by itself: its database, its lock and the file beside the settings', () => {
    const { config, data, state, changes } = lookedAt();
    writeFileSync(join(data, 'quail.db'), 'ab');
    writeFileSync(join(data, 'quail.db-wal'), 'x');
    writeFileSync(join(state, 'keeper-0a1b2c3d.lock'), '');
    const epoch = join(config, basename(epochPath()));
    writeFileSync(`${epoch}.new`, '{}');
    renameSync(`${epoch}.new`, epoch);
    // A folder's own time changes with what is made in it.
    for (const folder of [config, data, dirname(state), state]) utimesSync(folder, new Date(0), new Date(1000));
    expect(changes()).toEqual([]);
  });

  it('still reports anything else in the same folders, and files of those names further down', () => {
    const { config, data, changes } = lookedAt();
    const left = [
      join(config, 'assistant.json'),
      join(config, 'config.toml'),
      join(data, 'cache', 'quail.db'),
      join(data, 'history.jsonl'),
      join(data, 'old-quail.db'),
    ];
    for (const path of left) writeFileSync(path, 'x');
    expect(changes()).toEqual(
      expect.arrayContaining([...left.map((path) => `created  ${path}`), `modified ${join(data, 'cache')}`]),
    );
    expect(changes()).toHaveLength(left.length + 1);
  });

  it('fails the run for such a change, but not one in the sandbox, where only a quail that is open can make it', () => {
    const project = { provide: () => {} } as unknown as TestProject;
    mkdirSync(configDir(), { recursive: true });
    mkdirSync(dataDir(), { recursive: true });
    vi.stubEnv('QUAIL_TESTS_GUARDED', '');
    const endOfRun = setup(project);
    writeFileSync(dbPath(), 'x');
    writeFileSync(configPath(), 'x');
    expect(endOfRun).toThrow(`(1 change):\n  created  ${configPath()}\n`);

    vi.stubEnv('QUAIL_TESTS_GUARDED', '1');
    const endOfGuardedRun = setup(project);
    writeFileSync(configPath(), 'xy');
    expect(endOfGuardedRun).not.toThrow();
  });

  it('still reports that a whole folder went away', () => {
    const { config, changes } = lookedAt();
    rmSync(config, { recursive: true });
    expect(changes()).toEqual([`removed  ${config}`]);
  });
});
