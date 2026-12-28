import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Checkpoint, Checkpoints } from '../src/git/checkpoints';
import { canSandbox, spawnSandboxed } from '../src/sandbox';
import { sweepCheckpoints } from '../src/telemetry/housekeeping';
import { realTempDir, tempDir } from './helpers';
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
    const bin = tempDir('planted-bin');
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const script = `#!/bin/sh\nmv '${own}-away' '${own}'\n'${real}' "$@"\ncode=$?\nmv '${own}' '${own}-away'\nexit $code\n`;
    writeFileSync(join(bin, 'git'), script);
    chmodSync(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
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

const storeOf = (cps: Checkpoints) => (cps as unknown as { gitDir: string }).gitDir;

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
