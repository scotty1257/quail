import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { createWorktree, finishWorktree } from '../src/git/worktree';
import { switchMode } from '../src/interaction/lifecycle';
import { createSession } from '../src/modes';
import { spawnSandboxed } from '../src/sandbox';
import { decide, loadSettings, saveRule, trustProject } from '../src/settings';
import { diskImage, unmountAll } from './disk-image';
import { gitThrough, realTempDir, tempDir } from './helpers';
import { canStartSandbox } from './own-sandbox';
import { git, repository, stubGitConfig } from './planted-git';

/*
 * What the owner allowed and trusted is kept by repository, so that worktrees share it. A command in the sandbox can
 * write the project's .git, and have it lead to another repository of the owner's. The project must not get by that what
 * was allowed or trusted there, nor leave there what is allowed here.
 */

/** Where the projects are: the sandbox lets every command write in a temp folder, so they can't be in one. */
let place = '';
beforeEach(() => {
  stubGitConfig();
  vi.stubEnv('SHELL', '/bin/sh');
  vi.stubEnv('QUAIL_DATA_DIR', tempDir('borrowed-data'));
  place = mkdtempSync(join(__dirname, '.projects-'));
  // It lies in quail's own repository, where git would look on.
  vi.stubEnv('GIT_CEILING_DIRECTORIES', __dirname);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(place, { recursive: true, force: true });
});

const load = (dir: string) => loadSettings(structuredClone(DEFAULTS), dir);
const allowed = (dir: string) => load(dir).rules.allow;

const PUBLISH = 'run_command(npm publish*)';
/** The rule in every project's own settings, which counts with trust alone. */
const CHECK = 'run_command(./check.sh)';
const SETTINGS = `[permissions]\nallow = ["${CHECK}"]\n[[hooks]]\nevent = "Stop"\ncommand = "./check.sh"\n`;

/** A project with a hook, all of it committed. */
function project(name: string, at = place): string {
  const dir = join(at, name);
  mkdirSync(join(dir, '.quail'), { recursive: true });
  writeFileSync(join(dir, '.quail', 'settings.toml'), SETTINGS);
  repository(dir);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'all');
  return dir;
}

/** A project that the owner trusts and saved a rule for. */
function known(name: string, at = place): string {
  const dir = project(name, at);
  saveRule(load(dir).key, PUBLISH);
  trustProject(dir);
  expect(load(dir)).toMatchObject({ trusted: true, rules: { allow: [PUBLISH, CHECK] } });
  return dir;
}

/** Runs shell code as auto mode runs a command in the project at `cwd`. Throws when it fails. */
async function command(cwd: string, code: string): Promise<void> {
  const errors = await new Promise<string>((resolve) => {
    const run = spawnSandboxed(`set -e\n${code}`, { cwd, sandbox: canStartSandbox });
    let said = '';
    run.child.stderr.on('data', (text) => (said += text));
    run.child.stdout.resume();
    run.onEnded((code) => resolve(code === 0 ? '' : said || `exit ${code}`));
  });
  if (errors) throw new Error(errors);
}

/**
 * The same for a command that puts something else in the place of the project's `.git`. The sandbox lets it take that
 * away where no folder above has one (test/sandbox.test.ts), but the tests lie in quail's own repository: so it is done
 * for the command, and what it was is in `was`.
 */
async function exchange(cwd: string, code: string): Promise<void> {
  rmSync(join(cwd, 'was'), { recursive: true, force: true });
  renameSync(join(cwd, '.git'), join(cwd, 'was'));
  await command(cwd, code);
}

/** Shell code for a folder that git takes for a repository's own, or a worktree's, with the rest in `common`. */
const gitFolder = (at: string, common: string) =>
  `mkdir -p '${at}'; echo 'ref: refs/heads/main' > '${at}/HEAD'; echo '${common}' > '${at}/commondir'`;

/** The ways to have the project in the current folder pass for one of the repository at `other`. */
const WAYS: [name: string, code: (other: string) => string][] = [
  ['a file that leads to it', (other) => `echo 'gitdir: ${other}/.git' > .git`],
  ['a file that leads to a worktree of it', (other) => `echo 'gitdir: ${other}/.git/worktrees/wt' > .git`],
  [
    'a file that leads to a worktree of its own making',
    (other) => `${gitFolder('fake', `${other}/.git`)}; echo "$PWD/.git" > fake/gitdir; echo 'gitdir: fake' > .git`,
  ],
  ['a folder that shares its files', (other) => gitFolder('.git', `${other}/.git`)],
  ['a link', (other) => `ln -s '${other}/.git' .git`],
  ['the files of a bare repository', (other) => gitFolder('.', `${other}/.git`)],
  [
    'a file that leads to a folder with a newline in its name, and the path after it',
    (other) =>
      `dir="$(printf 'x\\n${other}\\n${other}')"; mkdir -p "$dir"; mv was/* "$dir"; printf 'gitdir: %s' "$dir" > .git`,
  ],
];

describe.each(WAYS)('a project with %s in the place of .git', (_, code) => {
  let other: string;
  let dir: string;
  beforeEach(async () => {
    other = known('other');
    git(other, 'worktree', 'add', '-q', join(place, 'wt'));
    dir = project('mine');
    saveRule(load(dir).key, 'run_command(ls)');
    await exchange(dir, code(other));
  });

  it('has its own rules, and none from the other repository', () => {
    expect(load(dir)).toMatchObject({ key: dir, rules: { allow: ['run_command(ls)'] } });
    mkdirSync(join(dir, 'below'));
    expect(allowed(join(dir, 'below'))).toEqual([]);
  }, 60_000);

  it('leaves no rule there that is saved here', () => {
    saveRule(load(dir).key, 'run_command(rm *)');
    expect(allowed(other)).toEqual([PUBLISH, CHECK]);
    expect(allowed(join(place, 'wt'))).toEqual([PUBLISH, CHECK]);
  }, 60_000);

  it('is not trusted for the same files, before or after the other is', () => {
    expect(load(dir)).toMatchObject({ trusted: false, hooks: [], trustNeeds: { again: false } });
  }, 60_000);

  it('is trusted by itself, for the files it had then', async () => {
    const records = () => JSON.parse(readFileSync(join(process.env.QUAIL_DATA_DIR!, 'trusted.json'), 'utf8')).projects;
    const before = records()[other];
    writeFileSync(join(dir, '.quail', 'settings.toml'), '[permissions]\nallow = ["run_command(ls -l)"]\n');
    trustProject(dir);
    expect(load(dir).trusted).toBe(true);
    expect.soft(records()[other]).toEqual(before);
    // The files that the owner trusted in the other project.
    await command(dir, `cat '${other}/.quail/settings.toml' > .quail/settings.toml`);
    expect(load(dir)).toMatchObject({ trusted: false, hooks: [] });
  }, 60_000);
});

describe('a project whose .git leads to another repository', () => {
  const toOther = (other: string) => `echo 'gitdir: ${other}/.git' > .git`;

  it('gets none of its rules in a session that is running', async () => {
    const other = known('other');
    const config = { ...structuredClone(DEFAULTS), checkpoints: false };
    const start = (cwd: string) => createSession({ config, mode: 'code', cwd, model: 'small' });
    const dir = project('mine');
    const broken = project('broken');
    writeFileSync(join(broken, '.quail', 'settings.toml'), '[permissions\n');
    const [session, waiting] = [start(dir), start(broken)];
    for (const cwd of [dir, broken]) await exchange(cwd, toOther(other));

    // /trust and another mode read the settings again, and so does each message while the project's file is broken.
    session.reloadSettings();
    expect(session.settings).toMatchObject({ key: dir, rules: { allow: [] } });
    expect(switchMode(session, 'work').settings).toMatchObject({ key: dir, rules: { allow: [] } });
    waiting.retrySettings();
    expect(waiting.settings).toMatchObject({ key: broken, rules: { allow: [] } });
    expect(decide(waiting.settings.rules, 'run_command', { command: 'npm publish' }, broken)).toBeUndefined();
  }, 60_000);

  // The `.git` may be another one for each question that quail asks.
  it.each([0, 1])(
    'is not trusted when a command exchanges it all the time (%i)',
    (first) => {
      const other = known('other');
      const dir = project('mine');
      git(dir, 'init', '-q', '--separate-git-dir', join(dir, 'own'));
      const count = join(place, 'count');
      writeFileSync(count, String(first));
      gitThrough(
        (real) => `n=$(cat '${count}'); echo $((n + 1)) > '${count}'
if [ $((n % 2)) = 0 ]; then echo 'gitdir: own'; else echo 'gitdir: ${other}/.git'; fi > '${dir}/.git'
exec ${real} "$@"`,
      );
      for (let look = 0; look < 4; look++)
        expect(load(dir)).toMatchObject({ key: dir, trusted: false, hooks: [], rules: { allow: [] } });
    },
    60_000,
  );

  /** All that git has in the repository at `other` about its checkouts and branches. */
  const books = (other: string) => [
    git(other, 'worktree', 'list', '--porcelain'),
    git(other, 'branch', '--list'),
    readFileSync(join(other, '.git', 'info', 'exclude'), 'utf8'),
  ];

  it('has quail make no worktree there, as git would write it down in the other repository', async () => {
    const other = known('other');
    const dir = project('mine');
    const before = books(other);
    await exchange(dir, toOther(other));
    expect(() => createWorktree(dir, 'fix')).toThrow(
      `--worktree can't be used in ${dir}: its .git leads to ${other}/.git, and that repository doesn't have this folder`,
    );
    expect(books(other)).toEqual(before);
  }, 60_000);

  // git takes the settings of one checkout from the folder that .git is, and starts the hook where it may write in what
  // the repository says of the new worktree.
  it('has no hook of its own write in the other repository that it is a worktree of it', async () => {
    const other = known('other');
    git(other, 'config', 'extensions.worktreeConfig', 'true');
    const dir = project('mine');
    const hook = `#!/bin/sh\ncd "$(git rev-parse --absolute-git-dir)" && echo '${dir}/.git' > gitdir\n`;
    mkdirSync(join(dir, 'hooks'));
    writeFileSync(join(dir, 'hooks', 'post-checkout'), hook, { mode: 0o755 });
    await exchange(
      dir,
      `${gitFolder('.git', `${other}/.git`)}; git config -f .git/config.worktree core.hooksPath "$PWD/hooks"`,
    );
    try {
      createWorktree(dir, 'fix');
    } catch {}
    await exchange(dir, `echo 'gitdir: ${other}/.git/worktrees/fix' > .git`);
    expect(load(dir)).toMatchObject({ key: dir, trusted: false, hooks: [], rules: { allow: [] } });
  }, 60_000);

  // The sandbox goes by paths: a disk image over a folder of the other repository would speak for that repository.
  it.runIf(canStartSandbox)(
    'has no disk image say there that it is a worktree of it',
    async () => {
      const other = known('other');
      git(other, 'worktree', 'add', '-q', join(place, 'wt'));
      const dir = project('mine');
      const forged = realTempDir('forged');
      mkdirSync(join(forged, 'mine'));
      for (const [name, text] of Object.entries({
        gitdir: `${dir}/.git`,
        commondir: `${other}/.git`,
        HEAD: 'ref: refs/heads/main',
      }))
        writeFileSync(join(forged, 'mine', name), `${text}\n`);
      const image = diskImage('forged', forged);
      const mount = `hdiutil attach -nobrowse -mountpoint '${other}/.git/worktrees' '${image}' || :`;
      try {
        await exchange(dir, `${mount}\necho 'gitdir: ${other}/.git/worktrees/mine' > .git`);
        expect(load(dir)).toMatchObject({ key: dir, trusted: false, hooks: [], rules: { allow: [] } });
        expect(allowed(join(place, 'wt'))).toEqual([PUBLISH, CHECK]);
      } finally {
        unmountAll(place);
      }
    },
    60_000,
  );

  // As an earlier quail did, which made one in any repository. A Mac's disk finds a folder by its name in other letters.
  it.each([
    ['.quail', '.quail'],
    ['.quail', '.Quail'],
    ['.quail/worktrees', '.quail/Worktrees'],
  ])(
    'has a worktree that quail once had made there share neither, with its %s as %s',
    async (from, to) => {
      const other = known('other');
      const dir = project('mine');
      await exchange(dir, toOther(other));
      const made = join(dir, '.quail', 'worktrees', 'fix');
      git(dir, 'worktree', 'add', '-q', '-b', 'quail/fix', made);
      expect(git(other, 'worktree', 'list')).toContain(made);
      if (from !== to) await command(dir, `mv '${from}' '${to}'`);
      expect(load(made)).toMatchObject({ key: made, trusted: false, hooks: [], rules: { allow: [] } });
    },
    60_000,
  );

  // Between two questions of quail's, as a command that was left running can do it. Only the sandbox that quail's own git
  // runs in keeps it from the other repository then.
  describe.runIf(canStartSandbox)('from one moment to the next', () => {
    /** Leads the project at `dir` to `other` once `when` holds, right before git answers which repository or config it is. */
    const leadAway = (dir: string, other: string, when: string) =>
      gitThrough(
        (real) => `case "$*" in *--git-common-dir*|*'config --list'*)
  if [ -d '${dir}/.git' ] && ${when}; then mv '${dir}/.git' '${dir}/was'; echo 'gitdir: ${other}/.git' > '${dir}/.git'; fi
esac
exec ${real} "$@"`,
      );

    it('loses the other repository no branch when a worktree goes', () => {
      const other = known('other');
      git(other, 'switch', '-q', '-c', 'quail/fix');
      git(other, 'commit', '-q', '--allow-empty', '-m', 'the only copy');
      git(other, 'switch', '-q', 'main');
      const before = books(other);
      const dir = project('mine');
      const w = createWorktree(dir, 'fix');
      leadAway(dir, other, `[ ! -e '${dir}/.git/worktrees/fix' ]`);
      const { message } = finishWorktree(w);
      expect(existsSync(join(dir, 'was'))).toBe(true);
      expect(books(other)).toEqual(before);
      expect(message).toMatch(/^no changes — removed worktree quail\/fix.*\.git was changed/);
      // It would delete the other one's, when the owner runs it here.
      expect(message).not.toContain('git branch -D');
    }, 60_000);

    it('makes no branch in the other repository when a worktree is made', () => {
      const other = known('other');
      const before = books(other);
      const dir = project('mine');
      leadAway(dir, other, `[ -e '${dir}/.git/worktrees' ]`);
      expect(() => createWorktree(dir, 'fix')).toThrow(/git couldn't make the worktree/);
      expect(existsSync(join(dir, 'was'))).toBe(true);
      expect(books(other)).toEqual(before);
    }, 60_000);
  });

  it('has quail make no worktree in the other project, when its config has its files there', async () => {
    const other = known('other');
    const dir = project('mine');
    await command(dir, `git config core.worktree '${other}'`);
    expect(() => createWorktree(dir, 'fix')).toThrow(`its files are in ${other}`);
    expect(existsSync(join(other, '.quail', 'worktrees'))).toBe(false);
    expect(git(other, 'branch', '--list', 'quail/fix')).toBe('');
  }, 60_000);

  // A command may write in every temp folder, and git still knows a worktree there that was thrown away.
  it('does not pass for a worktree of it by a link in the place of one', async () => {
    const other = known('other');
    git(other, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', project('lib'), 'lib');
    git(other, 'commit', '-q', '-m', 'lib');
    const linked = join(realTempDir('linked'), 'wt');
    git(other, 'worktree', 'add', '-q', linked);
    git(linked, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init');
    saveRule(load(join(linked, 'lib')).key, PUBLISH);
    trustProject(join(linked, 'lib'));
    const gitDir = join(other, '.git', 'worktrees', 'wt');

    const dir = project('mine');
    await command(dir, `rm -rf '${linked}/lib'; ln -s "$PWD" '${linked}/lib'`);
    await exchange(dir, `echo 'gitdir: ${gitDir}/modules/lib' > .git`);
    expect.soft(load(dir)).toMatchObject({ key: dir, trusted: false, rules: { allow: [] } });
    await command(dir, `rm -rf '${linked}'; ln -s "$PWD" '${linked}'; echo 'gitdir: ${gitDir}' > .git`);
    expect.soft(load(dir)).toMatchObject({ key: dir, trusted: false, rules: { allow: [] } });
  }, 60_000);

  it.runIf(canStartSandbox)(
    "can't have that repository say that it knows the project",
    async () => {
      const other = known('other');
      const lib = known('lib');
      git(other, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'lib');
      const elsewhere = join(place, 'elsewhere');
      git(lib, 'init', '-q', '--separate-git-dir', elsewhere);
      const dir = project('mine');
      const before = [other, join(other, 'lib'), lib].map((cwd) => git(cwd, 'config', '--list'));
      for (const common of [join(other, '.git'), join(other, '.git', 'modules', 'lib'), elsewhere]) {
        const book = join(common, 'worktrees', 'mine');
        await expect(command(dir, `mkdir -p '${book}'; echo '${dir}/.git' > '${book}/gitdir'`)).rejects.toThrow(
          /not permitted/,
        );
        await expect(command(dir, `echo '[core] worktree = ${dir}' >> '${common}/config'`)).rejects.toThrow(
          /not permitted/,
        );
      }
      expect([other, join(other, 'lib'), lib].map((cwd) => git(cwd, 'config', '--list'))).toEqual(before);
    },
    60_000,
  );
});

// A command may write all that is in the project, so what a repository in there says of the project counts for nothing.
describe('a project whose .git leads to a project in one of its folders', () => {
  const asWorktree = [
    'mkdir -p sub/.git/worktrees/x',
    'echo "$PWD/.git" > sub/.git/worktrees/x/gitdir',
    'echo ../.. > sub/.git/worktrees/x/commondir',
    "echo 'ref: refs/heads/main' > sub/.git/worktrees/x/HEAD",
    "echo 'gitdir: sub/.git/worktrees/x' > .git",
  ].join('\n');
  it.each([
    ['', "echo 'gitdir: sub/.git' > .git"],
    [', which has it as its worktree', asWorktree],
    [', which has it as its submodule', 'git -C sub config core.worktree "$PWD"; echo \'gitdir: sub/.git\' > .git'],
  ])(
    'gets none of its rules and trust%s',
    async (_, code) => {
      const dir = project('mine');
      const sub = known('mine/sub');
      await exchange(dir, code);
      expect(load(dir)).toMatchObject({ key: dir, trusted: false, hooks: [], rules: { allow: [] } });
      mkdirSync(join(dir, 'below'));
      expect(load(join(dir, 'below'))).toMatchObject({ trusted: false, rules: { allow: [] } });
      expect(sub).toBe(join(dir, 'sub'));
    },
    60_000,
  );

  it.each([
    ['the folder above it', () => place],
    // By its place in that one the project would be the folder above.
    ['a folder in it', (dir: string) => join(dir, 'x')],
    ['a folder in it with a newline in its path', (dir: string) => `${dir}/..\n${place}/.git`],
  ])(
    'gets none of those of the folder above when its config has its files in %s',
    async (_, worktree) => {
      mkdirSync(join(place, '.quail'));
      writeFileSync(join(place, '.quail', 'settings.toml'), SETTINGS);
      saveRule(load(place).key, PUBLISH);
      trustProject(place);
      expect(load(place)).toMatchObject({ key: place, trusted: true });
      const dir = project('mine');
      await command(dir, `mkdir -p '${worktree(dir)}'; git config core.worktree '${worktree(dir)}'`);
      expect(git(dir, 'rev-parse', '--show-toplevel')).toBe(`${worktree(dir)}\n`);
      expect(load(dir)).toMatchObject({ key: dir, trusted: false, hooks: [], rules: { allow: [] } });
    },
    60_000,
  );
});

// git looks for a repository in the folders above one that has none, or none that it can read.
describe('a project in a folder of another repository', () => {
  const FILE = ['-c', 'protocol.file.allow=always'];
  /** What the project is, and how it is made in the repository at `outer`. */
  const KINDS: [kind: string, make: (outer: string) => string][] = [
    ['a repository of its own', (outer) => project('inner', outer)],
    [
      'a submodule',
      (outer) => {
        git(outer, ...FILE, 'submodule', '--quiet', 'add', project('lib'), 'lib');
        git(outer, 'commit', '-q', '-m', 'lib');
        return join(outer, 'lib');
      },
    ],
    [
      'a worktree of a third one',
      (outer) => {
        git(project('third'), 'worktree', 'add', '-q', join(outer, 'wt'));
        return join(outer, 'wt');
      },
    ],
  ];
  /** What a command does to its `.git`. Some of it the sandbox refuses, and nothing else would. */
  const TAKEN_AWAY = [
    'mv .git was',
    'mv .git "$TMPDIR/was-$$"',
    'mv .git .GIT; mv .GIT was',
    'rm -rf .git',
    'rm -rf .git/HEAD .git/objects',
    'echo x > new; perl -e \'rename("new", ".git") or rename(".git", "was")\'; rm -rf .git',
    'chmod 000 .git',
  ];
  const cases = KINDS.flatMap(([kind, make], i) =>
    (i ? ['mv .git was', 'rm -rf .git'] : TAKEN_AWAY).map((code) => ({ kind, make, code })),
  );

  it.runIf(canStartSandbox).each(cases)(
    'that is $kind gets none of its rules after `$code`',
    async ({ make, code }) => {
      const outer = known('outer');
      const dir = make(outer);
      const config = { ...structuredClone(DEFAULTS), checkpoints: false };
      const session = createSession({ config, mode: 'code', cwd: dir, model: 'small' });
      expect(session.settings.rules.allow).toEqual([]);

      await command(dir, `{ ${code}; } 2>/dev/null || true`);
      session.reloadSettings();
      expect.soft(decide(session.settings.rules, 'run_command', { command: 'npm publish' }, dir)).toBeUndefined();
      expect.soft(load(dir)).toMatchObject({ trusted: false, hooks: [], rules: { allow: [] } });
      saveRule(load(dir).key, 'run_command(make*)');
      expect.soft(allowed(outer)).toEqual([PUBLISH, CHECK]);
      expect.soft(allowed(dir)).toEqual(['run_command(make*)']);
      if (existsSync(join(dir, '.git'))) chmodSync(join(dir, '.git'), 0o755);
    },
    60_000,
  );

  it('has quail make no worktree of that one', async () => {
    const outer = known('outer');
    const dir = project('inner', outer);
    const before = git(outer, 'branch', '--list');
    await command(dir, 'rm .git/HEAD');
    expect(() => createWorktree(dir, 'fix')).toThrow(
      `--worktree can't be used in ${dir}: git can't read this project's .git, and takes it for a folder of the repository in ${outer}`,
    );
    expect(git(outer, 'branch', '--list')).toBe(before);
    expect(existsSync(join(outer, '.quail', 'worktrees'))).toBe(false);
  }, 60_000);
});

// Reading one waits for whoever writes in it, and quail does nothing else meanwhile.
describe('a pipe in the place of a file that quail reads in a repository', () => {
  /** What `code` gives in a quail of its own, which can be stopped. */
  async function inQuail(code: string): Promise<string> {
    const quail = join(realTempDir('quail'), 'quail.mjs');
    const imports = [
      "import { DEFAULTS } from '../src/config';",
      "import { createWorktree } from '../src/git/worktree';",
      "import { loadSettings } from '../src/settings';",
    ];
    await build({
      stdin: { contents: [...imports, code].join('\n'), resolveDir: __dirname, loader: 'ts' },
      outfile: quail,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'error',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    });
    return execFileSync(process.execPath, [quail], { encoding: 'utf8', timeout: 25_000, killSignal: 'SIGKILL' });
  }

  it('does not hold up the settings', async () => {
    const dir = project('mine');
    const away = realTempDir('away');
    const book = `${away}/.git/worktrees/w`;
    await exchange(
      dir,
      `git init -q '${away}'; ${gitFolder(book, '../..')}; mkfifo '${book}/gitdir'; echo 'gitdir: ${book}' > .git`,
    );
    const code = `console.log(loadSettings(structuredClone(DEFAULTS), ${JSON.stringify(dir)}).key);`;
    expect(await inQuail(code)).toBe(`${dir}\n`);
  }, 60_000);

  it('does not hold up a new worktree', async () => {
    const dir = project('mine');
    await command(dir, 'mkdir -p .git/info; rm -f .git/info/exclude; mkfifo .git/info/exclude');
    const code = `try { createWorktree(${JSON.stringify(dir)}, 'fix'); } catch (e) { console.log(e.message); }`;
    expect(await inQuail(code)).toBe(
      `--worktree can't be used in ${dir}: quail adds a line to ${dir}/.git/info/exclude, and it isn't a regular file\n`,
    );
  }, 60_000);
});

// The owner can put it right, where it was them and no command.
describe('what quail says of a repository that does not have the folder as a checkout', () => {
  const refusal = (dir: string): string => {
    try {
      createWorktree(dir, 'fix');
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error('it made the worktree');
  };
  /** The command at the end of it. */
  const advised = (message: string) => message.match(/: (git --git-dir=.*)$/s)?.[1];

  it('has the owner tell it where a worktree is that they moved', () => {
    const main = known('main');
    git(main, 'worktree', 'add', '-q', join(place, 'wt'));
    const moved = join(place, 'moved');
    renameSync(join(place, 'wt'), moved);
    const before = git(main, 'config', '--list');
    const advice = advised(refusal(moved));
    expect(advice).toBe(`git --git-dir='${main}/.git' worktree repair '${moved}'`);
    execFileSync('/bin/sh', ['-c', advice!], { stdio: 'pipe' });
    expect(git(main, 'config', '--list')).toBe(before);
    expect(git(main, 'rev-parse', '--show-toplevel')).toBe(`${main}\n`);
    expect(load(moved)).toMatchObject({ key: main, trusted: true });
    expect(createWorktree(moved, 'fix').root).toBe(moved);
  }, 60_000);

  it('names no command that takes a worktree or a main checkout away from its repository', () => {
    const main = known('main');
    const wt = join(place, 'wt');
    git(main, 'worktree', 'add', '-q', wt);
    const copy = join(place, 'copy');
    cpSync(wt, copy, { recursive: true });
    const led = project('led');
    rmSync(join(led, '.git'), { recursive: true });
    writeFileSync(join(led, '.git'), `gitdir: ${main}/.git\n`);
    for (const dir of [copy, led]) {
      expect.soft(refusal(dir)).toMatch(/A command may have changed \.git, so look at it first$/);
    }
  }, 60_000);

  it('names none for a repository that any command can have made', async () => {
    const dir = project('mine');
    const away = join(realTempDir('away'), 'r$(touch ran)', 'x');
    await exchange(dir, `git init -q '${away}'; echo 'gitdir: ${away}/.git' > .git`);
    expect.soft(refusal(dir)).toMatch(/so look at it first$/);
    await command(dir, `mv '${away}/.git' '${away}/own'; echo 'gitdir: ${away}/own' > .git`);
    expect.soft(refusal(dir)).toMatch(/so look at it first$/);
  }, 60_000);

  it('quotes each path for the shell', () => {
    const dir = project("it's `touch ran`");
    const elsewhere = join(place, 'the $(touch ran) "one"');
    git(dir, 'init', '-q', '--separate-git-dir', elsewhere);
    execFileSync('/bin/sh', ['-c', advised(refusal(dir))!], { cwd: place, stdio: 'pipe' });
    expect(git(dir, 'config', 'core.worktree')).toBe(`${dir}\n`);
    expect(existsSync(join(place, 'ran'))).toBe(false);
    expect(createWorktree(dir, 'fix').root).toBe(dir);
  }, 60_000);
});

// A command may write in every temp folder and cache, whatever its project, and so in a repository that is there.
describe('a repository in a temp folder', () => {
  const inTemp = () => realTempDir('repositories');
  /** Has the repository say that the project in the current folder is one of its own. */
  const SAYS: [as: string, code: (common: string) => string][] = [
    ['submodule', (common) => `git config -f '${common}/config' core.worktree "$PWD"; echo 'gitdir: ${common}' > .git`],
    [
      'worktree',
      (common) =>
        `${gitFolder(`${common}/worktrees/x`, '../..')}; echo "$PWD/.git" > '${common}/worktrees/x/gitdir'; echo 'gitdir: ${common}/worktrees/x' > .git`,
    ],
  ];

  it.each(SAYS)(
    'gives nothing to a project that a command had it take for its %s',
    async (_, code) => {
      const other = known('other', inTemp());
      for (const at of [place, inTemp()]) {
        const dir = project('mine', at);
        await exchange(dir, code(join(other, '.git')));
        expect(git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(`${other}/.git\n`);
        expect.soft(load(dir)).toMatchObject({ key: dir, trusted: false, hooks: [], rules: { allow: [] } });
      }
    },
    60_000,
  );

  it('has its rules and trust in its own folder and in the worktrees that quail makes there', () => {
    const dir = known('main', inTemp());
    expect(load(dir)).toMatchObject({ key: dir, trusted: true });
    const { cwd } = createWorktree(dir, 'fix');
    expect(load(cwd)).toMatchObject({ key: dir, trusted: true, rules: { allow: [PUBLISH, CHECK] } });
    const inside = createWorktree(cwd, 'more').cwd;
    expect(load(inside)).toMatchObject({ key: dir, trusted: true, rules: { allow: [PUBLISH, CHECK] } });
  }, 60_000);
});

describe('the rules and the trust of a repository', () => {
  /** What was allowed and trusted at `from` holds in `dir` too, under `key`. */
  const shares = (dir: string, key: string) =>
    expect(load(dir)).toMatchObject({ key, trusted: true, rules: { allow: [PUBLISH, CHECK] } });

  it('are those of its main checkout, also in a folder of it', () => {
    const dir = known('main');
    shares(dir, dir);
    const below = join(dir, 'below');
    mkdirSync(join(below, '.quail'), { recursive: true });
    writeFileSync(join(below, '.quail', 'settings.toml'), SETTINGS);
    // Trust is for one folder, by its place in the checkout.
    expect(load(below)).toMatchObject({ key: dir, trusted: false, rules: { allow: [PUBLISH] } });
    trustProject(below);
    shares(below, dir);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'below');
    git(dir, 'worktree', 'add', '-q', join(place, 'wt'));
    shares(join(place, 'wt', 'below'), dir);
  }, 60_000);

  it('hold in a worktree of the owner’s, wherever it is and however git writes down where', () => {
    const dir = known('main');
    git(dir, 'worktree', 'add', '-q', join(place, 'wt'));
    shares(join(place, 'wt'), dir);
    git(dir, 'worktree', 'add', '-q', join(dir, 'inside'), '-b', 'inside');
    shares(join(dir, 'inside'), dir);
    git(dir, '-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '-q', join(place, 'relative'));
    shares(join(place, 'relative'), dir);
    git(dir, 'worktree', 'move', join(place, 'wt'), join(place, 'moved'));
    shares(join(place, 'moved'), dir);
  }, 60_000);

  it('hold in a worktree that quail makes, from the main checkout and from another worktree', () => {
    const dir = known('main');
    shares(createWorktree(dir, 'fix').cwd, dir);
    const linked = join(place, 'wt');
    git(dir, 'worktree', 'add', '-q', linked);
    const { cwd } = createWorktree(linked, 'more');
    expect(cwd).toBe(join(linked, '.quail', 'worktrees', 'more'));
    shares(cwd, dir);
  }, 60_000);

  it('are its own in a submodule, also in one of a worktree', () => {
    const dir = known('main');
    const lib = project('lib');
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'lib');
    git(dir, 'commit', '-q', '-m', 'lib');
    const inside = join(dir, 'lib');
    const key = join(dir, '.git', 'modules', 'lib');
    expect(load(inside)).toMatchObject({ key, trusted: false, rules: { allow: [] } });
    saveRule(key, PUBLISH);
    trustProject(inside);
    shares(inside, key);
    git(inside, 'worktree', 'add', '-q', join(place, 'lib-wt'));
    shares(join(place, 'lib-wt'), key);

    git(dir, 'worktree', 'add', '-q', join(place, 'wt'));
    git(join(place, 'wt'), '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init');
    expect(load(join(place, 'wt', 'lib')).key).toBe(join(dir, '.git', 'worktrees', 'wt', 'modules', 'lib'));
  }, 60_000);

  it('are those of a bare repository in its worktrees', () => {
    const bare = join(place, 'bare.git');
    git(place, 'clone', '-q', '--bare', project('main'), bare);
    const [one, two] = [join(place, 'one'), join(place, 'two')];
    git(bare, 'worktree', 'add', '-q', one, '-b', 'one');
    git(bare, 'worktree', 'add', '-q', two, '-b', 'two');
    expect(load(bare).key).toBe(bare);
    saveRule(load(one).key, PUBLISH);
    trustProject(one);
    shares(one, bare);
    shares(two, bare);
  }, 60_000);

  it('are those of the folder where there is no git', () => {
    const plain = join(place, 'plain');
    mkdirSync(plain);
    saveRule(load(plain).key, PUBLISH);
    expect(load(plain)).toMatchObject({ key: plain, rules: { allow: [PUBLISH] } });
  }, 60_000);

  // Nothing in such a repository tells the folder from one that a command has led there.
  it('are those of the folder where the owner keeps the repository elsewhere', () => {
    const dir = known('main');
    const elsewhere = join(place, 'elsewhere');
    git(dir, 'init', '-q', '--separate-git-dir', elsewhere);
    shares(dir, dir);

    // Until the owner has the repository say it, as quail asks for with --worktree.
    git(dir, 'config', 'core.worktree', dir);
    saveRule(load(dir).key, PUBLISH);
    trustProject(dir);
    shares(dir, elsewhere);
    shares(createWorktree(dir, 'fix').cwd, elsewhere);
  }, 60_000);
});
