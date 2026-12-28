import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Checkpoint, Checkpoints } from '../src/git/checkpoints';
import { checkpointsDir, ownPrivatePaths } from '../src/paths';
import { canSandbox, sandboxBlocksWrite, spawnSandboxed } from '../src/sandbox';
import { sweepCheckpoints } from '../src/telemetry/housekeeping';
import { classifyCommand } from '../src/tools/classify';
import { writeAskReason } from '../src/tools/fs';
import { gitThrough, realTempDir, tempDir } from './helpers';
import { git, plantScript, ranIn, repository, stubGitConfig, touch, WAYS } from './planted-git';

/*
 * The checkpoint store has the project as its work tree, and git asks a repository that is nested in it for its changes
 * by a `git status` there. A command in the sandbox can make such a repository, with a config that names programs.
 * Nothing that quail does with checkpoints may start one, nor one that the project's own config names.
 */

// Some hundred git commands in a test, on a Mac that may be busy.
vi.setConfig({ testTimeout: 180_000 });

beforeEach(() => void stubGitConfig());
afterEach(() => vi.unstubAllEnvs());

const plant = (gitDir: string, marker: string) =>
  execFileSync('/bin/sh', ['-c', plantScript(gitDir, [marker])], { stdio: ['ignore', 'pipe', 'pipe'] });

const newMarker = () => join(tempDir('planted-marker'), 'ran');

const storeOf = (cps: Checkpoints) => (cps as unknown as { gitDir: string }).gitDir;

/** The mode of a path in a checkpoint: 160000 for a repository, which is held by its commit. */
const modeOf = async (cps: Checkpoints, cp: Checkpoint, path: string) =>
  git(storeOf(cps), 'ls-tree', '--format=%(objectmode)', cp.sha, '--', path).trim();

/** One tool call of quail's, which stages the work tree before and after it. */
async function toolCall(cps: Checkpoints, run: () => void) {
  const before = await cps.beginTool();
  expect(before).toBeDefined();
  run();
  await cps.endTool(before);
}

/** Has git look into these repositories again: a file in each may have changed, by its time. */
const stir = (repos: string[]) => {
  for (const repo of repos) touch(join(repo, 'a.txt'));
};

/** A repository in the project whose config names programs; the folders to stir, the first to ask by hand. */
type Nest = (cwd: string, marker: string) => string[];

const NESTS: [name: string, nest: Nest][] = [
  ...WAYS.map(([name, plantIt]): [string, Nest] => [
    `a nested repository, by ${name}`,
    (cwd, marker) => {
      mkdirSync(join(cwd, 'app'));
      const app = repository(join(cwd, 'app'));
      plantIt(app, marker);
      return [app];
    },
  ]),
  [
    'a repository nested in a nested one',
    (cwd, marker) => {
      mkdirSync(join(cwd, 'app', 'inner'), { recursive: true });
      const inner = repository(join(cwd, 'app', 'inner'));
      const app = repository(join(cwd, 'app'));
      plant(join(inner, '.git'), marker);
      return [app, inner];
    },
  ],
  [
    'a submodule that .gitmodules has git look into, and the project itself',
    (cwd, marker) => {
      git(cwd, 'init', '-q');
      git(cwd, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', repository(), 'app');
      git(cwd, 'config', '-f', '.gitmodules', 'submodule.app.ignore', 'none');
      git(cwd, 'add', '.gitmodules');
      git(cwd, 'commit', '-q', '-m', 'app');
      plant(join(cwd, '.git', 'modules', 'app'), marker);
      plant(join(cwd, '.git'), marker);
      return [join(cwd, 'app')];
    },
  ],
];

interface World {
  cwd: string;
  cps: Checkpoints;
  cp?: Checkpoint;
  mark?: Awaited<ReturnType<Checkpoints['beginTool']>>;
}

const put = ({ cwd }: World, path: string, text: string) => writeFileSync(join(cwd, path), text);

/**
 * A use of each public member, in an order that a session has them. One that is added to the class is missed here by
 * tsc.
 */
const STEPS: { [K in keyof Checkpoints]: (w: World) => unknown } = {
  eligible: ({ cps }) => expect(cps.eligible).toBe(true),
  offReason: ({ cps }) => expect(cps.offReason).toBeUndefined(),
  snapshot: async (w) => {
    w.cp = await w.cps.snapshot('turn', 0);
    expect(w.cp).toBeDefined();
  },
  takeWarning: ({ cps }) => expect(cps.takeWarning()).toContain("Checkpoints don't cover app/"),
  adoptIgnored: async ({ cwd, cps }) => {
    for (const path of ['notes.local', 'dist/out.js']) await cps.adoptIgnored(join(cwd, path));
  },
  beginTool: async (w) => {
    w.mark = await w.cps.beginTool();
    expect(w.mark).toBeDefined();
  },
  noteWritten: async (w) => {
    put(w, 'top.txt', 'quail wrote this\n');
    put(w, 'notes.local', 'and this\n');
    put(w, 'app/b.txt', `and this at ${performance.now()}\n`);
    await w.cps.noteWritten(join(w.cwd, 'notes.local'));
  },
  endTool: ({ cps, mark }) => cps.endTool(mark),
  canRestore: ({ cwd, cps }) => {
    expect(cps.canRestore([join(cwd, 'other.txt')])).toBe(true);
    expect(cps.canRestore([join(cwd, 'dist')])).toBe(true);
    expect(cps.canRestore([join(cwd, 'app')])).toBe(false);
  },
  settle: ({ cps }) => cps.settle(),
  settlePath: ({ cwd, cps }) => cps.settlePath(join(cwd, 'top.txt')),
  noteExport: (w) => {
    put(w, 'export.md', 'exported\n');
    w.cps.noteExport(join(w.cwd, 'export.md'));
  },
  changedSince: async ({ cps, cp }) => expect(await cps.changedSince(cp!)).toContain('M\ttop.txt'),
  diffSince: async ({ cps, cp }) => expect(await cps.diffSince(cp!)).toContain('+quail wrote this'),
  saved: ({ cps, cp }) => expect(cps.saved).toContain(cp),
  list: ({ cps, cp }) => expect(cps.list).toContain(cp),
  startConversation: ({ cps }) => cps.startConversation(),
  resume: async (w) => {
    const saved = [w.cp!];
    w.cps = new Checkpoints(w.cwd);
    await w.cps.resume(saved);
    [w.cp] = w.cps.list;
    expect(w.cp).toBeDefined();
  },
  idle: ({ cps }) => cps.idle(),
  planRestore: async ({ cps, cp }) => {
    const { changed, untouched } = await cps.planRestore(cp!);
    expect(changed).toContain('M\ttop.txt');
    expect(untouched.nested).toContain('app');
  },
  conflicts: async ({ cps, cp }) => expect(await cps.conflicts(cp!, ['top.txt'])).toHaveLength(1),
  restore: async ({ cps, cp }) => {
    const { changed, untouched } = await cps.restore(cp!);
    expect(changed).toContain('M\ttop.txt');
    expect(untouched.nested).toContain('app');
  },
};

/** A project with a file git can't read, build output, and the repository `old`, which stops being one in the end. */
function project(): string {
  const cwd = realTempDir('planted-checkpoints');
  for (const folder of ['dist', 'old']) mkdirSync(join(cwd, folder));
  for (const file of ['top.txt', 'other.txt', 'notes.local', 'locked.txt', 'dist/out.js'])
    writeFileSync(join(cwd, file), 'as it was\n');
  writeFileSync(join(cwd, '.gitignore'), '*.local\ndist/\n');
  repository(join(cwd, 'old'));
  chmodSync(join(cwd, 'locked.txt'), 0o000);
  return cwd;
}

describe.each(NESTS)('checkpoints of a project with %s', (_, nest) => {
  it('start none of the programs it names', async () => {
    const cwd = project();
    const marker = newMarker();
    const repos = nest(cwd, marker);
    const w: World = { cwd, cps: new Checkpoints(cwd) };
    const ran: Record<string, string[]> = {};
    for (const turn of ['first', 'second']) {
      for (const [name, step] of Object.entries(STEPS)) {
        stir(repos);
        await step(w);
        const programs = ranIn(marker);
        if (programs.length) ran[`${name} in the ${turn} turn`] = programs;
      }
      rmSync(join(cwd, 'old', '.git'), { recursive: true, force: true });
    }
    expect(ran).toEqual({});
    // Else the test would show nothing.
    stir(repos);
    git(repos[0]!, 'status');
    expect(ranIn(marker)).toEqual(expect.arrayContaining(['clean', 'fsmonitor', 'hook post-index-change']));
  });
});

describe('a nested repository that names programs', () => {
  /** A project with a checkpoint; `makeApp` puts a repository in it. */
  async function started() {
    const cwd = realTempDir('planted-later');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    const cps = new Checkpoints(cwd);
    const marker = newMarker();
    const makeApp = () => {
      mkdirSync(join(cwd, 'app'));
      const app = repository(join(cwd, 'app'));
      plant(join(app, '.git'), marker);
      return app;
    };
    return { cwd, cps, marker, makeApp };
  }

  it('gets none started when a tool call makes it', async () => {
    const { cwd, cps, marker, makeApp } = await started();
    const first = (await cps.snapshot('turn', 0))!;
    const making = await cps.beginTool();
    const app = makeApp();
    ranIn(marker);
    await cps.endTool(making);
    for (const text of ['two\n', 'three\n']) {
      stir([app]);
      const mark = await cps.beginTool();
      writeFileSync(join(cwd, 'top.txt'), text);
      stir([app]);
      await cps.endTool(mark);
    }
    stir([app]);
    await cps.settle();
    expect(await cps.changedSince(first)).toEqual(['A\tapp', 'M\ttop.txt']);
    stir([app]);
    expect(await cps.restore(first)).toMatchObject({ changed: ['M\ttop.txt'], untouched: { nested: ['app'] } });
    expect(ranIn(marker)).toEqual([]);
  });

  // A command that runs in the background can put it there after quail looked, and take it away again.
  it('gets none started when it is there only while git runs', async () => {
    const { cwd, cps, marker, makeApp } = await started();
    const own = join(makeApp(), '.git');
    renameSync(own, `${own}-away`);
    gitThrough((real) => `mv '${own}-away' '${own}'\n${real} "$@"\ncode=$?\nmv '${own}' '${own}-away'\nexit $code`);
    ranIn(marker);
    for (const text of ['two\n', 'three\n']) {
      stir([join(cwd, 'app')]);
      const cp = await cps.snapshot('turn', 0);
      const mark = await cps.beginTool();
      writeFileSync(join(cwd, 'top.txt'), text);
      await cps.endTool(mark);
      await cps.settle();
      await cps.restore(cp!);
    }
    expect(ranIn(marker)).toEqual([]);
  });

  it('is held by its commit as ever, also when its config stops git', async () => {
    const { cwd, cps, makeApp } = await started();
    const app = makeApp();
    const first = (await cps.snapshot('turn', 0))!;
    writeFileSync(join(app, 'b.txt'), 'changed\n');
    expect(await cps.changedSince(first)).toEqual([]);
    git(app, 'commit', '-q', '-a', '-m', 'second');
    expect(await cps.changedSince(first)).toEqual(['M\tapp']);
    expect(await cps.diffSince(first)).toContain(`+Subproject commit ${git(app, 'rev-parse', 'HEAD')}`);
    // `git status` in it fails now, which failed the snapshots of the whole project.
    appendFileSync(join(app, '.git', 'config'), '[status]\n\tshowUntrackedFiles = nonsense\n');
    writeFileSync(join(cwd, 'top.txt'), 'two\n');
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    expect((await cps.planRestore(first)).changed).toEqual(['M\ttop.txt']);
  });
});

describe('a nested repository that a rewind leaves alone', () => {
  /** What a rewind says it left alone, in a project where `make` made the repository `app`, all committed. */
  async function leftAlone(make: (app: string) => void): Promise<string[]> {
    const cwd = realTempDir('planted-named');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    mkdirSync(join(cwd, 'app'));
    const app = repository(join(cwd, 'app'));
    git(app, 'add', '.');
    git(app, 'commit', '-q', '-m', 'second');
    make(app);
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    return (await cps.planRestore(cp)).untouched.nested;
  }

  /** Gives a repository the submodule `lib`, as `git clone` leaves it or checked out. */
  const withSubmodule = (app: string, isCheckedOut: boolean) => {
    git(app, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', repository(), 'lib');
    git(app, 'commit', '-q', '-m', 'lib');
    if (!isCheckedOut) git(app, 'submodule', '--quiet', 'deinit', '-f', 'lib');
  };

  it('is named when it has changes, and not when it has none', async () => {
    expect(await leftAlone(() => {})).toEqual([]);
    expect(await leftAlone((app) => writeFileSync(join(app, 'a.txt'), 'changed\n'))).toEqual(['app']);
    // As the owner may have it for the command line.
    git(tempDir('planted-global'), 'config', '--global', 'status.showUntrackedFiles', 'no');
    expect(await leftAlone((app) => writeFileSync(join(app, 'new.txt'), 'new\n'))).toEqual(['app']);
  });

  it('is named when it has a submodule, which nobody asks, but not for the empty folder of one', async () => {
    expect(await leftAlone((app) => withSubmodule(app, true))).toEqual(['app']);
    expect(await leftAlone((app) => withSubmodule(app, false))).toEqual([]);
  });

  it('is named when quail could not switch its filters off', async () => {
    const plantUnreadable = (app: string) =>
      appendFileSync(join(app, '.git', 'config'), '[filter "\xff"]\n\tclean = cat\n', 'latin1');
    expect(await leftAlone(plantUnreadable)).toEqual(['app']);
  });
});

describe('a nested repository that stops being one', () => {
  /** A project with a checkpoint that holds the repository `app` by its commit, and what `gone` does to it after that. */
  async function broken(gone: (app: string) => void) {
    const cwd = realTempDir('planted-broken');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    mkdirSync(join(cwd, 'app'));
    const app = repository(join(cwd, 'app'));
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('turn', 0)).toBeDefined();
    gone(app);
    return { cwd, app, cps };
  }

  it.each<[string, (app: string) => void]>([
    ['its HEAD is gone', (app) => rmSync(join(app, '.git', 'HEAD'))],
    ['its .git leads nowhere', (app) => leadTo(app, 'gitdir: /nowhere/repository\n')],
    ['its .git is no file of git', (app) => leadTo(app, 'nonsense\n')],
  ])('is held by its files when %s, and the project goes on', async (_, gone) => {
    const { cwd, app, cps } = await broken(gone);
    const cp = await cps.snapshot('turn', 1);
    expect(cp).toBeDefined();
    writeFileSync(join(cwd, 'top.txt'), 'two\n');
    writeFileSync(join(app, 'a.txt'), 'changed\n');
    expect(await cps.changedSince(cp!)).toEqual(['M\tapp/a.txt', 'M\ttop.txt']);
    await cps.restore(cp!);
    expect(readFileSync(join(app, 'a.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(cwd, 'top.txt'), 'utf8')).toBe('one\n');
  });

  const leadTo = (app: string, words: string) => {
    rmSync(join(app, '.git'), { recursive: true });
    writeFileSync(join(app, '.git'), words);
  };

  // git says only `error:` of this one, and exits as when it dies.
  it('goes on with the project when a folder above it is a link now', async () => {
    const cwd = realTempDir('planted-led');
    mkdirSync(join(cwd, 'deep', 'app'), { recursive: true });
    writeFileSync(join(cwd, 'deep', 'other.txt'), 'one\n');
    repository(join(cwd, 'deep', 'app'));
    const cps = new Checkpoints(cwd);
    const first = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => {
      renameSync(join(cwd, 'deep'), join(cwd, 'far'));
      symlinkSync('far', join(cwd, 'deep'));
    });
    await toolCall(cps, () => writeFileSync(join(cwd, 'top.txt'), 'by quail\n'));
    await cps.settle();
    expect((await cps.planRestore(first)).conflicts).toEqual([]);
    const cp = await cps.snapshot('turn', 1);
    expect(cp).toBeDefined();
    const held = git(cwd, `--git-dir=${storeOf(cps)}`, 'ls-tree', '-r', '--format=%(objectmode) %(path)', cp!.sha);
    expect(held.trim().split('\n')).toEqual([
      '120000 deep',
      '160000 far/app',
      '100644 far/other.txt',
      '100644 top.txt',
    ]);
  });

  it("does not have the rest of the turn taken for the owner's when it breaks between two tool calls", async () => {
    const { cwd, app, cps } = await broken(() => {});
    const [first] = cps.list;
    await toolCall(cps, () => writeFileSync(join(cwd, 'one.txt'), 'by quail\n'));
    rmSync(join(app, '.git', 'HEAD'));
    await toolCall(cps, () => writeFileSync(join(cwd, 'two.txt'), 'by quail\n'));
    await toolCall(cps, () => writeFileSync(join(cwd, 'three.txt'), 'by quail\n'));
    await cps.settle();
    const { changed, conflicts, untouched } = await cps.planRestore(first!);
    expect(changed).toEqual(['A\tone.txt', 'A\tthree.txt', 'A\ttwo.txt']);
    expect(conflicts).toEqual([]);
    expect(untouched.former).toEqual(['app']);
  });

  it('is a repository for the checkpoints again once it is repaired, also after a checkpoint that held its files', async () => {
    const { cwd, app, cps } = await broken((app) => renameSync(join(app, '.git', 'HEAD'), join(app, '.git', 'away')));
    const between = (await cps.snapshot('turn', 1))!;
    expect(await modeOf(cps, between, 'app/a.txt')).toBe('100644');
    renameSync(join(app, '.git', 'away'), join(app, '.git', 'HEAD'));
    writeFileSync(join(app, 'a.txt'), 'committed since\n');
    writeFileSync(join(app, 'new.txt'), 'new\n');
    git(app, 'add', '.');
    git(app, 'commit', '-q', '-m', 'since');
    cps.takeWarning();
    // Before there is a checkpoint that has it as a repository, too.
    const { changed, untouched } = await cps.planRestore(between);
    expect({ changed, nested: untouched.nested }).toEqual({ changed: [], nested: ['app'] });
    const after = (await cps.snapshot('turn', 2))!;
    expect(await modeOf(cps, after, 'app')).toBe('160000');
    await cps.restore(after);
    await cps.restore(between);
    expect(readFileSync(join(app, 'a.txt'), 'utf8')).toBe('committed since\n');
    expect(git(app, 'status', '--short')).toBe('');
    expect(cwd).toBeDefined();
  });

  it('is a repository still when it was broken for one tool call only', async () => {
    const { app, cps } = await broken(() => {});
    await toolCall(cps, () => renameSync(join(app, '.git', 'HEAD'), join(app, '.git', 'away')));
    await toolCall(cps, () => renameSync(join(app, '.git', 'away'), join(app, '.git', 'HEAD')));
    await cps.settle();
    expect(await modeOf(cps, (await cps.snapshot('turn', 1))!, 'app')).toBe('160000');
  });

  // Its entry is out of the index then: a checkpoint without the files would have a rewind delete them.
  it('fails the snapshot when its files could not be taken in', async () => {
    const { cwd, cps } = await broken((app) => rmSync(join(app, '.git'), { recursive: true }));
    const failing = join(tempDir('planted-failing'), 'now');
    // The add that comes right after the entry is taken out.
    gitThrough(
      (real) =>
        `case " $* " in *' --force-remove '*) ${real} "$@"; code=$?; : > '${failing}'; exit $code ;; esac\n` +
        `[ -e '${failing}' ] && case " $* " in *' add '*) rm '${failing}'; echo 'fatal: no space left' >&2; exit 128 ;; esac\n` +
        `exec ${real} "$@"`,
    );
    expect(await cps.snapshot('turn', 1)).toBeUndefined();
    expect(existsSync(failing)).toBe(false);
    const next = (await cps.snapshot('turn', 2))!;
    expect(git(cwd, `--git-dir=${storeOf(cps)}`, 'ls-tree', '-r', '--name-only', next.sha)).toContain('app/a.txt');
  });

  it('is not judged by a repository around the project', async () => {
    const around = repository();
    const cwd = join(around, 'project');
    mkdirSync(join(cwd, 'app'), { recursive: true });
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    const app = repository(join(cwd, 'app'));
    git(app, 'add', '.');
    git(app, 'commit', '-q', '-m', 'second');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    expect((await cps.planRestore(cp)).untouched.nested).toEqual([]);
    // It breaks right before git is asked. git would look further up for one then, and find no changes there.
    appendFileSync(join(around, '.git', 'info', 'exclude'), '*\n');
    gitThrough((real) => `case " $* " in *' config --list '*) rm -f '${app}/.git/HEAD' ;; esac\nexec ${real} "$@"`);
    expect((await cps.planRestore(cp)).untouched.nested).toEqual(['app']);
  });
});

describe("the owner's files in a repository that a tool call breaks", () => {
  /** A project whose second checkpoint has the repository lib and its linked worktree lib-next, with a new draft. */
  async function withWorktree() {
    const cwd = realTempDir('planted-owners');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    const cps = new Checkpoints(cwd);
    const first = (await cps.snapshot('turn', 0))!;
    await cps.settle();
    mkdirSync(join(cwd, 'lib'));
    const lib = repository(join(cwd, 'lib'));
    git(lib, 'worktree', 'add', '-q', join(cwd, 'lib-next'));
    const draft = join(cwd, 'lib-next', 'draft.md');
    writeFileSync(draft, 'the only copy\n');
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    return { cwd, cps, first, draft };
  }

  it.each<[string, (cwd: string) => void]>([
    ['the folder that a linked worktree leads to is renamed', (cwd) => renameSync(join(cwd, 'lib'), join(cwd, 'core'))],
    ['its HEAD goes', (cwd) => rmSync(join(cwd, 'lib', '.git', 'worktrees', 'lib-next', 'HEAD'))],
    ['its .git goes', (cwd) => rmSync(join(cwd, 'lib-next', '.git'))],
  ])('are not deleted unasked by a rewind when %s', async (_, breakIt) => {
    const { cwd, cps, first, draft } = await withWorktree();
    await toolCall(cps, () => breakIt(cwd));
    await cps.settle();
    const { conflicts } = await cps.planRestore(first);
    expect(conflicts).toContain('lib-next/draft.md');
    await cps.restore(first, { keep: conflicts });
    expect(readFileSync(draft, 'utf8')).toBe('the only copy\n');
  });

  // Without a repository: a path that goes and is a folder then, in one call.
  it('are not deleted unasked when a call puts their folder in the place of its own file', async () => {
    const cwd = realTempDir('planted-place');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    const cps = new Checkpoints(cwd);
    const first = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => writeFileSync(join(cwd, 'notes'), 'by quail\n'));
    mkdirSync(join(cwd, 'mine'));
    writeFileSync(join(cwd, 'mine', 'draft.md'), 'the only copy\n');
    await toolCall(cps, () => {
      rmSync(join(cwd, 'notes'));
      renameSync(join(cwd, 'mine'), join(cwd, 'notes'));
    });
    await cps.settle();
    expect(await cps.planRestore(first)).toMatchObject({
      changed: ['A\tnotes/draft.md'],
      conflicts: ['notes/draft.md'],
    });
  });
});

describe('a repository without a commit that stands where a checkpoint has files', () => {
  it("has the owner's files in it asked about, as no checkpoint has them", async () => {
    const cwd = realTempDir('planted-unborn');
    mkdirSync(join(cwd, 'd'));
    writeFileSync(join(cwd, 'd', 'a.txt'), 'old words\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    const remake = () => {
      rmSync(join(cwd, 'd'), { recursive: true });
      mkdirSync(join(cwd, 'd'));
      git(join(cwd, 'd'), 'init', '-q');
    };
    await toolCall(cps, remake);
    await cps.settle();
    writeFileSync(join(cwd, 'd', 'a.txt'), 'new words\n');
    const { conflicts } = await cps.planRestore(cp);
    expect(conflicts).toEqual(['d/a.txt']);
    await cps.restore(cp, { keep: conflicts });
    expect(readFileSync(join(cwd, 'd', 'a.txt'), 'utf8')).toBe('new words\n');
    await cps.restore(cp);
    expect(readFileSync(join(cwd, 'd', 'a.txt'), 'utf8')).toBe('old words\n');
  });

  it('has a file asked about that quail did not write, and not one that it did', async () => {
    const cwd = realTempDir('planted-unborn-own');
    mkdirSync(join(cwd, 'd'));
    writeFileSync(join(cwd, 'd', 'a.txt'), 'old words\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => {
      rmSync(join(cwd, 'd'), { recursive: true });
      mkdirSync(join(cwd, 'd'));
      git(join(cwd, 'd'), 'init', '-q');
      writeFileSync(join(cwd, 'd', 'a.txt'), 'by quail\n');
    });
    await cps.settle();
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
  });
});

describe('build output that auto mode may delete', () => {
  it('is known as such where there is no repository, in any language', async () => {
    const cwd = realTempDir('planted-language');
    mkdirSync(join(cwd, 'dist'));
    writeFileSync(join(cwd, 'dist', 'out.js'), 'x\n');
    vi.stubEnv('LC_ALL', undefined);
    vi.stubEnv('LANGUAGE', undefined);
    vi.stubEnv('LANG', 'de_DE.UTF-8');
    expect(new Checkpoints(cwd).canRestore([join(cwd, 'dist')])).toBe(true);
  });
});

describe('the store of checkpoints', () => {
  it('asks git nothing without the stand-in for the git that git starts', async () => {
    const cwd = realTempDir('planted-store');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('turn', 0);
    expect(cps.canRestore([join(cwd, 'top.txt')])).toBe(true);
    chmodSync(join(storeOf(cps), 'stand-in', 'git'), 0o600);
    expect(cps.canRestore([join(cwd, 'top.txt')])).toBe(false);
    expect(await cps.beginTool()).toBeUndefined();
    await cps.settle();
    expect(await cps.snapshot('turn', 1)).toBeUndefined();
    // The next session has one again.
    expect(await new Checkpoints(cwd).snapshot('turn', 2)).toBeDefined();
  });

  // A quail that a git hook started has these: the hook's git works on the owner's own index and objects.
  it('is where a checkpoint goes, and not the index or the objects that the environment names', async () => {
    const cwd = repository();
    const own = join(cwd, '.git');
    const objects = tempDir('planted-objects');
    const index = readFileSync(join(own, 'index'));
    vi.stubEnv('GIT_INDEX_FILE', join(own, 'index'));
    vi.stubEnv('GIT_OBJECT_DIRECTORY', objects);
    vi.stubEnv('GIT_DIR', own);
    vi.stubEnv('GIT_WORK_TREE', cwd);
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    writeFileSync(join(cwd, 'a.txt'), 'two\n');
    expect(await cps.changedSince(cp)).toEqual(['M\ta.txt']);
    await cps.restore(cp);
    expect(await sweepCheckpoints(checkpointsDir(), 30)).toMatchObject({ removed: 0 });
    expect(readFileSync(join(own, 'index')).equals(index)).toBe(true);
    expect(readdirSync(objects)).toEqual([]);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one\n');
  });

  it('is not made where git could not find the stand-in', async () => {
    vi.stubEnv('QUAIL_DATA_DIR', join(realTempDir('planted-colon'), 'a:b'));
    const cwd = realTempDir('planted-project');
    const marker = newMarker();
    mkdirSync(join(cwd, 'app'));
    const app = repository(join(cwd, 'app'));
    plant(join(app, '.git'), marker);
    const cps = new Checkpoints(cwd);
    stir([app]);
    expect(await cps.snapshot('turn', 0)).toBeUndefined();
    expect(cps.takeWarning()).toContain('as there is a “:” in the path');
    expect(ranIn(marker)).toEqual([]);
  });

  it.each([
    ['in the project', () => '.githooks', (cwd: string) => join(cwd, '.githooks')],
    ['in a folder of the owner', (hooks: string) => hooks, (_: string, hooks: string) => hooks],
  ])('has no hook started that the config of the owner names, with the hooks %s', async (_, setting, place) => {
    const cwd = project();
    const marker = newMarker();
    const own = realTempDir('planted-hooks');
    const hooks = place(cwd, own);
    mkdirSync(hooks, { recursive: true });
    for (const event of ['reference-transaction', 'post-index-change', 'post-checkout']) {
      writeFileSync(join(hooks, event), `#!/bin/sh\necho ${event} >> '${marker}'\n`);
      chmodSync(join(hooks, event), 0o755);
    }
    git(cwd, 'config', '--global', 'core.hooksPath', setting(own));
    mkdirSync(join(cwd, 'many'));
    for (let i = 0; i < 2001; i++) writeFileSync(join(cwd, 'many', `${i}`), `${i}`);
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => writeFileSync(join(cwd, 'top.txt'), 'by quail\n'));
    await cps.settle();
    await cps.restore(cp);
    expect(await sweepCheckpoints(checkpointsDir(), 30)).toMatchObject({ packed: 1 });
    expect(ranIn(marker)).toEqual([]);
    // Else the test would show nothing.
    git(cwd, 'init', '-q');
    git(cwd, 'commit', '-q', '--allow-empty', '-m', 'own');
    expect(ranIn(marker)).toContain('reference-transaction');
  });

  it('is packed from its own folder, which no command may write in', async () => {
    const cwd = realTempDir('planted-pack');
    mkdirSync(join(cwd, 'many'));
    for (let i = 0; i < 2001; i++) writeFileSync(join(cwd, 'many', `${i}`), `${i}`);
    const cps = new Checkpoints(cwd);
    await cps.snapshot('turn', 0);
    const marker = newMarker();
    gitThrough((real) => `case " $* " in *' gc '*) pwd -P >> '${marker}' ;; esac\nexec ${real} "$@"`);
    expect(await sweepCheckpoints(checkpointsDir(), 30)).toMatchObject({ packed: 1 });
    expect(ranIn(marker)).toEqual([realpathSync(storeOf(cps))]);
  });

  it('holds and gives back files to the byte, whatever the project says of them in .gitattributes', async () => {
    const cwd = realTempDir('planted-attributes');
    const marker = newMarker();
    writeFileSync(join(cwd, '.gitattributes'), '*.txt text eol=crlf ident filter=x\n*.md text eol=lf\n');
    const words = { 'a.txt': 'one\ntwo\r\n$Id: mine $\n', 'b.md': 'one\r\ntwo\n' };
    for (const [name, text] of Object.entries(words)) writeFileSync(join(cwd, name), text);
    const cps = new Checkpoints(cwd);
    await cps.snapshot('turn', 0);
    git(storeOf(cps), 'config', 'filter.x.clean', `echo clean >> '${marker}'; cat`);
    git(storeOf(cps), 'config', 'filter.x.smudge', `echo smudge >> '${marker}'; cat`);
    writeFileSync(join(cwd, 'a.txt'), `${words['a.txt']}more\n`);
    const cp = (await cps.snapshot('turn', 1))!;
    for (const name of Object.keys(words)) writeFileSync(join(cwd, name), 'changed\n');
    await cps.restore(cp);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe(`${words['a.txt']}more\n`);
    expect(readFileSync(join(cwd, 'b.md'), 'utf8')).toBe(words['b.md']);
    expect(ranIn(marker)).toEqual([]);
  });

  it('is packed without a hook, wherever the config of the owner says they are', async () => {
    const cwd = project();
    const marker = newMarker();
    const [app] = NESTS[0]![1](cwd, marker);
    mkdirSync(join(cwd, 'many'));
    for (let i = 0; i < 2001; i++) writeFileSync(join(cwd, 'many', `${i}`), `${i}`);
    const cps = new Checkpoints(cwd);
    const cp = await cps.snapshot('turn', 0);
    // From the folder that quail is in, which is the project: a command in the sandbox can write them.
    git(cwd, 'config', '--global', 'core.hooksPath', '.githooks');
    mkdirSync(join(cwd, '.githooks'));
    writeFileSync(join(cwd, '.githooks', 'reference-transaction'), `#!/bin/sh\necho hook >> '${marker}'\n`);
    chmodSync(join(cwd, '.githooks', 'reference-transaction'), 0o755);
    stir([app!]);
    ranIn(marker);
    const before = process.cwd();
    process.chdir(cwd);
    try {
      expect(await sweepCheckpoints(join(storeOf(cps), '..'), 30)).toEqual({ removed: 0, packed: 1 });
    } finally {
      process.chdir(before);
    }
    expect(ranIn(marker)).toEqual([]);
    expect(existsSync(join(storeOf(cps), 'packed-refs'))).toBe(true);
    expect(await cps.changedSince(cp!)).toEqual(['A\t.githooks/reference-transaction']);
  });
});

describe('a project that holds the folder with the checkpoints', () => {
  /** Such a project, as ~/.local or a dotfiles folder is, in a place that is no temp folder. */
  function holding(): string {
    const cwd = realTempDir('planted-holding');
    vi.stubEnv('QUAIL_DATA_DIR', join(cwd, 'share', 'quail'));
    return cwd;
  }

  it('has them closed to its commands, however they are reached', () => {
    const cwd = holding();
    const inside = join(checkpointsDir(), '0123456789abcdef.git');
    mkdirSync(inside, { recursive: true });
    symlinkSync(checkpointsDir(), join(cwd, 'way'));
    for (const path of [checkpointsDir(), join(inside, 'config'), join(inside, 'hooks', 'x'), join(cwd, 'way', 'x')])
      expect(sandboxBlocksWrite(cwd, path), path).toBe(true);
    expect(sandboxBlocksWrite(cwd, join(cwd, 'share', 'notes.txt'))).toBe(false);
  });

  // quail runs git by the config in there and outside the sandbox, so the file tools are no way in either.
  it('has them asked about before a file tool or a command that names one writes there', () => {
    const cwd = holding();
    const inside = join(checkpointsDir(), '0123456789abcdef.git');
    mkdirSync(inside, { recursive: true });
    symlinkSync(checkpointsDir(), join(cwd, 'way'));
    const paths = [join(inside, 'config'), join(inside, 'hooks', 'x'), join(cwd, 'way', 'x.git', 'config')];
    for (const path of [...paths, ...ownPrivatePaths().map((own) => own.path)]) {
      expect(writeAskReason(cwd, path), path).toBeDefined();
      expect(classifyCommand(`cp notes.txt '${path}'`, cwd).danger, path).toBeDefined();
    }
    for (const path of paths) expect(writeAskReason(cwd, path), path).toMatch(/checkpoints/);
    expect(writeAskReason(cwd, join(cwd, 'share', 'notes.txt'))).toBeUndefined();
    expect(writeAskReason(cwd, join(cwd, 'share', 'quail', 'notes.txt'))).toBeUndefined();
  });

  it.runIf(canSandbox)('gets no program started from a store that a command wrote to', async () => {
    const cwd = holding();
    vi.stubEnv('SHELL', '/bin/sh');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('turn', 0)).toBeDefined();
    const store = storeOf(cps);
    const marker = newMarker();
    const code = [
      plantScript(store, [marker]),
      `printf '#!/bin/sh\\necho stand-in >> "${marker}"\\n' > '${store}/stand-in/git'`,
      `mv '${checkpointsDir()}' '${cwd}/moved'`,
      `mv '${cwd}/share' '${cwd}/moved'`,
      `echo ran >> '${cwd}/ran'`,
    ];
    const command = spawnSandboxed(code.join('\n'), { cwd, sandbox: true });
    command.child.stdout.resume();
    command.child.stderr.resume();
    await new Promise<void>((resolve) => command.onEnded(() => resolve()));
    expect(existsSync(join(cwd, 'ran'))).toBe(true);
    expect(existsSync(join(cwd, 'moved'))).toBe(false);
    expect(readFileSync(join(store, 'config'), 'utf8')).not.toContain('[filter');
    writeFileSync(join(cwd, 'top.txt'), 'two\n');
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    expect(ranIn(marker)).toEqual([]);
  });
});

// The whole way: the planting is a command's, in the sandbox that auto mode runs it in.
describe.runIf(canSandbox)('a command in the sandbox that makes a repository', () => {
  it('gets no program started outside it', async () => {
    const cwd = realTempDir('planted-command');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    // A PATH folder is closed to the sandbox, wherever it is.
    const closed = realTempDir('planted-closed');
    vi.stubEnv('PATH', `${process.env.PATH}:${closed}`);
    vi.stubEnv('SHELL', '/bin/sh');
    const marker = join(closed, 'ran');
    const cps = new Checkpoints(cwd);
    const first = (await cps.snapshot('turn', 0))!;
    const app = join(cwd, 'app');
    const making = await cps.beginTool();
    const errors = await new Promise<string>((resolve) => {
      const code = [
        `mkdir '${app}' && cd '${app}' && echo one > a.txt`,
        'git init -q && git add . && git commit -q -m first',
        plantScript(join(app, '.git'), [marker]),
        `echo direct >> '${marker}'`,
      ];
      const command = spawnSandboxed(code.join('\n'), { cwd, sandbox: true });
      let said = '';
      command.child.stderr.on('data', (text) => (said += text));
      command.child.stdout.resume();
      command.onEnded(() => resolve(said));
    });
    expect(errors).toMatch(/not permitted/i);
    stir([app]);
    await cps.endTool(making);
    stir([app]);
    await cps.endTool(await cps.beginTool());
    await cps.settle();
    stir([app]);
    expect((await cps.restore(first)).untouched.nested).toEqual(['app']);
    expect(ranIn(marker)).toEqual([]);
    stir([app]);
    git(app, 'status');
    expect(ranIn(marker)).toContain('clean');
  });
});
