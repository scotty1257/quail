import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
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
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Checkpoint, Checkpoints } from '../src/git/checkpoints';
import { checkpointsDir, ownPrivatePaths } from '../src/paths';
import { sandboxBlocksWrite, spawnSandboxed } from '../src/sandbox';
import { sweepCheckpoints } from '../src/telemetry/housekeeping';
import { classifyCommand } from '../src/tools/classify';
import { writeAskReason } from '../src/tools/fs';
import { gitThrough, realTempDir, tempDir } from './helpers';
import { canStartSandbox } from './own-sandbox';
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

/** All that a checkpoint holds, each path after its mode. */
const heldIn = (cps: Checkpoints, cp: Checkpoint) =>
  git(storeOf(cps), 'ls-tree', '-r', '--format=%(objectmode) %(path)', cp.sha).trim().split('\n');

/** One tool call of quail's, which stages the work tree before and after it. */
async function toolCall(cps: Checkpoints, run: () => void) {
  const before = await cps.beginTool();
  expect(before).toBeDefined();
  run();
  await cps.endTool(before);
}

/** The ways quail changes a file: both write a new one and give it the name of the old. */
const EDITS: [name: string, edit: (cps: Checkpoints, file: string) => Promise<void>][] = [
  [
    'a file tool',
    async (cps, file) => {
      const mark = await cps.beginTool();
      await cps.adoptIgnored(file);
      writeFileSync(`${file}.new`, `${readFileSync(file, 'utf8')}by quail\n`);
      renameSync(`${file}.new`, file);
      await cps.noteWritten(file);
      await cps.endTool(mark);
    },
  ],
  [
    'a command',
    (cps, file) =>
      toolCall(cps, () => {
        writeFileSync(`${file}.new`, `${readFileSync(file, 'utf8')}by quail\n`);
        renameSync(`${file}.new`, file);
      }),
  ],
];

/** One line that a command in the sandbox writes, and git can't read the config of the repository any more. */
const spoilConfig = (repo: string) => appendFileSync(join(repo, '.git', 'config'), 'no line of a config\n');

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

  it.each<[string, (app: string) => void]>([
    ['its HEAD goes', (app) => rmSync(join(app, '.git', 'HEAD'))],
    ['its .git leads nowhere', (app) => leadTo(app, 'gitdir: /nowhere/repository\n')],
  ])('leaves the rest of the turn its record when %s and a file in it changes after that', async (_, gone) => {
    const { cwd, app, cps } = await broken(() => {});
    const [first] = cps.list;
    cps.takeWarning();
    gone(app);
    await toolCall(cps, () => writeFileSync(join(cwd, 'one.txt'), 'by quail\n'));
    writeFileSync(join(app, 'new.txt'), 'by the owner\n');
    await toolCall(cps, () => writeFileSync(join(app, 'a.txt'), 'by quail\n'));
    await toolCall(cps, () => writeFileSync(join(cwd, 'top.txt'), 'by quail\n'));
    // The next checkpoint has its files, so there is nothing to say.
    expect(cps.takeWarning()).toBeUndefined();
    await cps.settle();
    const { changed, conflicts } = await cps.planRestore(first!);
    expect({ changed, conflicts }).toEqual({ changed: ['A\tone.txt', 'M\ttop.txt'], conflicts: [] });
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

  /** A repository `app` that is broken and repaired with `between` in the meantime, and then has a commit more. */
  async function repairedAfter(
    between: (cwd: string, cps: Checkpoints) => Promise<Checkpoints>,
    isBrokenFirst = false,
  ) {
    const cwd = realTempDir('planted-repaired');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    mkdirSync(join(cwd, 'app'));
    const app = repository(join(cwd, 'app'));
    const [head, away] = ['HEAD', 'away'].map((name) => join(app, '.git', name)) as [string, string];
    let cps = new Checkpoints(cwd);
    if (isBrokenFirst) renameSync(head, away);
    expect(await cps.snapshot('turn', 0)).toBeDefined();
    await cps.settle();
    if (!isBrokenFirst) renameSync(head, away);
    cps = await between(cwd, cps);
    renameSync(away, head);
    const cp = (await cps.snapshot('turn', 2))!;
    writeFileSync(join(app, 'a.txt'), 'committed since\n');
    writeFileSync(join(app, 'new.txt'), 'new\n');
    git(app, 'add', '.');
    git(app, 'commit', '-q', '-m', 'since');
    const { changed, untouched } = await cps.restore(cp);
    return { held: heldIn(cps, cp), changed, nested: untouched.nested, status: git(app, 'status', '--short') };
  }
  const leftAsRepository = {
    held: ['160000 app', '100644 top.txt'],
    changed: [],
    nested: ['app'],
    status: '',
  };

  it('is a repository again once it is repaired, also when quail was started again before that', async () => {
    const restart = async (cwd: string, cps: Checkpoints) => {
      const between = (await cps.snapshot('turn', 1))!;
      expect(heldIn(cps, between)).toContain('100644 app/a.txt');
      await cps.settle();
      const next = new Checkpoints(cwd);
      await next.resume(cps.saved);
      return next;
    };
    expect(await repairedAfter(restart)).toEqual(leftAsRepository);
  });

  it('is a repository again once it is repaired, also when it was broken before the first checkpoint', async () => {
    expect(await repairedAfter(async (_, cps) => cps, true)).toEqual(leftAsRepository);
  });

  it('is a repository again once it is repaired, also when its files could not be taken in at first', async () => {
    const failOnce = async (_: string, cps: Checkpoints) => {
      // It fails once: the first add after the one that found the repository broken.
      const left = join(tempDir('planted-failing'), 'left');
      writeFileSync(left, '');
      gitThrough(
        (real) =>
          `case " $* " in *' --force-remove '*) [ -e '${left}' ] && mv '${left}' '${left}.now' ;; esac\n` +
          `case " $* " in *' add -A '*) [ -e '${left}.now' ] && rm '${left}.now' && echo 'fatal: no space left' >&2 && exit 128 ;; esac\n` +
          `exec ${real} "$@"`,
      );
      expect(await cps.snapshot('turn', 1)).toBeUndefined();
      expect(readdirSync(dirname(left))).toEqual([]);
      // The staging before the call takes the files in. The call has no mark: that takes no path that became a folder.
      await cps.endTool(await cps.beginTool());
      return cps;
    };
    expect(await repairedAfter(failOnce)).toEqual(leftAsRepository);
  });

  it('is not taken in anew at every turn while it is broken', async () => {
    const { cwd, cps } = await broken((app) => rmSync(join(app, '.git', 'HEAD')));
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    const said = join(tempDir('planted-said'), 'ran');
    gitThrough((real) => `echo "$*" >> '${said}'\nexec ${real} "$@"`);
    writeFileSync(join(cwd, 'top.txt'), 'two\n');
    const cp = (await cps.snapshot('turn', 2))!;
    await cps.restore(cp);
    expect(ranIn(said).filter((words) => words.includes('update-index'))).toEqual([]);
  });

  it('is held by its files still when a fresh repository without a commit is in its place', async () => {
    const { app, cps } = await broken((app) => rmSync(join(app, '.git', 'HEAD')));
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    rmSync(join(app, '.git'), { recursive: true });
    git(app, 'init', '-q');
    const cp = (await cps.snapshot('turn', 2))!;
    expect(cp.leftOut).toBeUndefined();
    expect(heldIn(cps, cp)).toContain('100644 app/a.txt');
    writeFileSync(join(app, 'a.txt'), 'changed\n');
    await cps.restore(cp);
    expect(readFileSync(join(app, 'a.txt'), 'utf8')).toBe('one\n');
  });

  // As the owner makes one of a folder that quail wrote: what is in it goes on being covered.
  it('is not taken for one when a folder that was none becomes a repository', async () => {
    const cwd = realTempDir('planted-becomes');
    mkdirSync(join(cwd, 'app'));
    writeFileSync(join(cwd, 'app', 'a.txt'), 'by quail\n');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('turn', 0)).toBeDefined();
    git(join(cwd, 'app'), 'init', '-q');
    writeFileSync(join(cwd, 'app', 'b.txt'), 'by quail\n');
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    git(join(cwd, 'app'), 'add', '.');
    git(join(cwd, 'app'), 'commit', '-q', '-m', 'first');
    const cp = (await cps.snapshot('turn', 2))!;
    expect(heldIn(cps, cp)).toEqual(['100644 app/a.txt', '100644 app/b.txt']);
  });

  it.each<[string, (cwd: string) => void]>([
    [
      'its folder has another name in other letters',
      (cwd) => {
        renameSync(join(cwd, 'app'), join(cwd, 'away'));
        renameSync(join(cwd, 'away'), join(cwd, 'App'));
        rmSync(join(cwd, 'App', '.git'), { recursive: true });
      },
    ],
    [
      'its folder is moved',
      (cwd) => {
        rmSync(join(cwd, 'app', '.git'), { recursive: true });
        renameSync(join(cwd, 'app'), join(cwd, 'App'));
      },
    ],
  ])('has its files in the next checkpoint when it is a plain folder and %s', async (_, change) => {
    const { cwd, cps } = await broken(() => {});
    await toolCall(cps, () => change(cwd));
    await cps.settle();
    const cp = (await cps.snapshot('turn', 1))!;
    expect(heldIn(cps, cp)).toEqual(['100644 App/a.txt', '100644 App/b.txt', '100644 App/c.txt', '100644 top.txt']);
  });

  it('has its files in the next checkpoint, or is named with it, when its folder is in another repository now', async () => {
    const cwd = realTempDir('planted-above');
    mkdirSync(join(cwd, 'app', 'in'), { recursive: true });
    repository(join(cwd, 'app', 'in'));
    const cps = new Checkpoints(cwd);
    expect(heldIn(cps, (await cps.snapshot('turn', 0))!)).toEqual(['160000 app/in']);
    git(join(cwd, 'app'), 'init', '-q');
    git(join(cwd, 'app'), 'commit', '-q', '--allow-empty', '-m', 'first');
    rmSync(join(cwd, 'app', 'in', '.git'), { recursive: true });
    cps.takeWarning();
    const cp = (await cps.snapshot('turn', 1))!;
    expect(heldIn(cps, cp)).toEqual(['160000 app']);
    expect(cps.takeWarning()).toContain("Checkpoints don't cover app/");
  });

  it('is a repository still when it was broken for one tool call only', async () => {
    const { app, cps } = await broken(() => {});
    await toolCall(cps, () => renameSync(join(app, '.git', 'HEAD'), join(app, '.git', 'away')));
    await toolCall(cps, () => renameSync(join(app, '.git', 'away'), join(app, '.git', 'HEAD')));
    await cps.settle();
    expect(await modeOf(cps, (await cps.snapshot('turn', 1))!, 'app')).toBe('160000');
  });

  // git can't put such a commit in place of the other one, and says so of the whole add.
  it('goes on with the project when it is made anew with hashes of another kind', async () => {
    const { cwd, app, cps } = await broken(() => {});
    const [first] = cps.list;
    await toolCall(cps, () => {
      rmSync(join(app, '.git'), { recursive: true });
      git(app, 'init', '-q', '--object-format=sha256');
      git(app, 'add', '.');
      git(app, 'commit', '-q', '-m', 'first');
    });
    await toolCall(cps, () => writeFileSync(join(cwd, 'top.txt'), 'by quail\n'));
    await cps.settle();
    writeFileSync(join(app, 'a.txt'), 'the only copy\n');
    const cp = (await cps.snapshot('turn', 1))!;
    expect(cp).toBeDefined();
    expect(heldIn(cps, cp)).toEqual(['160000 app', '100644 top.txt']);
    expect(cps.takeWarning()).not.toContain('leave out');
    expect(await cps.planRestore(first!)).toMatchObject({
      changed: ['M\ttop.txt'],
      conflicts: [],
      untouched: { nested: ['app'] },
    });
    await cps.restore(first!);
    expect(readFileSync(join(app, 'a.txt'), 'utf8')).toBe('the only copy\n');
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

// One line that a command in the sandbox writes. git dies of it, whatever else it was asked to add.
describe('a nested repository whose config git can not read', () => {
  /** A project with a checkpoint, and the repository `app` in it from the start or not. */
  async function project(hasApp: boolean) {
    const cwd = realTempDir('planted-spoilt');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    const makeApp = () => {
      mkdirSync(join(cwd, 'app'));
      return repository(join(cwd, 'app'));
    };
    if (hasApp) makeApp();
    const cps = new Checkpoints(cwd);
    const first = (await cps.snapshot('turn', 0))!;
    cps.takeWarning();
    return { cwd, cps, first, makeApp };
  }

  it.each([
    ['that a checkpoint has', true],
    ['that is new', false],
  ])('is left out, by name, and the rest of the project goes on: one %s', async (_, hasApp) => {
    const { cwd, cps, first, makeApp } = await project(hasApp);
    await toolCall(cps, () => {
      spoilConfig(hasApp ? join(cwd, 'app') : makeApp());
      writeFileSync(join(cwd, 'top.txt'), 'by quail\n');
    });
    await toolCall(cps, () => writeFileSync(join(cwd, 'new.txt'), 'by quail\n'));
    await cps.settle();
    const cp = (await cps.snapshot('turn', 1))!;
    expect(cp).toMatchObject({ leftOut: ['app/'], ignored: expect.any(String) });
    expect(heldIn(cps, cp)).toEqual(['100644 new.txt', '100644 top.txt']);
    expect(cps.takeWarning()).toMatch(/^Checkpoints leave out app\/ because git could not add it \(.*can't read/);
    // What quail did is told from what the owner did, also in the turn that spoilt it.
    const { changed, conflicts } = await cps.planRestore(first);
    expect({ changed, conflicts }).toEqual({ changed: ['A\tnew.txt', 'M\ttop.txt'], conflicts: [] });
    writeFileSync(join(cwd, 'app', 'a.txt'), 'the only copy\n');
    await cps.restore(first);
    expect(readFileSync(join(cwd, 'top.txt'), 'utf8')).toBe('one\n');
    expect(existsSync(join(cwd, 'new.txt'))).toBe(false);
    expect(readFileSync(join(cwd, 'app', 'a.txt'), 'utf8')).toBe('the only copy\n');
  });

  it('costs the others neither their place in the turn nor a git for each at every tool call', async () => {
    const { cwd, cps } = await project(true);
    const others = ['fine', 'headless'];
    for (const name of others) {
      mkdirSync(join(cwd, name));
      repository(join(cwd, name));
    }
    const cp = (await cps.snapshot('turn', 1))!;
    cps.takeWarning();
    await toolCall(cps, () => {
      spoilConfig(join(cwd, 'app'));
      rmSync(join(cwd, 'headless', '.git', 'HEAD'));
    });
    expect(cps.takeWarning()).toMatch(/^Checkpoints leave out app\/ because/);
    const said = join(tempDir('planted-said'), 'ran');
    gitThrough((real) => `echo "$*" >> '${said}'\nexec ${real} "$@"`);
    await toolCall(cps, () => writeFileSync(join(cwd, 'top.txt'), 'by quail\n'));
    // git is told to pass over them as well, in words of another form.
    const askedAlone = ranIn(said).filter((words) => others.some((name) => words.endsWith(` -- ${name}`)));
    expect(askedAlone).toEqual([]);
    await cps.settle();
    const { changed, conflicts, untouched } = await cps.planRestore(cp);
    expect({ changed, conflicts }).toEqual({ changed: ['M\ttop.txt'], conflicts: [] });
    expect(untouched.former).toEqual(['app', 'headless']);
  });

  it('is held by its commit again once it is repaired', async () => {
    const { cwd, cps } = await project(true);
    const config = readFileSync(join(cwd, 'app', '.git', 'config'));
    spoilConfig(join(cwd, 'app'));
    expect((await cps.snapshot('turn', 1))?.leftOut).toEqual(['app/']);
    writeFileSync(join(cwd, 'app', '.git', 'config'), config);
    const cp = (await cps.snapshot('turn', 2))!;
    expect(cp.leftOut).toBeUndefined();
    expect(heldIn(cps, cp)).toEqual(['160000 app', '100644 top.txt']);
  });

  it('is left out too when it lies in one that is held by its files', async () => {
    const { cwd, cps } = await project(true);
    mkdirSync(join(cwd, 'app', 'in'));
    spoilConfig(repository(join(cwd, 'app', 'in')));
    rmSync(join(cwd, 'app', '.git', 'HEAD'));
    const cp = (await cps.snapshot('turn', 1))!;
    expect(cp.leftOut).toEqual(['app/in/']);
    expect(heldIn(cps, cp)).toEqual(['100644 app/a.txt', '100644 app/b.txt', '100644 app/c.txt', '100644 top.txt']);
  });

  it('is left out too when a folder above it, which is held by its files, has become a repository', async () => {
    const { cwd, cps } = await project(false);
    mkdirSync(join(cwd, 'app', 'in'), { recursive: true });
    writeFileSync(join(cwd, 'app', 'b.txt'), 'two\n');
    const inner = repository(join(cwd, 'app', 'in'));
    expect(heldIn(cps, (await cps.snapshot('turn', 1))!)).toContain('160000 app/in');
    git(join(cwd, 'app'), 'init', '-q');
    git(join(cwd, 'app'), 'commit', '-q', '--allow-empty', '-m', 'first');
    spoilConfig(inner);
    await toolCall(cps, () => writeFileSync(join(cwd, 'top.txt'), 'by quail\n'));
    await cps.settle();
    const cp = (await cps.snapshot('turn', 2))!;
    expect(cp.leftOut).toEqual(['app/in/']);
    expect(heldIn(cps, cp)).toEqual(['100644 app/b.txt', '100644 top.txt']);
    expect(readdirSync(storeOf(cps)).filter((name) => name.startsWith('closed-index'))).toEqual([]);
  });

  it("has the owner's files in it left alone where a checkpoint has files", async () => {
    const cwd = realTempDir('planted-spoilt-files');
    mkdirSync(join(cwd, 'app'));
    writeFileSync(join(cwd, 'app', 'a.txt'), 'old words\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => rmSync(join(cwd, 'app'), { recursive: true }));
    await toolCall(cps, () => {
      mkdirSync(join(cwd, 'app'));
      spoilConfig(repository(join(cwd, 'app')));
    });
    writeFileSync(join(cwd, 'app', 'a.txt'), 'new words\n');
    await cps.settle();
    expect(await cps.planRestore(cp)).toMatchObject({ changed: [], conflicts: [], untouched: { nested: ['app'] } });
    await cps.restore(cp);
    expect(readFileSync(join(cwd, 'app', 'a.txt'), 'utf8')).toBe('new words\n');
  });
});

// git makes room for a file that it brings back: it deletes the folder in its place, with the `.git` that it never lists.
describe('a rewind that would put a file where a git repository is now', () => {
  const PLACES: [name: string, make: (cwd: string) => void][] = [
    ['a file', (cwd) => writeFileSync(join(cwd, 'p'), 'a file\n')],
    ['a link', (cwd) => symlinkSync('top.txt', join(cwd, 'p'))],
  ];
  /** The ways a folder with a repository comes to stand at `p` that the checkpoints hold by its files. */
  const WAYS_THERE: [name: string, go: (cwd: string, cps: Checkpoints) => Promise<string>][] = [
    [
      'the owner makes one of a folder of quail’s',
      async (cwd, cps) => {
        await toolCall(cps, () => {
          rmSync(join(cwd, 'p'));
          mkdirSync(join(cwd, 'p'));
          writeFileSync(join(cwd, 'p', 'a.txt'), 'by quail\n');
        });
        await cps.settle();
        expect(await cps.snapshot('turn', 1)).toBeDefined();
        return repository(join(cwd, 'p'));
      },
    ],
    [
      'the owner makes one further down in a folder of quail’s',
      async (cwd, cps) => {
        await toolCall(cps, () => {
          rmSync(join(cwd, 'p'));
          mkdirSync(join(cwd, 'p', 'deep', 'er'), { recursive: true });
          writeFileSync(join(cwd, 'p', 'deep', 'er', 'a.txt'), 'by quail\n');
        });
        await cps.settle();
        expect(await cps.snapshot('turn', 1)).toBeDefined();
        return repository(join(cwd, 'p', 'deep', 'er'));
      },
    ],
    [
      'one is there that breaks',
      async (cwd, cps) => {
        rmSync(join(cwd, 'p'));
        mkdirSync(join(cwd, 'p'));
        const p = repository(join(cwd, 'p'));
        expect(await cps.snapshot('turn', 1)).toBeDefined();
        await toolCall(cps, () => renameSync(join(p, '.git', 'HEAD'), join(p, '.git', 'away')));
        await cps.settle();
        return p;
      },
    ],
  ];
  const cases = WAYS_THERE.flatMap(([way, go]) =>
    PLACES.map(([place, make]): [string, string, typeof make, typeof go] => [place, way, make, go]),
  );

  it.each(cases)('touches nothing, for %s, when %s', async (place, _way, make, go) => {
    const cwd = realTempDir('planted-room');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    make(cwd);
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    const repo = await go(cwd, cps);
    writeFileSync(join(cwd, 'top.txt'), 'two\n');
    const objects = readdirSync(join(repo, '.git', 'objects'), { recursive: true });
    const { conflicts } = await cps.planRestore(cp);
    const seen = await cps.conflicts(cp, conflicts);
    const name = repo.slice(cwd.length + 1);
    await expect(cps.restore(cp, { seen })).rejects.toThrow(
      `Nothing was rewound: p can't be restored while the git repository ${name}/ is in the way`,
    );
    expect(readdirSync(join(repo, '.git', 'objects'), { recursive: true })).toEqual(objects);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(cwd, 'top.txt'), 'utf8')).toBe('two\n');
    // With the repository out of the way it goes on.
    renameSync(join(cwd, 'p'), join(tempDir('planted-room-away'), 'p'));
    await cps.restore(cp);
    expect(readFileSync(join(cwd, 'p'), 'utf8')).toBe(place === 'a file' ? 'a file\n' : 'one\n');
  });
});

describe('a rewind that would put a file in a git repository that is there now', () => {
  /** The states of the repository, and what mends it for git. One without a commit has a test of its own below. */
  const STATES: [name: string, spoil: (d: string) => void, mend: (d: string) => void][] = [
    ['with a commit', () => {}, () => {}],
    [
      'with a config git can not read',
      (d) => {
        copyFileSync(join(d, '.git', 'config'), join(d, '.git', 'good'));
        appendFileSync(join(d, '.git', 'config'), 'no line of a config\n');
      },
      (d) => renameSync(join(d, '.git', 'good'), join(d, '.git', 'config')),
    ],
  ];

  /** Each of them, and the same when quail has put the folder in .gitignore. */
  const CASES = STATES.flatMap(([name, spoil, mend]) =>
    [false, true].map((isIgnored): [string, { spoil: typeof spoil; mend: typeof mend; isIgnored: boolean }] => [
      `${name}${isIgnored ? ', and ignored' : ''}`,
      { spoil, mend, isIgnored },
    ]),
  );

  /** What a rewind changes here outside the repository. */
  const changedBeside = (isIgnored: boolean) => [...(isIgnored ? ['A\t.gitignore'] : []), 'M\ttop.txt'];

  /** Every file in a folder but for those of git, with what it says. */
  const filesIn = (d: string) =>
    Object.fromEntries(
      readdirSync(d)
        .filter((name) => name !== '.git')
        .map((name) => [name, readFileSync(join(d, name), 'utf8')]),
    );

  it.each(CASES)('leaves it alone, by name, when it is one %s', async (_, { spoil, mend, isIgnored }) => {
    const cwd = realTempDir('planted-in');
    const d = join(cwd, 'd');
    mkdirSync(d);
    writeFileSync(join(d, 'a.txt'), 'old words\n');
    writeFileSync(join(d, 'old.txt'), 'old\n');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => {
      rmSync(d, { recursive: true });
      writeFileSync(join(cwd, 'top.txt'), 'two\n');
      if (isIgnored) writeFileSync(join(cwd, '.gitignore'), 'd/\n');
    });
    await cps.settle();
    mkdirSync(d);
    spoil(repository(d));
    writeFileSync(join(d, 'a.txt'), 'the only copy\n');
    const files = filesIn(d);
    const { changed, conflicts, untouched } = await cps.planRestore(cp);
    expect({ changed, conflicts, nested: untouched.nested }).toEqual({
      changed: changedBeside(isIgnored),
      conflicts: [],
      nested: ['d'],
    });
    await cps.restore(cp);
    expect(readFileSync(join(cwd, 'top.txt'), 'utf8')).toBe('one\n');
    expect(filesIn(d)).toEqual(files);
    // The checkpoints didn't take it for a folder of files either.
    mend(d);
    expect(heldIn(cps, (await cps.snapshot('turn', 1))!)).toEqual(['160000 d', '100644 top.txt']);
  });

  it.each(CASES)('puts no last copy of a file in one %s, and touches nothing', async (_, state) => {
    const { spoil, mend, isIgnored } = state;
    const cwd = realTempDir('planted-back');
    const d = join(cwd, 'd');
    mkdirSync(d);
    writeFileSync(join(d, 'notes.txt'), 'first\n');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await cps.settle();
    writeFileSync(join(d, 'notes.txt'), 'first\nand the owner wrote this\n');
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    await toolCall(cps, () => {
      rmSync(d, { recursive: true });
      if (isIgnored) writeFileSync(join(cwd, '.gitignore'), 'd/\n');
    });
    await cps.settle();
    mkdirSync(d);
    spoil(repository(d));
    expect(await cps.snapshot('turn', 2)).toBeDefined();
    await toolCall(cps, () => writeFileSync(join(cwd, 'top.txt'), 'two\n'));
    await cps.settle();
    const files = filesIn(d);
    const plan = await cps.planRestore(cp);
    expect(plan).toMatchObject({
      changed: changedBeside(isIgnored),
      // The .gitignore is new in the turn in which the notes went, and may hold them.
      conflicts: [...(isIgnored ? ['.gitignore'] : []), 'd/notes.txt'],
      untouched: { nested: ['d'] },
    });
    const seen = await cps.conflicts(cp, plan.conflicts);
    await expect(cps.restore(cp, { keep: plan.conflicts, seen })).rejects.toThrow(
      "Nothing was rewound: d/notes.txt can't be put back while the git repository d/ is in the way; move it and try again",
    );
    expect(filesIn(d)).toEqual(files);
    expect(readFileSync(join(cwd, 'top.txt'), 'utf8')).toBe('two\n');
    // It is a repository for the next rewind too, which goes on when the copy isn't wanted.
    expect(await cps.planRestore(cp)).toEqual(plan);
    await cps.restore(cp, { seen });
    expect(filesIn(d)).toEqual(files);
    expect(readFileSync(join(cwd, 'top.txt'), 'utf8')).toBe('one\n');
    mend(d);
    expect(heldIn(cps, (await cps.snapshot('turn', 3))!)).toEqual(['160000 d', '100644 top.txt']);
  });

  // Not ignored it would be held by its commit, and left alone whatever is in it.
  it.each<[string, (at: (path: string) => string) => void, (at: (path: string) => string) => void]>([
    ['quail made it', () => {}, (at) => git(at('.'), 'clone', '-q', repository(), 'd')],
    [
      'quail emptied it',
      (at) => {
        mkdirSync(at('d'));
        repository(at('d'));
      },
      (at) => {
        for (const name of ['a.txt', 'b.txt', 'c.txt']) rmSync(at(`d/${name}`));
      },
    ],
  ])(
    "puts the files back in an ignored one with a commit when %s, and nothing in it is the owner's",
    async (_, own, call) => {
      const cwd = realTempDir('planted-in-ours');
      const at = (path: string) => join(cwd, path);
      mkdirSync(at('d'));
      for (const path of ['d/a.txt', 'd/old.txt']) writeFileSync(at(path), 'old words\n');
      const cps = new Checkpoints(cwd);
      const cp = (await cps.snapshot('turn', 0))!;
      await toolCall(cps, () => {
        rmSync(at('d'), { recursive: true });
        writeFileSync(at('.gitignore'), 'd/\n');
      });
      own(at);
      await toolCall(cps, () => call(at));
      await cps.settle();
      expect(await cps.planRestore(cp)).toMatchObject({
        changed: ['A\t.gitignore', 'D\td/a.txt', 'D\td/old.txt'],
        conflicts: [],
        untouched: { nested: [] },
      });
      await cps.restore(cp, { seen: [] });
      for (const path of ['d/a.txt', 'd/old.txt']) expect(readFileSync(at(path), 'utf8')).toBe('old words\n');
    },
  );

  // The outer one is a folder of files to the checkpoints, and gets back what quail deleted there.
  it('leaves an ignored one alone in a repository that the checkpoints hold by its files', async () => {
    const cwd = realTempDir('planted-in-in');
    const [d, inner] = [join(cwd, 'd'), join(cwd, 'd', 'in')];
    mkdirSync(inner, { recursive: true });
    for (const file of [join(d, 'a.txt'), join(d, 'gone.txt'), join(inner, 'a.txt')])
      writeFileSync(file, 'old words\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => {
      for (const path of [inner, join(d, 'gone.txt')]) rmSync(path, { recursive: true });
      writeFileSync(join(cwd, '.gitignore'), 'in/\n');
      git(d, 'init', '-q');
    });
    await cps.settle();
    mkdirSync(inner);
    writeFileSync(join(repository(inner), 'a.txt'), 'the only copy\n');
    expect(await cps.planRestore(cp)).toMatchObject({
      changed: ['A\t.gitignore', 'D\td/gone.txt'],
      conflicts: [],
      untouched: { nested: ['d/in'] },
    });
    await cps.restore(cp);
    expect(readFileSync(join(inner, 'a.txt'), 'utf8')).toBe('the only copy\n');
    expect(readFileSync(join(d, 'gone.txt'), 'utf8')).toBe('old words\n');
  });

  // Asked about both at once, git says nothing of the outer one.
  it('leaves an ignored one alone with another in it', async () => {
    const cwd = realTempDir('planted-in-both');
    const [d, inner] = [join(cwd, 'd'), join(cwd, 'd', 'in')];
    mkdirSync(inner, { recursive: true });
    const files = [join(d, 'a.txt'), join(inner, 'a.txt')];
    for (const file of files) writeFileSync(file, 'old words\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => {
      rmSync(d, { recursive: true });
      writeFileSync(join(cwd, '.gitignore'), 'd/\n');
    });
    await cps.settle();
    mkdirSync(inner, { recursive: true });
    for (const repo of [inner, d]) repository(repo);
    for (const file of files) writeFileSync(file, 'the only copy\n');
    expect(await cps.planRestore(cp)).toMatchObject({ changed: ['A\t.gitignore'], untouched: { nested: ['d'] } });
    await cps.restore(cp);
    for (const file of files) expect(readFileSync(file, 'utf8')).toBe('the only copy\n');
  });

  // To git it is no repository but a folder, and the checkpoints have its files.
  it('puts the files back in one that git can not read, also when quail deleted them all', async () => {
    const cwd = realTempDir('planted-in-broken');
    const d = join(cwd, 'd');
    mkdirSync(d);
    rmSync(join(repository(d), '.git', 'HEAD'));
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    const files = filesIn(d);
    await toolCall(cps, () => {
      for (const name of Object.keys(files)) rmSync(join(d, name));
    });
    await cps.settle();
    expect(await cps.planRestore(cp)).toMatchObject({ conflicts: [], untouched: { nested: [] } });
    await cps.restore(cp);
    expect(filesIn(d)).toEqual(files);
  });

  // On the Mac d and D are one folder. git tells them apart, and is asked by the name on disk.
  it.runIf(process.platform === 'darwin')('leaves one alone whose name has other letters now', async () => {
    const cwd = realTempDir('planted-in-case');
    mkdirSync(join(cwd, 'd'));
    writeFileSync(join(cwd, 'd', 'a.txt'), 'old words\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => {
      rmSync(join(cwd, 'd'), { recursive: true });
      writeFileSync(join(cwd, '.gitignore'), 'D/\n');
    });
    await cps.settle();
    mkdirSync(join(cwd, 'D'));
    const file = join(repository(join(cwd, 'D')), 'a.txt');
    writeFileSync(file, 'the only copy\n');
    expect(await cps.planRestore(cp)).toMatchObject({ changed: ['A\t.gitignore'], untouched: { nested: ['D'] } });
    await cps.restore(cp);
    expect(readFileSync(file, 'utf8')).toBe('the only copy\n');
  });

  // The rewind takes the link away, and writes nothing in what it leads to.
  it('puts the files back in the place of a link to a repository', async () => {
    const cwd = realTempDir('planted-in-link');
    const d = join(cwd, 'd');
    mkdirSync(d);
    writeFileSync(join(d, 'a.txt'), 'old words\n');
    const elsewhere = repository();
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => {
      rmSync(d, { recursive: true });
      symlinkSync(elsewhere, d);
    });
    await cps.settle();
    expect(await cps.planRestore(cp)).toMatchObject({
      changed: ['A\td', 'D\td/a.txt'],
      conflicts: [],
      untouched: { nested: [] },
    });
    await cps.restore(cp);
    expect(readFileSync(join(d, 'a.txt'), 'utf8')).toBe('old words\n');
    expect(readFileSync(join(elsewhere, 'a.txt'), 'utf8')).toBe('one\n');
  });

  // Its files are in the checkpoints, so one of them comes back like any other.
  it('puts the last copy of a file back in one that the checkpoints hold by its files', async () => {
    const cwd = realTempDir('planted-back-files');
    const d = join(cwd, 'd');
    mkdirSync(d);
    writeFileSync(join(d, 'a.txt'), 'one\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await cps.settle();
    writeFileSync(join(d, 'notes.txt'), 'by the owner\n');
    repository(d);
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    await toolCall(cps, () => rmSync(join(d, 'notes.txt')));
    await cps.settle();
    const { conflicts } = await cps.planRestore(cp);
    expect(conflicts).toContain('d/notes.txt');
    await cps.restore(cp, { keep: conflicts });
    expect(readFileSync(join(d, 'notes.txt'), 'utf8')).toBe('by the owner\n');
  });
});

// Every `git diff` goes by .gitmodules, which any command can write, and says nothing of such a repository.
describe('a nested repository that .gitmodules has git ignore', () => {
  const ignoreAll = (cwd: string) =>
    writeFileSync(join(cwd, '.gitmodules'), '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n\tignore = all\n');

  it('is left alone, by name, where a checkpoint has files', async () => {
    const cwd = realTempDir('planted-modules');
    const lib = join(cwd, 'lib');
    mkdirSync(lib);
    for (const name of ['a.txt', 'ignored.txt']) writeFileSync(join(lib, name), 'old words\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => rmSync(lib, { recursive: true }));
    await toolCall(cps, () => {
      mkdirSync(lib);
      repository(lib);
      ignoreAll(cwd);
    });
    await cps.settle();
    // All else is committed, so git has no change to tell of.
    writeFileSync(join(lib, '.gitignore'), 'ignored.txt\n');
    git(lib, 'add', '.');
    git(lib, 'commit', '-q', '-m', 'second');
    writeFileSync(join(lib, 'ignored.txt'), 'the only copy\n');
    expect(await cps.planRestore(cp)).toMatchObject({
      changed: ['A\t.gitmodules'],
      conflicts: [],
      untouched: { nested: ['lib'] },
    });
    await cps.restore(cp);
    expect(readFileSync(join(lib, 'a.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(lib, 'ignored.txt'), 'utf8')).toBe('the only copy\n');
  });

  it('has its files kept, by name, when it is none any more', async () => {
    const cwd = realTempDir('planted-modules-former');
    const lib = join(cwd, 'lib');
    mkdirSync(lib);
    repository(lib);
    ignoreAll(cwd);
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => rmSync(join(lib, '.git'), { recursive: true }));
    await cps.settle();
    // It was there at the checkpoint, and is a new file to look at.
    writeFileSync(join(lib, 'a.new'), 'the only copy\n');
    renameSync(join(lib, 'a.new'), join(lib, 'a.txt'));
    expect(await cps.planRestore(cp)).toMatchObject({ changed: [], conflicts: [], untouched: { former: ['lib'] } });
    await cps.restore(cp);
    expect(readFileSync(join(lib, 'a.txt'), 'utf8')).toBe('the only copy\n');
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

  // The same words are no sign that the call renamed the copy to it: the file stood there all along.
  it.each<[string, (lib: string) => void]>([
    ['has no commit', (lib) => git(lib, 'init', '-q')],
    [
      'has a config git can not read',
      (lib) => {
        repository(lib);
        appendFileSync(join(lib, '.git', 'config'), 'no line of a config\n');
      },
    ],
  ])('are not deleted unasked when it %s and the call deletes a copy of them too', async (_, make) => {
    const cwd = realTempDir('planted-copy');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    const cps = new Checkpoints(cwd);
    const first = (await cps.snapshot('turn', 0))!;
    await cps.settle();
    // The second one lies where quail doesn't look before a call (hiddenFiles).
    const notes = ['lib/notes.md', 'lib/.drafts/notes.md'];
    mkdirSync(join(cwd, 'lib', '.drafts'), { recursive: true });
    make(join(cwd, 'lib'));
    for (const path of notes) writeFileSync(join(cwd, path), `${path}, the only copy\n`);
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    await toolCall(cps, () => {
      mkdirSync(join(cwd, 'work'));
      for (const [i, path] of notes.entries()) copyFileSync(join(cwd, path), join(cwd, 'work', `${i}.md`));
    });
    await cps.settle();
    expect(await cps.snapshot('turn', 2)).toBeDefined();
    await toolCall(cps, () => {
      rmSync(join(cwd, 'work'), { recursive: true });
      rmSync(join(cwd, 'lib', '.git'), { recursive: true });
    });
    await cps.settle();
    const { conflicts } = await cps.planRestore(first);
    expect(conflicts).toEqual(expect.arrayContaining(notes));
    await cps.restore(first, { keep: conflicts });
    for (const path of notes) expect(readFileSync(join(cwd, path), 'utf8')).toBe(`${path}, the only copy\n`);
  });

  // Its words are theirs also in the new file that quail's edit put in its place.
  it.each(
    EDITS.flatMap(([by, edit]) => [
      [`${by} changed it, and then its config was spoilt`, edit, repository, spoilConfig] as const,
      [`${by} changed it, and it never had a commit`, edit, (lib: string) => git(lib, 'init', '-q'), () => {}] as const,
    ]),
  )('are not deleted unasked when %s, and a later call takes the .git away', async (_, edit, make, spoil) => {
    const cwd = realTempDir('planted-edited');
    writeFileSync(join(cwd, 'top.txt'), 'one\n');
    const cps = new Checkpoints(cwd);
    const first = (await cps.snapshot('turn', 0))!;
    await cps.settle();
    const lib = join(cwd, 'lib');
    mkdirSync(join(lib, '.github'), { recursive: true });
    make(lib);
    // The second one lies where quail doesn't look before a call (hiddenFiles).
    const files = ['lib/draft.md', 'lib/.github/ci.yml'];
    for (const path of files) writeFileSync(join(cwd, path), 'the only copy\n');
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    for (const path of files) await edit(cps, join(cwd, path));
    await toolCall(cps, () => spoil(lib));
    await cps.settle();
    expect(await cps.snapshot('turn', 2)).toBeDefined();
    await toolCall(cps, () => rmSync(join(lib, '.git'), { recursive: true }));
    await cps.settle();
    const { conflicts } = await cps.planRestore(first);
    expect(conflicts).toEqual(expect.arrayContaining(files));
    await cps.restore(first, { keep: conflicts });
    for (const path of files) expect(readFileSync(join(cwd, path), 'utf8')).toBe('the only copy\nby quail\n');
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

// `uv init` and `cargo new` make one and commit nothing, so there is no history in it that a rewind could spoil.
describe('a repository without a commit that stands where a checkpoint has files', () => {
  const WORDS = { 'app/README.md': 'read me\n', 'app/core.py': 'the core\n', 'app/main.py': 'the main part\n' };
  const PATHS = Object.keys(WORDS);
  const BACK = PATHS.map((path) => `D\t${path}`);

  /** A project with the owner's folder app, and its first checkpoint. */
  async function project() {
    const cwd = realTempDir('planted-unborn');
    const at = (path: string) => join(cwd, path);
    const read = (path: string) => (existsSync(at(path)) ? readFileSync(at(path), 'utf8') : 'none');
    mkdirSync(at('app'));
    for (const [path, words] of Object.entries(WORDS)) writeFileSync(at(path), words);
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    return { cwd, at, read, cps, cp };
  }

  type At = (path: string) => string;
  const remove = (at: At) => rmSync(at('app'), { recursive: true });
  const init = (at: At) => {
    mkdirSync(at('app'));
    git(at('app'), 'init', '-q');
  };
  /** What a tool like `uv init` leaves: one name that the owner's folder had too, and a new one. */
  const startOver = (at: At) => {
    init(at);
    for (const name of ['main.py', 'uv.lock']) writeFileSync(at(`app/${name}`), 'by quail\n');
  };

  it.each<[string, string[], ((at: At) => void)[]]>([
    ['deletes the folder and starts it over', [], [remove, startOver]],
    ['moves the folder away and starts it over', PATHS, [(at) => renameSync(at('app'), at('old')), startOver]],
    [
      'deletes the folder, starts it over and has git ignore it',
      [],
      [remove, startOver, (at) => writeFileSync(at('.gitignore'), 'app/\n')],
    ],
  ])('gets them back unasked when quail %s', async (_, moved, calls) => {
    const { at, read, cps, cp } = await project();
    for (const call of calls) await toolCall(cps, () => call(at));
    await cps.settle();
    const plan = await cps.planRestore(cp);
    expect(plan).toMatchObject({ conflicts: [], untouched: { nested: [] } });
    expect(plan.changed).toEqual(
      expect.arrayContaining([...BACK, ...moved.map((path) => `A\t${path.replace('app', 'old')}`)]),
    );
    await cps.restore(cp, { seen: [] });
    expect(PATHS.map(read)).toEqual(Object.values(WORDS));
    expect(existsSync(at('old'))).toBe(false);
  });

  // Nothing tells then what quail made.
  it.each([
    ['nothing is in it', init],
    ['a file has an old name', startOver],
  ])('has them asked about, and gets them, when the conversation was opened again and %s', async (_, make) => {
    const { cwd, at, read, cps, cp } = await project();
    await toolCall(cps, () => remove(at));
    await toolCall(cps, () => make(at));
    await cps.settle();
    const later = new Checkpoints(cwd);
    await later.resume(cps.saved);
    const { conflicts, untouched } = await later.planRestore(cp);
    expect({ conflicts, nested: untouched.nested }).toEqual({ conflicts: PATHS, nested: [] });
    await later.restore(cp, { seen: await later.conflicts(cp, conflicts) });
    expect(PATHS.map(read)).toEqual(Object.values(WORDS));
  });

  // The checkpoint of the later turn is the only one that has the edit, and goes with a rewind to the first.
  it('gets back what the owner changed between two turns, or has it asked about', async () => {
    const { at, read, cps, cp: first } = await project();
    await cps.settle();
    writeFileSync(at('app/main.py'), 'the only copy\n');
    const second = (await cps.snapshot('turn', 1))!;
    await toolCall(cps, () => remove(at));
    await toolCall(cps, () => startOver(at));
    await cps.settle();
    expect((await cps.planRestore(first)).conflicts).toContain('app/main.py');
    expect((await cps.planRestore(second)).conflicts).toEqual([]);
    await cps.restore(second, { seen: [] });
    expect(read('app/main.py')).toBe('the only copy\n');
    expect((await cps.planRestore(first)).conflicts).toContain('app/main.py');
  });

  /** That project, with a repository of the owner's in the place of the folder that quail deleted. */
  async function withOwnersFile() {
    const { at, cps, ...rest } = await project();
    await toolCall(cps, () => remove(at));
    await cps.settle();
    init(at);
    for (const name of ['main.py', 'new.py']) writeFileSync(at(`app/${name}`), 'the only copy\n');
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    return { at, cps, file: at('app/main.py'), ...rest };
  }

  it.each(EDITS)("has the owner's file asked about also after %s of quail's changed it", async (_, edit) => {
    const { file, read, cps, cp } = await withOwnersFile();
    expect((await cps.planRestore(cp)).conflicts).toEqual(['app/main.py']);
    await edit(cps, file);
    await cps.settle();
    // And a turn later.
    expect(await cps.snapshot('turn', 2)).toBeDefined();
    await cps.settle();
    const plan = await cps.planRestore(cp);
    expect(plan).toMatchObject({ changed: BACK, conflicts: ['app/main.py'], untouched: { nested: [] } });
    await cps.restore(cp, { keep: plan.conflicts, seen: await cps.conflicts(cp, plan.conflicts) });
    expect(PATHS.map(read)).toEqual(['read me\n', 'the core\n', 'the only copy\nby quail\n']);
    expect(read('app/new.py')).toBe('the only copy\n');
  });

  it.each(EDITS)('has it asked about when %s changed it and a command took the .git away', async (_, edit) => {
    const { at, file, cps, cp } = await withOwnersFile();
    await edit(cps, file);
    await toolCall(cps, () => rmSync(at('app/.git'), { recursive: true }));
    await cps.settle();
    expect((await cps.planRestore(cp)).conflicts).toEqual(expect.arrayContaining(['app/main.py', 'app/new.py']));
  });

  // It is older than the second checkpoint, which has the note, and newer than the one that the rewind goes to.
  it('gets the last copy of a file back with the others', async () => {
    const { at, read, cps, cp } = await project();
    await toolCall(cps, () => {
      remove(at);
      startOver(at);
    });
    await cps.settle();
    writeFileSync(at('app/notes.md'), 'the only copy\n');
    expect(await cps.snapshot('turn', 1)).toBeDefined();
    await toolCall(cps, () => git(at('app'), 'clean', '-fdxq'));
    await toolCall(cps, () => writeFileSync(at('app/main.py'), 'by quail\n'));
    await cps.settle();
    const { conflicts } = await cps.planRestore(cp);
    expect(conflicts).toEqual(['app/notes.md']);
    await cps.restore(cp, { keep: conflicts, seen: await cps.conflicts(cp, conflicts) });
    expect(PATHS.map(read)).toEqual(Object.values(WORDS));
    expect(read('app/notes.md')).toBe('the only copy\n');
  });
});

// git takes such a folder for one until the last of its files is gone, and for a repository from then on.
describe('a folder with a `git init` in it whose files quail takes away', () => {
  const MAIN = 'the owner wrote this\n';
  const UTIL = 'and this\n';

  /** A project with a checkpoint of the folder app, and with a second one from after a `git init` there. */
  async function project() {
    const cwd = realTempDir('planted-emptied');
    const at = (path: string) => join(cwd, path);
    const read = (path: string) => (existsSync(at(path)) ? readFileSync(at(path), 'utf8') : 'none');
    mkdirSync(at('app/lib'), { recursive: true });
    writeFileSync(at('app/main.py'), MAIN);
    writeFileSync(at('app/lib/util.py'), UTIL);
    const cps = new Checkpoints(cwd);
    const first = (await cps.snapshot('turn', 0))!;
    await cps.settle();
    git(at('app'), 'init', '-q');
    const second = (await cps.snapshot('turn', 1))!;
    return { at, read, cps, first, second };
  }

  const FILES = ['app/lib/util.py', 'app/main.py'];
  const BACK = FILES.map((path) => `D\t${path}`);
  type At = (path: string) => string;
  const clean = (at: At) => void git(at('app'), 'clean', '-fdxq');

  it.each<[string, string[], ((at: At) => void)[]]>([
    ['deletes them', [], [clean]],
    [
      'moves them away',
      ['A\tsrc/lib/util.py', 'A\tsrc/main.py'],
      [
        (at) => {
          mkdirSync(at('src'));
          for (const name of ['lib', 'main.py']) renameSync(at(`app/${name}`), at(`src/${name}`));
        },
      ],
    ],
    [
      'deletes them, and then writes another there',
      [],
      [clean, (at) => writeFileSync(at('app/index.ts'), 'by quail\n')],
    ],
    ['deletes them, and then writes one anew', [], [clean, (at) => writeFileSync(at('app/main.py'), 'by quail\n')]],
    [
      'deletes them, and has git ignore the folder',
      ['A\t.gitignore'],
      [clean, (at) => writeFileSync(at('.gitignore'), 'app/\n')],
    ],
  ])('gets them back when quail %s', async (_, made, calls) => {
    for (const to of ['first', 'second'] as const) {
      const { at, read, cps, [to]: cp } = await project();
      for (const call of calls) await toolCall(cps, () => call(at));
      await cps.settle();
      expect(await cps.planRestore(cp)).toMatchObject({
        changed: expect.arrayContaining([...made, ...BACK]),
        conflicts: [],
        untouched: { nested: [] },
      });
      await cps.restore(cp, { seen: [] });
      expect(FILES.map(read)).toEqual([UTIL, MAIN]);
      expect(existsSync(at('src/main.py'))).toBe(false);
      expect(existsSync(at('app/.git/HEAD'))).toBe(true);
    }
  });

  // No checkpoint has a copy of what is made there after that.
  it("has a new file of the owner's asked about before the old one takes its place", async () => {
    const { at, read, cps, second } = await project();
    await toolCall(cps, () => clean(at));
    writeFileSync(at('app/main.py'), 'the only copy\n');
    await toolCall(cps, () => writeFileSync(at('top.txt'), 'by quail\n'));
    await cps.settle();
    const { conflicts } = await cps.planRestore(second);
    expect(conflicts).toEqual(['app/main.py']);
    await cps.restore(second, { keep: conflicts });
    expect(FILES.map(read)).toEqual([UTIL, 'the only copy\n']);
  });

  it.each(EDITS)("has it asked about also after %s of quail's changed it", async (_, edit) => {
    const { at, cps, second } = await project();
    await toolCall(cps, () => clean(at));
    writeFileSync(at('app/main.py'), 'the only copy\n');
    await edit(cps, at('app/main.py'));
    await cps.settle();
    expect((await cps.planRestore(second)).conflicts).toEqual(['app/main.py']);
  });

  // Nothing of the owner's is in there: the folder is as much quail's as the files it deleted.
  it('gets them back when quail deletes the folder and makes a repository in its place', async () => {
    const { at, read, cps, first } = await project();
    await toolCall(cps, () => rmSync(at('app'), { recursive: true }));
    await toolCall(cps, () => {
      mkdirSync(at('app'));
      git(at('app'), 'init', '-q');
    });
    await cps.settle();
    expect(await cps.planRestore(first)).toMatchObject({ changed: BACK, conflicts: [], untouched: { nested: [] } });
    await cps.restore(first, { seen: [] });
    expect(FILES.map(read)).toEqual([UTIL, MAIN]);
  });

  it("gets them back when it has a commit and a file of the owner's, and quail has git ignore it", async () => {
    const { at, read, cps, first } = await project();
    await cps.settle();
    writeFileSync(at('app/.gitignore'), '.env\n');
    writeFileSync(at('app/.env'), 'the only copy\n');
    git(at('app'), 'add', '.');
    git(at('app'), 'commit', '-q', '-m', 'first');
    expect(await cps.snapshot('turn', 2)).toBeDefined();
    await toolCall(cps, () => {
      for (const name of ['lib', 'main.py', '.gitignore']) rmSync(at(`app/${name}`), { recursive: true });
      writeFileSync(at('.gitignore'), 'app/\n');
    });
    await cps.settle();
    expect(await cps.planRestore(first)).toMatchObject({
      changed: ['A\t.gitignore', ...BACK],
      untouched: { nested: [] },
    });
    await cps.restore(first);
    expect([...FILES, 'app/.env'].map(read)).toEqual([UTIL, MAIN, 'the only copy\n']);
  });

  // A file that a checkpoint holds goes in the place of no repository, also not of one that is older than it.
  it('is left alone when an older one is moved to where a checkpoint has a file', async () => {
    const cwd = realTempDir('planted-moved-in');
    const older = join(realTempDir('planted-moved-in-from'), 'work');
    mkdirSync(older);
    git(older, 'init', '-q');
    writeFileSync(join(older, 'mine.txt'), 'the only copy\n');
    writeFileSync(join(cwd, 'p'), 'a file\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await toolCall(cps, () => rmSync(join(cwd, 'p')));
    await cps.settle();
    renameSync(older, join(cwd, 'p'));
    expect(await cps.planRestore(cp)).toMatchObject({ changed: [], conflicts: [], untouched: { nested: ['p'] } });
    await cps.restore(cp);
    expect(readFileSync(join(cwd, 'p', 'mine.txt'), 'utf8')).toBe('the only copy\n');
  });

  it('gets the last copy of a file back that the owner made there', async () => {
    const { at, read, cps, first } = await project();
    await cps.settle();
    writeFileSync(at('app/notes.md'), 'the only copy\n');
    expect(await cps.snapshot('turn', 2)).toBeDefined();
    await toolCall(cps, () => clean(at));
    await cps.settle();
    const { conflicts } = await cps.planRestore(first);
    expect(conflicts).toEqual(['app/notes.md']);
    await cps.restore(first, { keep: conflicts });
    expect(FILES.map(read)).toEqual([UTIL, MAIN]);
    expect(read('app/notes.md')).toBe('the only copy\n');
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

  it.runIf(canStartSandbox)('gets no program started from a store that a command wrote to', async () => {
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
describe.runIf(canStartSandbox)('a command in the sandbox that makes a repository', () => {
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
