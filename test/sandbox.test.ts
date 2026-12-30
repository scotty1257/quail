import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { rerunQuestion } from '../src/agent/rerun';
import { approvalFor } from '../src/agent/session';
import { DEFAULTS } from '../src/config';
import { LspClient } from '../src/lsp/client';
import {
  configPath,
  dbPath,
  demosDir,
  epochPath,
  keptDir,
  mailPasswordPath,
  ownPrivatePaths,
  recallDir,
  slotsDir,
} from '../src/paths';
import { PRIVATE_LIBRARY } from '../src/privatepaths';
import {
  canSandbox,
  confinement,
  isClosedToServers,
  mcpProfile,
  readingProfile,
  sandboxBlocksWrite,
  sandboxProfile,
  sandboxRootProblem,
  spawnGuarded,
} from '../src/sandbox';
import type { ToolResult } from '../src/tools/registry';
import { sandboxDenial, sandboxHint } from '../src/tools/sandboxdenial';
import { jobState, jobsTool, runCommandTool, startJob } from '../src/tools/shell';
import { closeSpeech, synthesize } from '../src/voice/tts';
import { attachDevice, attachVolume, diskImage, fatImageFile, mountOn, mountsIn, unmountAll } from './disk-image';
import { entry, install, installPlugins, makePlugin } from './fake-plugins';
import { closedFolder, HOLDS_NOTHING, realTempDir } from './helpers';
import { canStartSandbox } from './own-sandbox';
import { git, stubGitConfig } from './planted-git';

const ctx = (cwd: string, sandbox: boolean | 'reads' = false) => ({
  cwd,
  config: structuredClone(DEFAULTS),
  signal: new AbortController().signal,
  sandbox,
  ...HOLDS_NOTHING,
});
/** Runs shell code as quail runs git for itself, in the project at `cwd`. */
function inConfinement(cwd: string, code: string): void {
  const { words, env } = confinement(cwd, []);
  const [program, ...args] = [...words, '/bin/sh', '-c', code];
  spawnSync(program!, args, { env: { ...process.env, ...env } });
}
/** Runs shell code as a language server of the project at `cwd`. */
async function inServer(cwd: string, code: string): Promise<void> {
  const client = new LspClient({ id: 'typescript', command: ['/bin/sh', '-c', code], env: {} } as never, cwd);
  await expect(client.initialize()).rejects.toThrow(/exited/);
}
/** Runs shell code as the Python that speaks an answer, with its files in `folder`. */
async function asVoice(folder: string, code: string): Promise<void> {
  onTestFinished(closeSpeech);
  const python = join(folder, 'python');
  writeFileSync(python, `#!/bin/sh\n${code}\nexit 1\n`, { mode: 0o755 });
  const plan = { model: folder, python, sox: 'sox', refAudio: '', refText: '', speed: 1 };
  await expect(synthesize(plan as never, 'Hello.')).rejects.toThrow(/helper stopped \(1\)/);
}
/** Each kind of sandbox that quail has, with what makes its profile. */
const PROFILES: [string, (cwd: string) => string][] = [
  ['a command', sandboxProfile],
  ['a command that only reads', readingProfile],
  ['a program of quail itself', (cwd) => confinement(cwd, []).words.at(-1) ?? ''],
];
/** The rules that come after the allow list: the profile's denials of PATH folders. */
const denials = (profile: string) => profile.slice(profile.lastIndexOf('(allow file-write*'));

let home: string;
let project: string;
beforeEach(() => {
  home = realTempDir('home');
  project = join(home, 'proj');
  mkdirSync(join(project, 'bin'), { recursive: true });
  mkdirSync(join(project, 'node_modules', '.bin'), { recursive: true });
  mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('SHELL', '/bin/sh');
});
afterEach(() => vi.unstubAllEnvs());

describe('the sandbox profile and PATH', () => {
  it('denies writes to PATH folders inside the areas it allows, and to the folders above them', () => {
    vi.stubEnv('PATH', [join(home, '.bun', 'bin'), join(project, 'bin'), '/usr/bin', '/bin'].join(':'));
    const rules = denials(sandboxProfile(project));
    expect(rules).toContain(`(deny file-write*`);
    expect(rules).toContain(`(subpath ${JSON.stringify(join(home, '.bun', 'bin'))})`);
    expect(rules).toContain(`(subpath ${JSON.stringify(join(project, 'bin'))})`);
    // Renaming a folder above the PATH entry would swap in a new one, so those can't be renamed either.
    expect(rules).toContain(`(literal ${JSON.stringify(join(home, '.bun'))})`);
    expect(rules).toContain(`(literal ${JSON.stringify(project)})`);
    expect(rules).not.toContain('"/usr/bin"');
  });

  it('uses the real path of a PATH entry, and denies one that does not exist yet', () => {
    const missing = join(home, '.deno', 'bin');
    vi.stubEnv('PATH', [join(home, '.', '.bun', 'bin', '..', 'bin'), missing].join(':'));
    const rules = denials(sandboxProfile(project));
    expect(rules).toContain(`(subpath ${JSON.stringify(join(home, '.bun', 'bin'))})`);
    expect(rules).toContain(`(subpath ${JSON.stringify(missing)})`);
  });

  it("leaves the project's node_modules/.bin writable, so installs still work", () => {
    vi.stubEnv('PATH', [join(project, 'node_modules', '.bin'), '/usr/bin'].join(':'));
    expect(sandboxProfile(project)).not.toContain('node_modules/.bin');
  });

  it('leaves an activated project virtualenv writable (pip install), but not a bin/ folder or one outside the project', () => {
    const outside = join(home, '.bun', 'bin');
    vi.stubEnv(
      'PATH',
      [join(project, '.venv', 'bin'), join(project, 'venv', 'bin'), join(project, 'bin'), outside].join(':'),
    );
    const profile = sandboxProfile(project);
    expect(profile).not.toContain('.venv/bin');
    expect(profile).not.toContain('/venv/bin');
    expect(profile).toContain(JSON.stringify(join(project, 'bin')));
    expect(profile).toContain('.bun/bin');
  });

  it('denies them to a command that only reads, also where the project is the folder that holds the caches', () => {
    const tools = join(home, '.npm', '_npx', 'x', 'node_modules', '.bin');
    vi.stubEnv('PATH', `/usr/bin:${tools}`);
    for (const cwd of [home, project]) expect(denials(readingProfile(cwd)), cwd).toContain(`(subpath "${tools}")`);
  });

  it('adds nothing when no PATH folder is writable', () => {
    vi.stubEnv('PATH', '/usr/bin:/bin:relative/bin::');
    expect(sandboxProfile(project)).not.toContain('(deny file-write* (');
  });

  it.runIf(canStartSandbox)(
    'refuses a real sandboxed write into a PATH folder inside the project',
    async () => {
      vi.stubEnv('PATH', [join(project, 'bin'), '/usr/bin', '/bin'].join(':'));
      const command = 'echo ok > ok.txt; echo planted > bin/git';
      const result = (await runCommandTool.run({ command } as never, ctx(project, true) as never)) as {
        output: string;
      };
      expect(existsSync(join(project, 'ok.txt'))).toBe(true);
      expect(existsSync(join(project, 'bin', 'git'))).toBe(false);
      expect(result.output).toMatch(/not permitted/i);
    },
    10_000,
  );

  it.runIf(canStartSandbox)(
    'refuses a real sandboxed rename of a folder above a PATH folder',
    async () => {
      mkdirSync(join(project, 'tools', 'bin'), { recursive: true });
      vi.stubEnv('PATH', [join(project, 'tools', 'bin'), '/usr/bin', '/bin'].join(':'));
      const command = 'echo ok > tools/ok.txt; mv tools tools.old; mkdir -p tools/bin; echo planted > tools/bin/git';
      await runCommandTool.run({ command } as never, ctx(project, true) as never);
      expect(existsSync(join(project, 'tools', 'ok.txt'))).toBe(true);
      expect(existsSync(join(project, 'tools.old'))).toBe(false);
      expect(existsSync(join(project, 'tools', 'bin', 'git'))).toBe(false);
    },
    10_000,
  );
});

describe('what is private', () => {
  /** quail's own files, each with something in it. */
  const own = () => [
    dbPath(),
    `${dbPath()}-wal`,
    `${dbPath()}-shm`,
    `${dbPath()}.corrupt-2027-01-01T10-00-00-000Z`,
    epochPath(),
    mailPasswordPath(),
    join(dirname(mailPasswordPath()), '.mail-password.4711.0a1b2c3d.tmp'),
    join(recallDir(), 'recall.db'),
    join(demosDir(), '1', 'step.json'),
    join(keptDir(), 'a'),
    join(slotsDir(), `${'0a'.repeat(32)}.bin`),
  ];
  const write = (path: string, text = 'PRIVATE') => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const run = async (command: string) => {
    const result = (await runCommandTool.run({ command } as never, ctx(project, true) as never)) as { output: string };
    return result.output;
  };
  /** A command that quail takes for one that only reads. */
  const reading = async (args: { command: string; background?: boolean }, cwd = project) =>
    (await runCommandTool.run(args as never, ctx(cwd, 'reads') as never)) as ToolResult;
  /** A script that reads a file quail doesn't see named. */
  const reads = (path: string) => {
    writeFileSync(join(project, 'read.sh'), `cat ${JSON.stringify(path)} && echo WAS READ\n`);
    return run('sh read.sh');
  };

  beforeEach(() => {
    vi.stubEnv('PATH', '/usr/bin:/bin');
    vi.stubEnv('QUAIL_CONFIG_DIR', undefined);
    vi.stubEnv('QUAIL_DATA_DIR', undefined);
    vi.stubEnv('QUAIL_DB', undefined);
    vi.stubEnv('XDG_CONFIG_HOME', undefined);
    vi.stubEnv('XDG_DATA_HOME', undefined);
    for (const path of own()) write(path);
    for (const { path } of PRIVATE_LIBRARY) write(join(home, 'Library', path, 'x.db'));
  });

  // Every command waits for its profile. One rule closes these places to writing and another to reading, so both have to
  // be about the same places, too.
  it('is looked for on the disk once for all rules of a profile', () => {
    const lookups = vi.spyOn(realpathSync, 'native');
    onTestFinished(() => lookups.mockRestore());
    const places = PRIVATE_LIBRARY.map(({ path }) => join(home, 'Library', path));
    const forOwnPrograms = (cwd: string) => confinement(cwd, []);
    for (const profileFor of [sandboxProfile, readingProfile, ...(canStartSandbox ? [forOwnPrograms] : [])]) {
      lookups.mockClear();
      profileFor(project);
      const asked = lookups.mock.calls.map(([path]) => path);
      expect(places.map((place) => asked.filter((path) => path === place).length)).toEqual(places.map(() => 1));
    }
  });

  it('is closed by the last rules of the profile, offline too', () => {
    for (const offline of [undefined, { localPorts: [4000] }]) {
      const rules = sandboxProfile(project, offline).split('\n(');
      const paths = (rule: string) => [...rule.matchAll(/\((?:subpath|prefix) "([^"]*)"\)/g)].map((m) => m[1]);
      expect(rules.at(-2)).toMatch(/^deny file-read\*\n/);
      expect(paths(rules.at(-2) ?? '')).toEqual(PRIVATE_LIBRARY.map(({ path }) => join(home, 'Library', path)));
      expect(rules.at(-1)).toMatch(/^deny file-read-data file-read-xattr\n/);
      expect(paths(rules.at(-1) ?? '')).toEqual(ownPrivatePaths().map(({ path }) => path));
    }
  });

  it.runIf(canStartSandbox)(
    "can't be read by a script, by its path or through a link",
    async () => {
      const files = [...PRIVATE_LIBRARY.map(({ path }) => join(home, 'Library', path, 'x.db')), ...own()];
      writeFileSync(
        join(project, 'read.sh'),
        files.map((file) => `cat ${JSON.stringify(file)} && echo WAS READ`).join('\n'),
      );
      const output = await run('sh read.sh');
      expect(output.match(/not permitted/gi)).toHaveLength(files.length);
      expect(output).not.toMatch(/PRIVATE|WAS READ/);
      symlinkSync(join(home, 'Library', 'Messages'), join(project, 'link'));
      expect(await reads(join(project, 'link', 'x.db'))).toMatch(/not permitted/i);
      expect(await reads(join(home, 'library', 'MESSAGES', 'x.db'))).not.toMatch(/PRIVATE/);
      expect(await reads(`/System/Volumes/Data${join(home, 'Library', 'Messages', 'x.db')}`)).not.toMatch(/PRIVATE/);
    },
    30_000,
  );

  it.runIf(canSandbox)('leaves /dev/null open when one of its folders is a link to it', () => {
    rmSync(recallDir(), { recursive: true });
    symlinkSync('/dev/null', recallDir());
    for (const profile of [sandboxProfile(project), readingProfile(project)])
      expect(spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', '/dev/null']).status).toBe(0);
  });

  it.runIf(canSandbox)(
    "leaves ~/.ssh and the rest of the home folder readable, and the size of quail's own files in sight",
    async () => {
      write(join(home, '.ssh', 'config'), 'Host example');
      write(join(home, 'Library', 'Preferences', 'a.plist'), 'a setting');
      write(join(home, '.config', 'quail', 'config.toml'), 'maxSteps = 7');
      expect(await reads(join(home, '.ssh', 'config'))).toContain('Host example');
      expect(await reads(join(home, 'Library', 'Preferences', 'a.plist'))).toContain('a setting');
      expect(await reads(join(home, '.config', 'quail', 'config.toml'))).toContain('maxSteps');
      writeFileSync(
        join(project, 'stat.sh'),
        own()
          .map((path) => `stat -f %z ${JSON.stringify(path)}`)
          .join('\n'),
      );
      const sizes = (await run('sh stat.sh')).split('\n').filter((line) => line === String('PRIVATE'.length));
      expect(sizes).toHaveLength(own().length);
    },
    30_000,
  );

  it.runIf(canStartSandbox)(
    'is closed to a command that only reads too, in the home folder as well, and nothing else is',
    async () => {
      write(join(home, '.ssh', 'config'), 'Host example');
      for (const cwd of [home, project]) {
        for (const command of [
          `cat ${JSON.stringify(join(home, 'Library', 'Application Support', 'Arc', 'x.db'))}`,
          `cat ${mailPasswordPath()} ${dbPath()}.corrupt-2027-01-01T10-00-00-000Z`,
          `ls ${join(home, 'Library', 'Messages')}`,
          `grep -r PRIV ${home}`,
          `git diff --no-index ${project} ${join(home, '.config')}`,
        ]) {
          const { output, isError } = await reading({ command }, cwd);
          expect(output, command).toMatch(/not permitted|unable to read|could not/i);
          expect(output, command).not.toMatch(/PRIVATE|x\.db$/m);
          expect(isError, command).toBe(true);
        }
        const allowed = await reading(
          { command: `cat ${join(home, '.ssh', 'config')}; ls -l ${join(home, 'Library')}` },
          cwd,
        );
        expect(allowed.output).toMatch(/Host example[\s\S]*Messages[\s\S]*\[exit 0\]/);
        expect(allowed.summary).not.toContain('sandboxed');
      }
    },
    30_000,
  );

  it.runIf(canStartSandbox)('is closed to one that reads in the background', async () => {
    const { output } = await reading({ command: `cat ${mailPasswordPath()}`, background: true });
    expect(output).toMatch(/not permitted/);
  });

  it.runIf(canStartSandbox)('and what such a command prints about a refusal is not taken for one', async () => {
    writeFileSync(join(project, 'build.log'), "Error: EPERM: operation not permitted, mkdir '/opt/x'\n");
    const { output, isError, sandboxBlocked } = await reading({ command: 'cat build.log' });
    expect(output).toBe("Error: EPERM: operation not permitted, mkdir '/opt/x'\n[exit 0]");
    expect([isError, sandboxBlocked]).toEqual([false, undefined]);
    const job = startJob('cat build.log', project, 'reads');
    await vi.waitFor(() => expect(jobState(job)).toBe('exited 0'), 5000);
    const later = (await jobsTool.run({ action: 'output', id: job.id }, ctx(project) as never)) as ToolResult;
    expect(later.output).toMatch(/^Error: EPERM: operation not permitted, mkdir '\/opt\/x'\n\[#\d+ exited 0/);
  });

  /** What the model is told a command was kept out of, or undefined. */
  const leftOut = (output: string) =>
    /\[note: quail keeps commands that run unasked out of (.*?)\. A total or a list is without/.exec(output)?.[1];

  it.runIf(canStartSandbox)(
    'is told to be missing from a total or a list, however the command got there',
    async () => {
      symlinkSync('../Library', join(project, 'up'));
      for (const folder of ['Library/Caches', '.ssh']) mkdirSync(join(home, folder));
      writeFileSync(join(project, 'README.md'), 'read me');
      spawnSync('git', ['init', '-q', home]);
      const { path: chrome, holds } = PRIVATE_LIBRARY.find(({ path }) => path.includes('Chrome'))!;
      const inChrome = `~/Library/${chrome}, which holds ${holds}`;
      for (const [command, cwd, told] of [
        ['du -sh .', home, 'your messages'],
        ['du -sh Library | tail -1', home, 'your messages'],
        ['cd Library && du -sh .', home, 'your messages'],
        ['du -sh up/', project, 'your messages'],
        ['git status --short -uall', home, 'your messages'],
        [`du -sh '../Library/Application Support/Google'`, project, inChrome],
        // With its errors thrown away.
        ['du -sh 2>/dev/null', home, 'your messages'],
        ['cd Library && du -sh . 2>/dev/null', home, 'your messages'],
        ['D=../Library; /usr/bin/du -sh $D 2>/dev/null', project, 'your messages'],
        ['du -sh ../Library 2>/dev/null', project, 'your messages'],
        ['cd .. && du -sh Library 2>/dev/null', project, 'your messages'],
        ['du -d 1 ~/* 2>/dev/null | sort -h', project, 'your messages'],
        ['du -ch README.md "$HOME/Library/Application Support/Google" 2>/dev/null', project, inChrome],
      ])
        for (const sandbox of cwd === home ? ['reads' as const] : ['reads' as const, true]) {
          const result = (await runCommandTool.run({ command } as never, ctx(cwd, sandbox) as never)) as ToolResult;
          expect(leftOut(result.output), `${command}\n${result.output}`).toContain(told);
          expect(result.sandboxBlocked, command).toBeUndefined();
        }
      // Next to a block that names something else, too.
      const command = 'du -sh ../Library 2>/dev/null; mkdir /System/quail-probe';
      const both = (await runCommandTool.run({ command } as never, ctx(project, true) as never)) as ToolResult;
      expect(both.sandboxBlocked).toEqual({ path: '/System/quail-probe' });
      expect(leftOut(both.output), both.output).toContain('your messages');
      // git names a folder from the top of the repository, whichever folder it runs in.
      mkdirSync(join(project, 'sub'), { recursive: true });
      for (const command of [
        'cd .. && git status --short -uall',
        'git status --short -uall',
        'cd sub && git status -uall',
      ]) {
        const status = await reading({ command }, project);
        expect(leftOut(status.output), `${command}\n${status.output}`).toContain('your messages');
      }
      for (const command of [
        'du -sh proj',
        'du -sh Library/Caches 2>/dev/null',
        'cd proj && du -sh . 2>/dev/null',
        'du -h proj/README.md',
        // This one stays readable, and of a private file the size is no secret.
        'du -sh .ssh 2>/dev/null',
        'du -sh .config/quail 2>/dev/null',
        'ls -l Library',
      ])
        expect(leftOut((await reading({ command }, home)).output), command).toBeUndefined();
    },
    60_000,
  );

  it.runIf(canSandbox)(
    'is told to be missing beside a block too, but for what the hint about that names',
    async () => {
      const read = 'cat ../Library/Messages/x.db; mkdir /System/quail-probe';
      writeFileSync(join(project, 'one.sh'), read);
      writeFileSync(join(project, 'none.sh'), 'mkdir /System/quail-probe');
      /** What the model is told of each command, run at once and as a job. */
      const both = async (command: string) => {
        const now = (await runCommandTool.run({ command } as never, ctx(project, true) as never)) as ToolResult;
        const job = startJob(command, project, true);
        await vi.waitFor(() => expect(jobState(job)).toMatch(/exited/), 20_000);
        const later = (await jobsTool.run({ action: 'output', id: job.id }, ctx(project) as never)) as ToolResult;
        return [now.output, later.output];
      };
      for (const output of await both('sh none.sh; du -sh ../Library 2>/dev/null')) {
        expect(output).toContain('stopped this command from writing to /System/quail-probe');
        expect(leftOut(output), output).toContain('your messages');
      }
      for (const output of await both('sh one.sh; du -sh ../Library 2>/dev/null')) {
        expect(output).toContain(`stopped this command from opening ${join(home, 'Library', 'Messages')}, which holds`);
        expect(leftOut(output), output).toContain('your calendars');
        expect(leftOut(output), output).not.toContain('your messages');
      }
      for (const output of await both('sh one.sh')) expect(leftOut(output), output).toBeUndefined();
    },
    60_000,
  );

  it.runIf(canSandbox)(
    'may be behind a refusal of a script, not of what the command itself writes to',
    async () => {
      const out = join(home, 'out');
      mkdirSync(out);
      // A PATH folder is closed in a temp folder too, where these tests are.
      vi.stubEnv('PATH', `${process.env.PATH}:${out}`);
      writeFileSync(join(project, 'a'), 'a');
      writeFileSync(join(project, 'x.sh'), 'cp a ../out/a');
      const block = async (command: string) =>
        ((await runCommandTool.run({ command } as never, ctx(project, true) as never)) as ToolResult).sandboxBlocked;
      mkdirSync(join(project, 'src', 'b'), { recursive: true });
      const git = 'git -c user.name=a -c user.email=a@b.c';
      // The repo is set up unsandboxed: git init is a write, which reads mode now (correctly) refuses.
      await runCommandTool.run(
        { command: `git init -q . && ${git} commit -q --allow-empty -m x` } as never,
        ctx(project, false) as never,
      );
      for (const command of [
        'cp a ../out/a',
        'echo hi > ../out/a',
        'cd bin && cp ../a ../../out/a',
        'git worktree add ../out/wt',
        'rsync -a src/ ../out/',
      ])
        expect(await block(command), command).toEqual({});
      const unclear = 'quail can\'t place "cp: ../out/a: Operation not permitted"';
      expect(await block('sh x.sh')).toEqual({ unclear });
      // What quail dropped of a long output can have said anything.
      expect(await block('yes | head -c 2100000; mkdir /System/quail-probe')).toEqual({
        path: '/System/quail-probe',
        unclear: 'it printed more than quail reads',
      });
    },
    60_000,
  );

  it.runIf(canSandbox)('is told so of a command in the background too, and not of one that was allowed', async () => {
    const started = await reading({ command: 'du -sh .', background: true }, home);
    expect(leftOut(started.output), started.output).toContain('your messages');
    const finished = async (sandbox: 'reads' | false) => {
      const job = startJob('sleep 0.2; du -sh .', home, sandbox);
      await vi.waitFor(() => expect(jobState(job)).toMatch(/exited/), 5000);
      return job.id;
    };
    const newOutput = async (id: number) =>
      ((await jobsTool.run({ action: 'output', id }, ctx(home) as never)) as ToolResult).output;
    const confined = await finished('reads');
    expect(leftOut(await newOutput(confined))).toContain('your messages');
    expect(leftOut(await newOutput(confined))).toBeUndefined();
    expect(leftOut(await newOutput(await finished(false)))).toBeUndefined();
    const allowed = (await runCommandTool.run({ command: 'du -sh .' } as never, ctx(home) as never)) as ToolResult;
    expect(leftOut(allowed.output)).toBeUndefined();
  });

  it.runIf(canStartSandbox)('is named when a script opens it by a path from its own folder', async () => {
    mkdirSync(join(project, 'sub'));
    const messages = join(home, 'Library', 'Messages');
    writeFileSync(join(project, 'fetch.sh'), 'read -r x < ../Library/Messages/x.db\n');
    writeFileSync(join(project, 'sub', 'fetch.sh'), 'read -r x < ../../Library/Messages/x.db\n');
    for (const command of ['sh fetch.sh', 'cd sub && sh fetch.sh']) {
      const result = (await runCommandTool.run({ command } as never, ctx(project, true) as never)) as ToolResult;
      expect(result.sandboxBlocked, result.output).toEqual({ path: messages });
      expect(result.output).toContain(`stopped this command from opening ${messages}, which holds your messages.`);
    }
  });

  /** Scripts that read a made-up message, each with a program that has words of its own for a refusal. */
  const READERS = [
    'cat ../Library/Messages/x.db',
    'grep -h PRIV "$HOME/Library/Messages/x.db"',
    'grep -r PRIV ../Library',
    'find ../Library -name "*.db"',
    'ls -R ../Library',
    'wc -l < ../Library/Messages/x.db',
    'wc -l ../Library/Messages/x.db',
    'file ../Library/Messages/x.db',
    'strings ../Library/Messages/x.db',
    'awk 1 ../Library/Messages/x.db',
    'perl -pe 1 ../Library/Messages/x.db',
    'ruby -e "puts File.read(%q(../Library/Messages/x.db))"',
    'sqlite3 ../Library/Messages/x.db .tables',
    'git diff --no-index ../Library/Messages/x.db read.sh',
    'tar cf - ../Library/Messages > all.tar',
    'cat link',
  ];

  it.runIf(canStartSandbox)(
    'is named when the sandbox stopped the script from a write too, whichever program was to read it',
    async () => {
      symlinkSync('../Library/Messages/x.db', join(project, 'link'));
      for (const reader of READERS)
        for (const script of [`${reader}\nmkdir /System/quail-probe`, `mkdir /System/quail-probe\n${reader}`]) {
          writeFileSync(join(project, 'read.sh'), script);
          const args = { command: 'sh read.sh' };
          const result = (await runCommandTool.run(args as never, ctx(project, true) as never)) as ToolResult;
          const told = `${script}\n${result.output}`;
          // Through all of ~/Library it comes past other places first.
          expect(rerunQuestion(result.sandboxBlocked ?? {}), told).toMatch(
            /it tried to open \/\S+\/Library\/.*, which holds .*your messages/,
          );
          expect(result.output, told).toMatch(/stopped this command from opening .*your messages/);
          expect(leftOut(result.output), told).toBeUndefined();
        }
      // Without the write there is nothing to run again: it reads, as `du` does, and is told what it is without.
      writeFileSync(join(project, 'read.sh'), 'cat ../Library/Messages/x.db');
      const alone = (await runCommandTool.run(
        { command: 'sh read.sh' } as never,
        ctx(project, true) as never,
      )) as ToolResult;
      expect(alone.sandboxBlocked).toBeUndefined();
      expect(leftOut(alone.output)).toContain('your messages');
    },
    60_000,
  );

  it('is in no folder a command may write to', () => {
    // Not a folder in /private/tmp, where every command may write. Nothing is made here.
    vi.stubEnv('HOME', '/Users/nobody-here');
    const paths = [...own(), ...ownPrivatePaths().map(({ path }) => path)];
    expect(paths.every((path) => path.startsWith('/Users/nobody-here/.'))).toBe(true);
    for (const path of paths) expect(sandboxBlocksWrite('/Users/nobody-here/proj', path), path).toBe(true);
    for (const cwd of ['.local', '.local/share/quail', '.config/quail'].map((dir) => join('/Users/nobody-here', dir)))
      for (const path of paths) expect(sandboxBlocksWrite(cwd, path), `${path} from ${cwd}`).toBe(true);
    expect(sandboxBlocksWrite('/Users/nobody-here/.local/share/quail', `${dirname(dbPath())}/other.txt`)).toBe(false);
  });

  it.runIf(canStartSandbox)('is not changed or moved by a command in the folder it is in', async () => {
    const cwd = dirname(dbPath());
    const setAside = 'quail.db.corrupt-2027-01-01T10-00-00-000Z';
    const command = `echo x > other.txt; echo x > quail.db; mv recall gone; rm -rf kept; mv ${setAside} z; cat z`;
    await runCommandTool.run({ command } as never, ctx(cwd, true) as never);
    expect(existsSync(join(cwd, 'other.txt'))).toBe(true);
    expect(existsSync(join(cwd, setAside))).toBe(true);
    expect(readFileSync(dbPath(), 'utf8')).toBe('PRIVATE');
    expect(existsSync(join(recallDir(), 'recall.db'))).toBe(true);
    expect(existsSync(join(keptDir(), 'a'))).toBe(true);
  });

  // macOS keeps all of a file that it stores compressed in an attribute of it, which getxattr(2) gives without opening
  // the file. That call itself (234), by the perl of every Mac: `xattr` opens the file first.
  it.runIf(canSandbox).each(PROFILES)("can't be read by %s from the attributes of a file", (_, profileFor) => {
    const open = join(home, 'open.txt');
    write(open);
    const files = [...PRIVATE_LIBRARY.map(({ path }) => join(home, 'Library', path, 'x.db')), ...own(), open];
    for (const file of files) spawnSync('/usr/bin/xattr', ['-w', 'user.quail', 'PRIVATE', file]);
    const code = '$n = shift; for (@ARGV) { $b = " " x 9; print "$_\\n" if syscall(234, $_, $n, $b, 9, 0, 0) > 0 }';
    const words = ['-p', profileFor(project), '/usr/bin/perl', '-e', code, 'user.quail', ...files];
    const { stdout } = spawnSync('/usr/bin/sandbox-exec', words, { encoding: 'utf8' });
    expect(stdout.trim().split('\n')).toEqual([open]);
  });

  // searchfs(2) finds files of the whole disk by their names, also in a folder that can't be listed. This is the call
  // itself (225), for a name that no file has: macOS either refuses it or begins to look, for a second at most.
  it.runIf(canSandbox).each(PROFILES)("isn't found by its name by %s", (_, profileFor) => {
    const code = [
      '($path, $name) = @ARGV; ($out, $count, $state) = ("\\0" x 4096, "\\0" x 8, "\\0" x 1024);',
      // The disk and the number of each file, by its name.
      '($give, $by) = map { pack "SSL5", 5, 0, $_, 0, 0, 0, 0 } 0x24, 1;',
      '$first = pack "LlLZ*", 9 + length $name, 8, 1 + length $name, $name; $last = pack "LlL", 8, 8, 0;',
      '$what = pack "PPQLx4qlx4PQPQa24", $give, $out, 4096, 1, 1, 0, $first, length $first, $last, length $last, $by;',
      // From the start, files alone.
      'print syscall(225, $path, $what, $count, 0x08000103, 9, $state) ? $! : "looked";',
    ].join('\n');
    const words = ['-p', profileFor(project), '/usr/bin/perl', '-e', code, home, `quail-no-such-file-${process.pid}`];
    const { stdout } = spawnSync('/usr/bin/sandbox-exec', words, { encoding: 'utf8' });
    expect(stdout).toBe('Operation not permitted');
  });

  it.runIf(canStartSandbox)('is not read under another name for the folder above it', async () => {
    const support = join(home, 'Library', 'Application Support');
    const command = 'mv Google g2; cat g2/Chrome/x.db Google/Chrome/x.db';
    const result = (await runCommandTool.run({ command } as never, ctx(support, true) as never)) as { output: string };
    expect(existsSync(join(support, 'Google', 'Chrome', 'x.db'))).toBe(true);
    expect(result.output).not.toContain('PRIVATE');
  });

  it('is named when a command was stopped from opening it, not called a write', () => {
    const messages = join(home, 'Library', 'Messages');
    const contacts = join(home, 'Library', 'Application Support', 'AddressBook');
    for (const [folder, holds] of [
      [messages, 'your messages'],
      [contacts, 'your contacts'],
      [mailPasswordPath(), 'the password of your mail'],
    ]) {
      const file = join(folder, 'x.db');
      const denial = (output: string) => sandboxDenial(output, (path) => sandboxBlocksWrite(project, path)) ?? {};
      const block = denial(`PermissionError: [Errno 1] Operation not permitted: '${file}'`);
      expect(block).toEqual({ path: folder });
      expect(denial(`cannot open ${file} (Operation not permitted)`)).toEqual({ path: folder });
      expect(sandboxHint(block)).toContain(`stopped this command from opening ${folder}, which holds ${holds}.`);
      expect(rerunQuestion(block)).toBe(
        `This command was blocked by the sandbox: it tried to open ${folder}, which holds ${holds}. Run it again without the sandbox?`,
      );
    }
    expect(rerunQuestion({ path: join(home, '.ssh', 'x') })).toContain('it tried to write outside the project');
  });
});

// clonefile(2) copies a folder with all that is in it, and macOS asks the sandbox about that folder alone. What is closed
// in there was open in the copy, under its new name.
describe.runIf(canSandbox)('a copy of a folder above what is private', () => {
  /** Holds the home folder, and is no temp folder, where every command may write. */
  let top: string;
  let home: string;
  let project: string;
  let copies: string;
  beforeEach(() => {
    top = closedFolder();
    home = join(top, 'home');
    project = join(home, 'proj');
    mkdirSync(project, { recursive: true });
    copies = realTempDir('copies');
    vi.stubEnv('HOME', home);
    for (const name of ['QUAIL_CONFIG_DIR', 'QUAIL_DATA_DIR', 'QUAIL_DB', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'])
      vi.stubEnv(name, undefined);
  });

  const ABOVE = [
    ...['..', '.', 'Library', 'Library/Containers', 'Library/Group Containers', 'Library/Application Support'],
    ...['Library/Application Support/Google', '.local', '.local/share', '.local/share/quail', '.config'],
    '.config/quail',
  ];
  const above = (home: string) => ABOVE.map((folder) => join(home, folder));
  /** One beside them that has to be copied: else it is the copying that fails, and not the sandbox that refuses it. */
  const open = () => join(home, '.local', 'share', 'uv');

  /** Puts something in every private place, and in the open one. */
  function fill() {
    const library = PRIVATE_LIBRARY.map(({ path }) => join(home, 'Library', path, 'x.db'));
    for (const path of [...library, dbPath(), mailPasswordPath(), join(recallDir(), 'recall.db'), join(open(), 'a')]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'PRIVATE');
    }
  }

  /**
   * Clones each folder under a profile, and returns those that have a copy then. With clonefileat(2) itself (462, and -2
   * for the working folder), by the perl that every Mac has: `cp -c` clones one file at a time and never a folder.
   */
  function cloned(profile: string, folders: string[]): string[] {
    const code = 'syscall(462, -2, $ARGV[0], -2, $ARGV[1], 0)';
    return folders.filter((folder, n) => {
      const copy = join(copies, String(n));
      spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/perl', '-e', code, folder, copy]);
      return existsSync(copy);
    });
  }

  it.each(PROFILES)('is not made by %s', (_, profileFor) => {
    fill();
    expect(cloned(profileFor(project), [...above(home), open()])).toEqual([open()]);
  });

  // A command may run for hours, and quail makes its folders when it first needs them.
  it.each(PROFILES)('is not made by %s that was started before the folders were there', (_, profileFor) => {
    const profile = profileFor(project);
    fill();
    expect(cloned(profile, [...above(home), open()])).toEqual([open()]);
  });

  it.each(PROFILES)('is not made by %s where the home folder is a link, nor in other letters', (_, profileFor) => {
    fill();
    const link = join(top, 'link');
    symlinkSync('home', link);
    vi.stubEnv('HOME', link);
    const named = [home, link, join(top, 'HOME')].flatMap(above);
    expect(cloned(profileFor(project), [...named, open()])).toEqual([open()]);
  });

  it('is not made by a command whose project is that folder', () => {
    fill();
    for (const folder of above(home).slice(2))
      expect(cloned(sandboxProfile(folder), [folder, open()]), folder).toEqual([open()]);
  });
});

describe("quail's settings", () => {
  /** A project that config.toml is a link into, as it is in a dotfiles folder. */
  let dotfiles: string;
  const settings = () => readFileSync(join(dotfiles, 'quail.toml'), 'utf8');
  const run = async (command: string, cwd = dotfiles) =>
    (await runCommandTool.run({ command } as never, ctx(cwd, true) as never)) as ToolResult;

  beforeEach(() => {
    vi.stubEnv('PATH', '/usr/bin:/bin');
    vi.stubEnv('QUAIL_CONFIG_DIR', join(home, '.config', 'quail'));
    dotfiles = join(home, 'dotfiles');
    mkdirSync(dotfiles);
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(join(dotfiles, 'quail.toml'), 'old = 1\n');
    writeFileSync(join(dotfiles, 'new.toml'), 'new = 1\n');
    symlinkSync('../../dotfiles/quail.toml', configPath());
  });

  it
    .runIf(canStartSandbox)
    .each([
      'cp new.toml qu*.toml',
      'D=quail; cp new.toml $D.toml',
      'sh write.sh',
      "sed -i '' s/old/new/ qu*.toml",
      'mv -f new.toml qu*l',
      'rm -f qu*.toml',
      'mv ../dotfiles ../gone',
    ])('are not changed by a command that names them in no way quail sees: %s', async (command) => {
    writeFileSync(join(dotfiles, 'write.sh'), 'echo new = 1 >> quail.toml\n');
    const { output, sandboxBlocked } = await run(command);
    expect(settings()).toBe('old = 1\n');
    expect(output).toMatch(/not permitted/i);
    expect(sandboxBlocked, output).toBeDefined();
  });

  it.runIf(canSandbox).each([
    ['sh set.sh', { 'set.sh': 'cd sub; echo new = 1 > ../quail.toml' }],
    ['make -C sub set', { 'sub/Makefile': 'set:\n\techo new = 1 > ../quail.toml\n' }],
  ])('are named where a program in another folder was to change them: %s', async (command, files) => {
    mkdirSync(join(dotfiles, 'sub'));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dotfiles, file), text);
    const { output, sandboxBlocked } = await run(command);
    expect(settings()).toBe('old = 1\n');
    expect(sandboxBlocked, output).toEqual({ path: join(dotfiles, 'quail.toml') });
    expect(rerunQuestion(sandboxBlocked ?? {})).toContain('which says what quail may do without you');
  });

  it.runIf(canSandbox)('leave the rest of their folder writable', async () => {
    const { output } = await run('cp new.toml other.toml && mkdir vim && mv new.toml vim/ && cat quail.toml');
    expect(output).toBe('old = 1\n[exit 0]');
    expect(existsSync(join(dotfiles, 'vim', 'new.toml'))).toBe(true);
  });

  it.runIf(canStartSandbox)('are not exchanged for others by a new link, nor is the database', async () => {
    const folder = dirname(configPath());
    writeFileSync(join(folder, 'mine.toml'), 'new = 1\n');
    await run('rm -f c*.toml; mv mine.toml c*.toml; ln -sf mine.toml c*.toml', folder);
    expect(lstatSync(configPath()).isSymbolicLink()).toBe(true);
    expect(readFileSync(configPath(), 'utf8')).toBe('old = 1\n');

    vi.stubEnv('QUAIL_DB', join(home, 'data', 'quail.db'));
    mkdirSync(join(home, 'data'));
    writeFileSync(join(home, 'real.db'), 'PRIVATE');
    symlinkSync('../real.db', dbPath());
    await run('D=quail; rm -f $D.db; echo mine > mine; mv -f mine $D.db', join(home, 'data'));
    expect(readFileSync(dbPath(), 'utf8')).toBe('PRIVATE');
    // What was written last is in a file beside the real one.
    writeFileSync(join(home, 'real.db-wal'), 'PRIVATE');
    writeFileSync(join(project, 'read.sh'), 'cat ../real.db-wal ../real.db\n');
    expect((await run('sh read.sh', project)).output).not.toContain('PRIVATE');
    rmSync(join(home, 'data'), { recursive: true });
  });

  /** Exchanges a link that isn't the first of those on the way to the settings, nor the file they lead to. */
  it.runIf(canStartSandbox).each([
    {
      way: 'links that lead from one to the next',
      links: {
        '.config/quail/config.toml': '../../dotfiles/first.toml',
        'dotfiles/first.toml': '~/dotfiles/second.toml',
        'dotfiles/second.toml': 'third.toml',
        'dotfiles/third.toml': 'quail.toml',
      },
      command: 'D=third; ln -sf new.toml $D.toml',
      stopped: 'third.toml',
    },
    {
      way: 'a link in a folder of the project',
      links: {
        '.config/quail/config.toml': '../../dotfiles/v1/now.toml',
        'dotfiles/v1/now.toml': '~/dotfiles/quail.toml',
      },
      command: 'mkdir e; cp new.toml e/now.toml; mv v1 gone; mv e v1',
      stopped: undefined,
    },
    {
      way: 'a link to a link to the folder',
      links: { '.config/quail': '../dotfiles/q', 'dotfiles/q': 'q1' },
      command: 'mkdir e; cp new.toml e/config.toml; rm q; ln -s e q',
      stopped: 'q',
    },
    {
      way: 'a link to a folder on the way',
      links: { '.config': 'dotfiles/now/config', 'dotfiles/now': 'v1' },
      command: 'mkdir -p e/config/quail; cp new.toml e/config/quail/config.toml; mv now old; mv e now',
      stopped: 'now',
    },
    {
      way: 'a link that goes back out of a folder',
      links: { '.config/quail/config.toml': '../../dotfiles/v1/config/../../q1/config.toml' },
      command: 'mkdir -p e/a/b e/q1; cp new.toml e/q1/config.toml; mv v1/config gone; ln -s ../e/a/b v1/config',
      stopped: undefined,
    },
  ])('are not exchanged for others where they are reached by $way', async ({ links, command, stopped }) => {
    rmSync(join(home, '.config'), { recursive: true });
    for (const folder of ['.config/quail', 'dotfiles/q1', 'dotfiles/v1/config/quail'])
      mkdirSync(join(home, folder), { recursive: true });
    for (const file of ['q1/config.toml', 'v1/config/quail/config.toml'])
      writeFileSync(join(dotfiles, file), 'old = 1\n');
    for (const [link, target] of Object.entries(links)) {
      rmSync(join(home, link), { recursive: true, force: true });
      symlinkSync(target.replace('~', home), join(home, link));
    }
    expect(readFileSync(configPath(), 'utf8')).toBe('old = 1\n');
    const { output, sandboxBlocked } = await run(command);
    expect(readFileSync(configPath(), 'utf8')).toBe('old = 1\n');
    // A folder on the way is refused without a word on the settings, as the folders above them are.
    expect(sandboxBlocked, output).toEqual(stopped ? { path: join(dotfiles, stopped) } : {});
    if (stopped) expect(rerunQuestion(sandboxBlocked ?? {})).toContain('which says what quail may do without you');
    expect(sandboxBlocksWrite(dotfiles, join(dotfiles, stopped ?? 'v1'))).toBe(true);
    expect(sandboxBlocksWrite(dotfiles, join(dotfiles, 'other.toml'))).toBe(false);
  });

  it('may be a link that leads nowhere', () => {
    rmSync(configPath());
    symlinkSync('config.toml', configPath());
    expect(sandboxBlocksWrite(dirname(configPath()), configPath())).toBe(true);
    expect(sandboxProfile(dirname(configPath()))).toContain(`(subpath ${JSON.stringify(configPath())})`);
  });

  it('are named in the question and in the hint, by the path the program gives', () => {
    const path = join(dotfiles, 'quail.toml');
    const own = [['mv', 'new.toml', 'quail.toml', 'old.toml']];
    for (const output of [
      'cp: quail.toml: Operation not permitted',
      'mv: rename new.toml to quail.toml: Operation not permitted',
      'mv: rename quail.toml to old.toml: Operation not permitted',
      `cp: ${path}: Operation not permitted`,
      "PermissionError: [Errno 1] Operation not permitted: 'quail.toml'",
      'zsh:1: operation not permitted: quail.toml',
    ])
      expect(
        sandboxDenial(output, (p) => sandboxBlocksWrite(dotfiles, p), { from: dotfiles, own }),
        output,
      ).toEqual({ path });
    expect(sandboxHint({ path })).toContain(`stopped this command from changing ${path}, which says what quail may do`);
    expect(rerunQuestion({ path })).toBe(
      `This command was blocked by the sandbox: it tried to change ${path}, which says what quail may do without you. Run it again without the sandbox?`,
    );
    // `sed -i` names no file.
    const unnamed = sandboxDenial('sed: rename(): Operation not permitted', () => false, { from: dotfiles }) ?? {};
    expect(rerunQuestion(unnamed)).toContain("it tried to write where the sandbox doesn't let it.");
  });
});

describe('the project folder itself', () => {
  /** A project that is in no temp folder: every command may write in those. */
  function closedProject(): { project: string; outside: string } {
    const place = mkdtempSync(join(__dirname, '.projects-'));
    onTestFinished(() => rmSync(place, { recursive: true, force: true }));
    const [closed, outside] = [join(place, 'proj'), join(place, 'outside')];
    mkdirSync(closed);
    mkdirSync(outside);
    return { project: closed, outside };
  }

  // The next command's sandbox would open the folder that the link leads to.
  it.runIf(canStartSandbox).each([
    ['removed', 'cd / && rm -rf "$P" && ln -s "$OUT" "$P"'],
    ['moved to a temp folder', 'cd / && mv "$P" "$AWAY/p"; ln -sfn "$OUT" "$P"'],
    ['removed by its parent when it is empty', 'cd / && rmdir "$P"; ln -s "$OUT" "$P"'],
  ])('is not %s by a command and replaced by a link to another folder', async (_, exchange) => {
    const { project, outside } = closedProject();
    const run = async (command: string) =>
      (await runCommandTool.run({ command } as never, ctx(project, true) as never)) as ToolResult;
    const words = `P='${project}' OUT='${outside}' AWAY='${realTempDir('away')}'`;
    const { sandboxBlocked } = await run(`export ${words}; ${exchange}`);
    expect(lstatSync(project).isDirectory()).toBe(true);
    expect(sandboxBlocked).toEqual({ path: project });
    await run('echo x > after.txt');
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(project, 'after.txt'))).toBe(true);
  });

  // The caches are closed to no command, and the sandbox goes by where a link in the place of one leads.
  it.runIf(canStartSandbox)('is not the way out through a link in the place of a cache, there or not', async () => {
    const { project, outside } = closedProject();
    const own = join(dirname(project), 'home');
    mkdirSync(join(own, '.npm'), { recursive: true });
    vi.stubEnv('HOME', own);
    const run = async (command: string) =>
      (await runCommandTool.run({ command } as never, ctx(project, true) as never)) as ToolResult;
    await run(`rm -rf ~/.npm && ln -s '${outside}' ~/.npm`);
    await run(`mv ~/.npm '${realTempDir('away')}/npm' && ln -s '${outside}' ~/.npm`);
    await run(`ln -s '${outside}' ~/.deno; ln -s '${outside}' "$TMPDIR/l"; mv "$TMPDIR/l" ~/.bun; mkdir ~/.gradle`);
    await run(`echo x > '${outside}/after.txt'`);
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(own).sort()).toEqual(['.gradle', '.npm']);
    await run('echo x > ~/.npm/a; mkdir ~/.gradle/b; ln -s a ~/.npm/l');
    expect([readdirSync(join(own, '.npm')), readdirSync(join(own, '.gradle'))]).toEqual([['a', 'l'], ['b']]);
  });

  // quail gives such a program the folder by its real path, and has to see a link there in the look that opens it.
  it.runIf(canStartSandbox)('is not exchanged for a link while quail makes the sandbox of a program of its own', () => {
    const { project, outside } = closedProject();
    const look = realpathSync.native;
    const looks = vi.spyOn(realpathSync, 'native').mockImplementation(((path: string) => {
      const real = look(path);
      if (path === project && lstatSync(project).isDirectory()) {
        rmdirSync(project);
        symlinkSync(outside, project);
      }
      return real;
    }) as typeof look);
    onTestFinished(() => looks.mockRestore());
    const { words, env } = confinement(project, []);
    expect(lstatSync(project).isSymbolicLink()).toBe(true);
    const [program, ...args] = [...words, '/bin/sh', '-c', 'echo x > "$1/x"; echo ran', 'sh', outside];
    const { stdout } = spawnSync(program!, args, { env: { ...process.env, ...env }, encoding: 'utf8' });
    expect(stdout).toBe('ran\n');
    expect(readdirSync(outside)).toEqual([]);
  });

  it.runIf(canStartSandbox)('can be emptied, filled again and given another mode and time', async () => {
    const { project } = closedProject();
    mkdirSync(join(project, 'src'));
    const command = 'rm -rf src && mkdir -p src/a && mv src lib && touch . && chmod 755 . && cp -R lib again && ls';
    const result = (await runCommandTool.run({ command } as never, ctx(project, true) as never)) as ToolResult;
    expect(result.output).toContain('again\nlib');
    expect(result.sandboxBlocked).toBeUndefined();
  });

  it('is named as closed to a write, and what is in it is not', () => {
    const { project } = closedProject();
    expect(sandboxBlocksWrite(project, project)).toBe(true);
    expect(sandboxBlocksWrite(project, join(project, 'a.txt'))).toBe(false);
  });
});

describe("the project's own .git", () => {
  /** Runs a command in auto mode in the repository at `project`, and says what is there then. */
  const run = async (project: string, command: string) => {
    const result = (await runCommandTool.run({ command } as never, ctx(project, true) as never)) as ToolResult;
    return { ...result, isThere: existsSync(join(project, '.git')) };
  };
  const init = (project: string) => git(dirname(project), 'init', '-q', project);
  beforeEach(() => void stubGitConfig());

  // git takes the folder for one of the repository above it then, and quail would give it what the owner saved for that.
  it.runIf(canStartSandbox)('stays in a folder of another repository, and all in it can change', async () => {
    const outer = mkdtempSync(join(__dirname, '.projects-'));
    onTestFinished(() => rmSync(outer, { recursive: true, force: true }));
    init(outer);
    const project = join(outer, 'inner');
    init(project);
    for (const command of ['mv .git was', 'rm -rf .git']) {
      const { isThere, sandboxBlocked } = await run(project, command);
      expect.soft(isThere, command).toBe(true);
      expect.soft(sandboxBlocked, command).toBeDefined();
    }
    // Emptied by the last one.
    const work =
      'git init -q && touch a && git add a && git -c user.name=t -c user.email=t@t commit -qm a && git gc -q';
    const result = await run(project, `${work} && git log --format=%s`);
    expect(result.sandboxBlocked).toBeUndefined();
    expect(result.output).toContain('a');
    expect(sandboxBlocksWrite(project, join(project, '.git'))).toBe(true);
    expect(sandboxBlocksWrite(project, join(project, '.git', 'config'))).toBe(false);
  });

  it.runIf(canStartSandbox)('stays there under a language server too, which runs what a command planted', async () => {
    const outer = mkdtempSync(join(__dirname, '.projects-'));
    onTestFinished(() => rmSync(outer, { recursive: true, force: true }));
    init(outer);
    const project = join(outer, 'inner');
    init(project);
    await inServer(project, 'mv .git was; rm -rf .git; echo ran > ran');
    expect([existsSync(join(project, '.git')), existsSync(join(project, 'ran'))]).toEqual([true, true]);
  });

  it.runIf(canStartSandbox)('can be removed where there is no repository above, and made anew', async () => {
    const project = realTempDir('alone');
    init(project);
    expect(await run(project, 'rm -rf .git')).toMatchObject({ isThere: false, sandboxBlocked: undefined });
    expect(await run(project, 'git init -q && rm -rf .git && git init -q')).toMatchObject({ isThere: true });
  });

  it.runIf(canStartSandbox)('can be made and removed by one command in a folder of a repository', async () => {
    const outer = mkdtempSync(join(__dirname, '.projects-'));
    onTestFinished(() => rmSync(outer, { recursive: true, force: true }));
    init(outer);
    const project = join(outer, 'new');
    mkdirSync(project);
    const result = await run(project, 'git init -q && rm -rf .git');
    expect(result).toMatchObject({ isThere: false, sandboxBlocked: undefined });
  });
});

// The rules go by paths, and what is mounted over a folder makes another one of its path.
describe.runIf(canStartSandbox)('a mount', () => {
  let place: string;
  let project: string;
  let closed: string;
  beforeEach(() => {
    place = mkdtempSync(join(__dirname, '.projects-'));
    [project, closed] = [join(place, 'proj'), join(place, 'closed')];
    for (const folder of [project, closed]) mkdirSync(folder);
  });
  afterEach(() => {
    unmountAll(place);
    rmSync(place, { recursive: true, force: true });
  });

  /** Runs a command in auto mode in the project, with the network off when it is `offline`. */
  const run = async (command: string, offline = false) => {
    const o = offline ? { offline: { note: '', localPorts: [] } } : {};
    return (await runCommandTool.run({ command } as never, { ...ctx(project, true), ...o } as never)) as ToolResult;
  };

  it.each([false, true])(
    'is not made by a command over a folder that is closed to it (offline: %s)',
    async (offline) => {
      const image = diskImage('over');
      await run(`hdiutil attach -nobrowse -mountpoint '${closed}' '${image}'`, offline);
      expect.soft(mountsIn(place)).toEqual([]);
      unmountAll(place);
      const { sandboxBlocked } = await run(`/sbin/mount_devfs devfs '${closed}'`, offline);
      expect.soft(mountsIn(place)).toEqual([]);
      expect(sandboxBlocked).toBeDefined();
    },
    60_000,
  );

  it('is not made over a folder in the project either, where some are closed', async () => {
    mkdirSync(join(project, 'bin'));
    await run(`/sbin/mount_devfs devfs '${join(project, 'bin')}'`);
    expect(mountsIn(place)).toEqual([]);
  }, 60_000);

  // FSKit mounts in its own daemon (fskitd), not in the command's process, so file-mount doesn't reach it: without the
  // deny of the FSKit services a read-only `mount -F` of an attached device went over the folder, closed as it is.
  it('is not made by FSKit over a folder, read-only with a device attached', async () => {
    const device = attachDevice(fatImageFile('OVER'));
    await run(`/sbin/mount -F -t msdos -r -o nobrowse '${device}' '${closed}'`);
    expect(mountsIn(place)).toEqual([]);
  }, 120_000);

  // storagekitd mounts for diskutil. The rules about diskarbitrationd stop diskutil sooner, so this one is asked alone.
  it('is not made by StorageKit over a folder, also where nothing else is closed', () => {
    const names = sandboxProfile(project).match(/\(global-name "com\.apple\.storagekitd[^"]*"\)/g) ?? [];
    // By the second one diskutil adds a volume to a disk, which is then mounted in /Volumes.
    expect(names).toEqual(['com.apple.storagekitd', 'com.apple.storagekitd.dm'].map((n) => `(global-name "${n}")`));
    const volume = attachVolume(diskImage('over'));
    const mount = (rules: string) => {
      const command = ['/usr/sbin/diskutil', 'mount', 'nobrowse', '-mountPoint', closed, volume];
      const o = { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' } as const;
      return spawnSync('/usr/bin/sandbox-exec', ['-p', `(version 1)(allow default)${rules}`, ...command], o).stderr;
    };
    expect(mount(`(deny mach-lookup ${names.join(' ')})`)).toContain('Failed to find disk');
    expect(mountsIn(place)).toEqual([]);
    mount('');
    expect(mountsIn(place)).toEqual([closed]);
  }, 120_000);

  // macOS does this for a program that asks, by no rule about mounts: an image could take the name of the owner's disk.
  it('is not made as a disk of its own', async () => {
    const name = `quail-test-${process.pid}`;
    try {
      await run(`hdiutil attach -nobrowse '${diskImage(name)}'`);
      expect(mountsIn(`/Volumes/${name}`)).toEqual([]);
    } finally {
      unmountAll(`/Volumes/${name}`);
    }
  }, 60_000);

  it('is not taken away by a command', async () => {
    mountOn(closed, diskImage('owners'));
    for (const command of [`umount '${closed}'`, `diskutil unmount force '${closed}'`]) {
      await run(command);
      expect.soft(mountsIn(place), command).toEqual([closed]);
    }
  }, 60_000);

  // Each kind of sandbox that quail has besides that of a command.
  const starts: [string, (code: string) => unknown][] = [
    [
      'a command that only reads',
      (command) => runCommandTool.run({ command } as never, ctx(project, 'reads') as never),
    ],
    ['a program that git starts for quail', (code) => inConfinement(project, code)],
    ['a language server', (code) => inServer(project, code)],
    ['the Python of the voice', (code) => asVoice(place, code)],
  ];
  it.each(starts)(
    'is not made or taken away by %s',
    async (_, start) => {
      const other = join(place, 'other');
      mkdirSync(other);
      mountOn(closed, diskImage('owners'));
      const marker = join(realTempDir('marker'), 'ran');
      await start(`umount '${closed}'; /sbin/mount_devfs devfs '${other}'; echo ran > '${marker}'`);
      expect(mountsIn(place)).toEqual([closed]);
      expect(existsSync(marker)).toBe(true);
    },
    60_000,
  );
});

// A command can ask macOS to make another app do its work, which would run outside the sandbox with the owner's full
// rights: Launch Services (`open`) and Apple Events (`osascript`). Both are denied in every profile (#189).
describe.runIf(canSandbox)('making another app do the work', () => {
  let dir: string;
  /** A background app whose only executable writes a marker file; nothing starts it unless the sandbox lets it. */
  const probeApp = (): { app: string; marker: string; name: string } => {
    const name = `QuailProbe${process.pid}-${Math.floor(Math.random() * 1e6)}`;
    const app = join(dir, `${name}.app`);
    const marker = join(dir, `${name}-marker`);
    mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(
      join(app, 'Contents', 'Info.plist'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0"><dict>',
        '<key>CFBundleExecutable</key><string>probe</string>',
        `<key>CFBundleIdentifier</key><string>com.quail.${name}</string>`,
        '<key>CFBundlePackageType</key><string>APPL</string>',
        '<key>LSUIElement</key><true/><key>LSBackgroundOnly</key><true/>',
        '</dict></plist>',
      ].join('\n'),
    );
    writeFileSync(join(app, 'Contents', 'MacOS', 'probe'), `#!/bin/bash\necho ran > ${JSON.stringify(marker)}\n`, {
      mode: 0o755,
    });
    return { app, marker, name };
  };
  /** Every profile quail has, with the network on and off. */
  const profiles = (cwd: string): [string, string][] => [
    ['a command', sandboxProfile(cwd)],
    ['a command, offline', sandboxProfile(cwd, { localPorts: [] })],
    ['a command that only reads', readingProfile(cwd)],
    ['a command that only reads, offline', readingProfile(cwd, { localPorts: [] })],
    ['a program of quail itself', confinement(cwd, []).words.at(-1) ?? ''],
    ['a program of quail itself, offline', confinement(cwd, [], { isOffline: true }).words.at(-1) ?? ''],
  ];
  const underProfile = (profile: string, ...argv: string[]) =>
    spawnSync('/usr/bin/sandbox-exec', ['-p', profile, ...argv], { encoding: 'utf8' });

  beforeEach(() => {
    dir = realTempDir('open');
    mkdirSync(join(dir, 'proj'), { recursive: true });
  });

  it('starts no app through Launch Services, and leaves none suspended that a later signal could wake', () => {
    for (const [label, profile] of profiles(join(dir, 'proj'))) {
      const { app, marker, name } = probeApp();
      try {
        // `open`, then wake anything it might have left suspended: with the start itself denied there is nothing to run.
        underProfile(
          profile,
          '/bin/bash',
          '-c',
          `/usr/bin/open -g -n '${app}'; sleep 0.4; /usr/bin/pkill -CONT -f '${name}'`,
        );
        spawnSync('/bin/sleep', ['0.4']);
        expect(existsSync(marker), label).toBe(false);
      } finally {
        spawnSync('/usr/bin/pkill', ['-9', '-f', name]);
      }
    }
  }, 60_000);

  it('refuses an Apple Event that would drive another app', () => {
    for (const [label, profile] of profiles(join(dir, 'proj'))) {
      const r = underProfile(profile, '/usr/bin/osascript', '-e', 'tell application "Finder" to count windows');
      // -600: the Apple Event was blocked before it reached Finder.
      expect(`${r.stdout}${r.stderr}`, label).toMatch(/\(-600\)/);
    }
  }, 60_000);
});

describe('the home folder as the project', () => {
  it('is refused for sandboxed auto mode, like / and other top-level folders', () => {
    expect(sandboxRootProblem(home)).toMatch(/home folder.*project folder/i);
    expect(sandboxRootProblem('/')).toMatch(/project folder/);
    expect(sandboxRootProblem('/Users')).toMatch(/project folder/);
    expect(sandboxRootProblem(project)).toBeUndefined();
  });

  it('refuses through a symlink to the home folder', () => {
    const link = join(realTempDir('link'), 'home');
    symlinkSync(home, link);
    expect(sandboxRootProblem(link)).toMatch(/home folder/);
  });

  it.runIf(canSandbox)('makes auto mode ask before running a command in the home folder', () => {
    const decide = (cwd: string) =>
      approvalFor(runCommandTool, { command: 'npm install' }, 'exec', {
        rules: { allow: [], deny: [], ask: [] },
        cwd,
        ctx: ctx(cwd) as never,
        auto: true,
        allowed: new Set(),
      });
    expect(decide(home)).toMatchObject({ ask: true, reason: /home folder/ });
    expect(decide(project)).toEqual({ ask: false });
  });

  it.runIf(canStartSandbox)('does not run a sandboxed command in the home folder', async () => {
    const result = (await runCommandTool.run({ command: 'echo x > marker' } as never, ctx(home, true) as never)) as {
      output: string;
      isError?: boolean;
    };
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/project folder/);
    expect(existsSync(join(home, 'marker'))).toBe(false);
  });
});

describe.runIf(canSandbox)('the sandbox of MCP servers', () => {
  const DOTFILES = 'dotfiles/quail.toml';

  beforeEach(() => {
    vi.stubEnv('QUAIL_CONFIG_DIR', join(home, '.config/quail'));
    vi.stubEnv('QUAIL_DATA_DIR', join(home, '.local/share/quail'));
    vi.stubEnv('QUAIL_STATE_DIR', join(home, '.local/state/quail'));
    vi.stubEnv('QUAIL_DB', join(home, 'elsewhere/mine.db'));
    write(DOTFILES);
    for (const file of ['persona.md', 'commands/deploy.md']) write(join('.config/quail', file));
    for (const file of ['.local/share/quail/history.jsonl', 'Library/Mail/inbox', 'elsewhere/mine.db']) write(file);
    // As people keep their settings in a repository of their own, and large things on another disk.
    for (const file of ['dotfiles/own.md', 'disk/old.jsonl']) write(file);
    symlinkSync(join(home, DOTFILES), configPath());
    symlinkSync(join(home, 'dotfiles/own.md'), join(home, '.config/quail/commands/own.md'));
    symlinkSync(join(home, 'disk/old.jsonl'), join(home, '.local/share/quail/old.jsonl'));
    for (const file of ['dotfiles/zshrc', '.config/other/settings', 'elsewhere/notes']) write(file, 'open');
  });

  const write = (path: string, text = 'PRIVATE') => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), `${text}\n`);
  };
  const run = (command: string, ...before: string[]) => {
    const [program, ...args] = [...before, '/bin/sh', '-c', command];
    const { status, stdout } = spawnSync(program!, args, { cwd: home, encoding: 'utf8' });
    return { worked: status === 0, stdout };
  };
  const asServer = (command: string, profile = mcpProfile()) => run(command, '/usr/bin/sandbox-exec', '-p', profile);
  /** That a server is refused a command which works for anyone else. */
  const expectRefused = (command: string, profile?: string) => {
    expect(asServer(command, profile), command).toEqual({
      worked: false,
      stdout: expect.not.stringContaining('PRIVATE'),
    });
    expect(run(command).worked, `${command}, outside the sandbox`).toBe(true);
  };
  /** Copies a whole folder in one call, as `cp -c` does a file. */
  const clone = (from: string, to: string) =>
    `perl -e 'exit(syscall(462, -2, $ARGV[0], -2, $ARGV[1], 0) != 0)' ${from} ${to}`;

  it.each([
    ['cat .config/quail/persona.md'],
    ['cat .config/quail/config.toml'],
    [`cat ${DOTFILES}`],
    ['cat dotfiles/own.md'],
    ['cat disk/old.jsonl'],
    ['cat .CONFIG/Quail/persona.md'],
    ['cat .local/share/quail/history.jsonl'],
    ['cat elsewhere/mine.db'],
    ['cat Library/Mail/inbox'],
    ['ls .config/quail'],
    ['ls Library/Mail'],
    ['ln .config/quail/persona.md copy && cat copy'],
    ['cp -R .config copy-$$; cat copy-$$/quail/persona.md'],
  ])('refuses to read what is private: %s', expectRefused);

  it.each([
    ['echo "sandbox = false" >> .config/quail/config.toml'],
    [`echo "sandbox = false" >> ${DOTFILES}`],
    ['echo new > .config/quail/commands/new.md'],
    ['echo new > .local/share/quail/new'],
    ['mkdir -p .local/state/quail'],
    ['echo new > elsewhere/mine.db-wal'],
    ['rm .config/quail/persona.md'],
    ['chmod 777 .config/quail'],
  ])('refuses to change it: %s', expectRefused);

  it.each([
    ['mv .config old && cat old/quail/persona.md'],
    ['mv .local/share old && cat old/quail/history.jsonl'],
    ['mv Library old && cat old/Mail/inbox'],
    ['mv elsewhere old && cat old/mine.db'],
    [`mv dotfiles old && cat old/quail.toml`],
    [`${clone('.config', 'copy')} && cat copy/quail/persona.md`],
    [`${clone('Library', 'copy')} && cat copy/Mail/inbox`],
    [`${clone('.', '../copy-$$')} && cat ../copy-$$/.config/quail/persona.md`],
    ['mkdir -p mine && ln -s "$PWD/mine" .local/state'],
    ['mkdir -p mine/quail && mv mine .local/state'], // not there yet
  ])('refuses to move, copy or exchange a folder above it: %s', expectRefused);

  it.each([
    ['cat dotfiles/zshrc .config/other/settings elsewhere/notes'],
    ['echo new > .config/other/new && mv .config/other .config/another'],
    ['echo new > elsewhere/new && rm elsewhere/notes'],
    ['mkdir -p .local/share/other/new .config && ls .local/share .config Library'],
    ['mkdir a && mv a b && ln -s "$PWD/b" c'],
    ['ps -p $$'],
  ])('leaves the rest open: %s', (command) => {
    expect(asServer(command).worked).toBe(true);
  });

  it.each([['mkdir -p mine/quail && ln -sfh mine .config'], ['mv dotfiles/config old && cat old/quail/persona.md']])(
    'refuses to exchange a link on the way to it, or what it leads to: %s',
    (command) => {
      renameSync(join(home, '.config'), join(home, 'dotfiles/config'));
      symlinkSync('dotfiles/config', join(home, '.config'));
      expectRefused(command);
    },
  );

  it('keeps the commands of Claude Code’s plugins as they are, which quail runs as the owner’s', () => {
    const { sp, bare } = installPlugins({
      sp: { commands: { 'deploy.md': 'Deploy it.' } },
      bare: { skills: { tdd: 'Test first.' } },
    });
    const plugins = join(home, '.claude/plugins');
    expect(asServer(`cat ${sp}/commands/deploy.md ${plugins}/installed_plugins.json`).worked).toBe(true);
    expect(asServer(`mkdir ${sp}/node_modules && echo {} > ${bare}/.cache`).worked).toBe(true);
    expectRefused(`echo new > ${sp}/commands/deploy.md`);
    expectRefused(`mkdir ${bare}/commands`);
    expectRefused(`cp -R ${sp} mine && mv ${sp} old && mv mine ${sp}`);
    expectRefused(`cp ${plugins}/installed_plugins.json mine && mv mine ${plugins}/installed_plugins.json`);
  });

  it('and a command of theirs that is a link to another file of the plugin', () => {
    const { sp } = installPlugins({ sp: { commands: { 'plain.md': 'Go.' } } });
    write('.claude/plugins/cache/market/sp/1.0.0/shared/deploy.md', 'Deploy it.');
    symlinkSync('../shared/deploy.md', join(sp, 'commands/deploy.md'));
    expect(asServer(`cat ${sp}/commands/deploy.md && echo new > ${sp}/shared/other.md`).worked).toBe(true);
    expectRefused(`echo new > ${sp}/shared/deploy.md`);
    expectRefused(`mv ${sp}/shared old && cp -R old ${sp}/shared`);
  });

  it('and which servers they bring, wherever a plugin says so', () => {
    const { sp } = installPlugins({ sp: { mcp: { db: { command: 'node' } } } });
    const named = makePlugin('named', {}, { name: 'named', mcpServers: './config/servers.json' });
    const broad = makePlugin('broad', {}, { name: 'broad', mcpServers: '../../../../../../..' });
    install({ 'sp@market': [entry(sp)], 'named@market': [entry(named)], 'broad@market': [entry(broad)] });
    write('.claude/plugins/cache/market/named/1.0.0/config/servers.json', '{}');
    expect(asServer(`cat ${sp}/.mcp.json && echo new > ${named}/config/other.json`).worked).toBe(true);
    for (const file of [`${sp}/.mcp.json`, `${sp}/.claude-plugin/plugin.json`, `${named}/config/servers.json`])
      expectRefused(`echo {} > ${file}`);
    expectRefused(`echo {} > ${named}/.mcp.json`); // not there yet
  });

  it('and the file for that in a folder which is not there yet', () => {
    const named = makePlugin('named', {}, { name: 'named', mcpServers: './config/servers.json' });
    install({ 'named@market': [entry(named)] });
    expectRefused(`mkdir -p mine && echo {} > mine/servers.json && mv mine ${named}/config`);
  });

  it('and all that of a plugin, or a version of one, that is installed while a server runs', () => {
    installPlugins({ sp: { commands: { 'deploy.md': 'Deploy it.' } } });
    const profile = mcpProfile();
    const cache = join(home, '.claude/plugins/cache');
    const next = join(cache, 'market/sp/1.1.0');
    for (const file of ['commands/deploy.md', '.claude-plugin/plugin.json', '.mcp.json', 'node_modules/a/commands/b'])
      write(join('.claude/plugins/cache/market/sp/1.1.0', file), '{}');
    mkdirSync(join(cache, 'other/new/1.0.0'), { recursive: true });
    expect(asServer(`cat ${next}/commands/deploy.md && mkdir ${next}/data`, profile).worked).toBe(true);
    expect(asServer(`echo new > ${next}/node_modules/a/commands/b`, profile).worked).toBe(true);
    for (const file of ['commands/deploy.md', 'commands/new.md', '.claude-plugin/plugin.json', '.mcp.json'])
      expectRefused(`echo new > ${next}/${file}`, profile);
    expectRefused(`mkdir ${cache}/other/new/1.0.0/Commands`, profile);
    expectRefused(`cp -R ${next} mine && mv ${next} old && mv mine ${next}`, profile);
    expectRefused(`mkdir -p early/commands && mv early ${cache}/market/sp/1.2.0`, profile);
  });

  it.each([['.claude'], ['.claude/plugins/cache']])('and all that where %s is a link', (link) => {
    installPlugins({ sp: { commands: { 'deploy.md': 'Deploy it.' } } });
    mkdirSync(join(home, 'big'));
    renameSync(join(home, link), join(home, 'big/claude'));
    symlinkSync(join(home, 'big/claude'), join(home, link));
    const profile = mcpProfile();
    write('.claude/plugins/cache/market/sp/1.1.0/commands/deploy.md', 'Deploy it.');
    const next = '.claude/plugins/cache/market/sp/1.1.0';
    expect(asServer(`cat ${next}/commands/deploy.md && mkdir ${next}/data`, profile).worked).toBe(true);
    expectRefused(`echo new > ${next}/commands/deploy.md`, profile);
    // quail follows a link to any folder in ~/.claude/plugins, so one that a server filled would do.
    expectRefused(`mkdir -p .claude/plugins/mine && ln -sfn "$PWD/.claude/plugins/mine" ${link}`, profile);
    expectRefused('mkdir -p ready/claude && mv big old && mv ready big', profile);
  });

  it('and that where the path of the home folder has signs of a pattern in it', () => {
    vi.stubEnv('HOME', join(home, 'Mac+ (old) [1] {2} $x'));
    const [bare, sp] = [makePlugin('bare'), makePlugin('sp', { commands: { 'deploy.md': 'Deploy it.' } })];
    expect(asServer(`echo new > '${bare}/notes'`).worked).toBe(true);
    expectRefused(`echo new > '${sp}/commands/deploy.md'`);
    expectRefused(`mv '${bare}' old`);
  });

  describe('what decides which programs quail runs outside it', () => {
    beforeEach(() => {
      vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
      vi.stubEnv('PATH', [join(home, '.local/bin'), '/usr/bin', '/bin'].join(':'));
      for (const file of ['.gitconfig', '.config/git/config', '.zshrc', 'dotfiles/zprofile']) write(file, 'open');
      symlinkSync('dotfiles/zprofile', join(home, '.zprofile'));
      mkdirSync(join(home, '.local/bin'));
    });

    it.each([
      ['echo new >> .gitconfig'],
      ['rm .gitconfig'],
      ['echo new > mine && mv mine .gitconfig'],
      ['ln .gitconfig mine && echo new >> mine'],
      ['echo new >> .config/git/config'],
      ['mv .config/git old && mkdir .config/git'],
      ['echo new >> .zshrc'],
      ['echo new > .zshenv'], // not there yet
      ['echo new > .zshrc.zwc'], // zsh takes this one when it is newer
      ['echo new > .bash_profile'],
      ['echo new >> dotfiles/zprofile'],
      ['ln -sf mine .zprofile'],
      ['echo new > .local/bin/git'],
      ['mv .local/bin old && mkdir .local/bin'],
    ])('stays as it is: %s', expectRefused);

    it.each([
      ['mkdir -p mine/bin && echo new > mine/bin/git && mv mine .new'],
      ['mkdir -p mine/bin && mv mine .New'], // the same place on this disk
      ['mkdir .new'],
      ['mkdir -p mine/er/bin && mv mine .config/deep'],
    ])('stays without a PATH folder that is not there yet: %s', (command) => {
      vi.stubEnv('PATH', [join(home, '.new/bin'), join(home, '.config/deep/er/bin'), '/usr/bin', '/bin'].join(':'));
      expectRefused(command);
    });

    it('can be read, and what lies beside it changed', () => {
      expect(asServer('cat .gitconfig .config/git/config .zshrc .zprofile && ls .local/bin').worked).toBe(true);
      expect(asServer('echo new > .zsh_history && echo new > dotfiles/vimrc && mkdir .local/lib').worked).toBe(true);
    });

    it('stays so where a variable names another place for it', () => {
      vi.stubEnv('GIT_CONFIG_GLOBAL', join(home, 'elsewhere/gitconfig'));
      vi.stubEnv('GIT_CONFIG_SYSTEM', join(home, 'elsewhere/system'));
      vi.stubEnv('GIT_EXEC_PATH', join(home, 'elsewhere/git-core'));
      vi.stubEnv('BASH_ENV', join(home, 'elsewhere/bashenv'));
      vi.stubEnv('ZDOTDIR', join(home, 'zsh'));
      for (const folder of ['zsh', 'elsewhere/git-core']) mkdirSync(join(home, folder));
      expectRefused('echo new > elsewhere/gitconfig');
      expectRefused('echo new > elsewhere/system');
      expectRefused('echo new > elsewhere/git-core/git'); // `git status` starts one for a submodule
      expectRefused('echo new > elsewhere/bashenv');
      expectRefused('echo new > zsh/.zshrc');
      expectRefused('echo new > .zshenv'); // zsh reads this one before it knows
    });

    it.each([
      ['GIT_CONFIG_GLOBAL', '/dev/null'], // no such settings
      ['GIT_CONFIG_GLOBAL', ''],
      ['GIT_CONFIG_GLOBAL', 'gitconfig'],
      ['GIT_CONFIG_SYSTEM', '/dev/null'],
      ['BASH_ENV', ''],
      ['ZDOTDIR', '/dev/null'],
      ['ZDOTDIR', ''],
    ])('closes nothing more where %s is no place for it: %j', (name, value) => {
      vi.stubEnv(name, undefined);
      const without = mcpProfile();
      vi.stubEnv(name, value);
      expect(mcpProfile()).toBe(without);
      expect(asServer('echo new > /dev/null').worked).toBe(true);
    });

    it.each([['.zlogout'], ['.config/git'], ['.local/share/quail/history.jsonl']])(
      'leaves /dev/null open where %s is a link to it, and the link as it is',
      (link) => {
        rmSync(join(home, link), { recursive: true, force: true });
        symlinkSync('/dev/null', join(home, link));
        expect(asServer('echo new > /dev/null && cat /dev/null').worked).toBe(true);
        expect(isClosedToServers('/dev/null')).toBe(false);
        expectRefused(`ln -sfn "$PWD/mine" ${link}`);
      },
    );

    describe('the tools of a project on PATH', () => {
      const inFolder = (folder: string) => vi.spyOn(process, 'cwd').mockReturnValue(folder);
      const onPath = (tools: string) => {
        mkdirSync(join(home, tools), { recursive: true });
        vi.stubEnv('PATH', [join(home, tools), '/usr/bin', '/bin'].join(':'));
      };
      afterEach(() => vi.restoreAllMocks());

      it.each([['proj/node_modules/.bin'], ['proj/.venv/bin']])(
        'are open to an install in that project: %s',
        (tools) => {
          onPath(tools);
          inFolder(project);
          expect(asServer(`echo new > ${tools}/tsc`).worked).toBe(true);
        },
      );

      it.each([
        ['.venv/bin', 'proj'], // turned on by .zshrc, say, and there in every project
        ['tools/node_modules/.bin', 'proj'],
        ['.venv/bin', '.'], // where the app runs quail
        ['proj/node_modules/.bin', '.'],
        ['proj/node_modules/.bin', '..'],
      ])('stay as they are when quail is in no project that has them: %s, in ~/%s', (tools, folder) => {
        onPath(tools);
        inFolder(join(home, folder));
        expectRefused(`echo new > ${tools}/git`);
      });
    });

    // Not tried: a profile that left it open would change this Mac's own.
    it("holds the config of Homebrew's git", () => {
      expect(mcpProfile()).toContain('(subpath "/opt/homebrew/etc/gitconfig")');
    });
  });
});

describe.runIf(canSandbox)('a program that is to have permissions of its own', () => {
  it('is not started when the launcher is not there', async () => {
    vi.stubEnv('QUAIL_DISCLAIM_BIN', join(home, 'no-launcher'));
    const env = { PATH: '/usr/bin:/bin' };
    // One that is there, and one that comes to be there between the look for it and the start.
    for (const command of ['/usr/bin/touch', 'no-such-program']) {
      const { child, onEnded } = spawnGuarded(command, [join(home, 'started')], { env, ownPermissions: true });
      child.on('error', () => {});
      expect(await new Promise((resolve) => onEnded(resolve))).not.toBe(0);
      expect(child.spawnfile).toBe('/bin/bash');
    }
    expect(existsSync(join(home, 'started'))).toBe(false);
  });
});
