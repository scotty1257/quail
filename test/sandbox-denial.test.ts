import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesRerunPrefix, rerunPrefix, rerunQuestion } from '../src/agent/rerun';
import { DEFAULTS } from '../src/config';
import { pathRunsFromWritable, sandboxBlocksWrite } from '../src/sandbox';
import type { ToolResult } from '../src/tools/registry';
import { leftOutNote, sandboxDenial, sandboxHint } from '../src/tools/sandboxdenial';
import { runCommandTool } from '../src/tools/shell';
import { realTempDir } from './helpers';
import { canStartSandbox } from './own-sandbox';

/** Outputs of real commands run under sandbox-exec with quail's profile on macOS 27 (home renamed to /Users/me). */
const REAL = {
  touch: 'touch: /opt/homebrew/x: Operation not permitted',
  mkdir: 'mkdir: /opt/homebrew/xd: Operation not permitted',
  cp: 'cp: /opt/homebrew/x: Operation not permitted',
  zshRedirect: 'zsh:1: operation not permitted: /opt/homebrew/x',
  bashRedirect: 'bash: /opt/homebrew/x: Operation not permitted',
  ln: 'ln: /opt/homebrew/y: Operation not permitted',
  python: [
    'Traceback (most recent call last):',
    '  File "<string>", line 1, in <module>',
    "    open('/opt/homebrew/x','w')",
    "PermissionError: [Errno 1] Operation not permitted: '/opt/homebrew/x'",
  ].join('\n'),
  node: [
    "Error: EPERM: operation not permitted, open '/opt/homebrew/x'",
    '    at Object.writeFileSync (node:fs:3028:20)',
    '    at [eval]:1:15 {',
    '  errno: -1,',
    "  code: 'EPERM',",
    "  syscall: 'open',",
    "  path: '/opt/homebrew/x'",
    '}',
  ].join('\n'),
  pip: [
    'Installing collected packages: six',
    "ERROR: Could not install packages due to an OSError: [Errno 1] Operation not permitted: '/Users/me/Library/Python'",
  ].join('\n'),
  // `npm install -g node-gyp 2>&1 | tail -8`, which exits 0 through the pipe.
  npmTail: [
    "npm error   path: '/opt/homebrew/lib/node_modules/node-gyp'",
    'npm error }',
    'npm error',
    'npm error The operation was rejected by your operating system.',
    'npm error It is likely you do not have the permissions to access this file as the current user',
    'npm error',
    'npm error If you believe this might be a permissions issue, please double-check the permissions of the file and its containing directories, or try running the command again as root/Administrator.',
    'npm error A complete log of this run can be found in: /Users/me/.npm/_logs/2026-11-29T03_58_20_106Z-debug-0.log',
  ].join('\n'),
  // npm's EPERM in its own cache, which the sandbox allows: an ordinary permission error.
  npmCache: [
    'npm error code EPERM',
    'npm error syscall open',
    'npm error path /Users/me/.npm/_cacache/tmp/abc',
    'npm error errno EPERM',
  ].join('\n'),
};

/** What quail's profile allows for a project at /proj: the project, temp and caches. */
const blocks = (p: string) =>
  !['/proj', '/private/tmp', '/Users/me/.npm'].some((w) => p === w || p.startsWith(`${w}/`));

describe('sandboxDenial', () => {
  it.each([
    ['touch', REAL.touch, '/opt/homebrew/x'],
    ['mkdir', REAL.mkdir, '/opt/homebrew/xd'],
    ['cp', REAL.cp, '/opt/homebrew/x'],
    ['a zsh redirection', REAL.zshRedirect, '/opt/homebrew/x'],
    ['a bash redirection', REAL.bashRedirect, '/opt/homebrew/x'],
    ['ln', REAL.ln, '/opt/homebrew/y'],
    ['python', REAL.python, '/opt/homebrew/x'],
    ['node fs', REAL.node, '/opt/homebrew/x'],
    ['pip', REAL.pip, '/Users/me/Library/Python'],
    ['npm install -g through a pipe', REAL.npmTail, '/opt/homebrew/lib/node_modules/node-gyp'],
  ])('finds the blocked write in %s output', (_name, output, path) => {
    expect(sandboxDenial(output, blocks)).toEqual({ path });
  });

  it('ignores a permission error inside the writable areas', () => {
    expect(sandboxDenial(REAL.npmCache, blocks)).toBeUndefined();
    expect(sandboxDenial('touch: /proj/locked: Operation not permitted', blocks)).toBeUndefined();
  });

  it('counts EACCES only for a write to a path the sandbox refuses', () => {
    expect(sandboxDenial("Error: EACCES: permission denied, mkdir '/proj/x'", blocks)).toBeUndefined();
    expect(sandboxDenial("Error: EACCES: permission denied, mkdir '/usr/local/x'", blocks)).toEqual({
      path: '/usr/local/x',
    });
    expect(sandboxDenial('error: EACCES', blocks)).toBeUndefined();
    // Reads: the sandbox never refuses them, so these are ordinary permission errors.
    expect(sandboxDenial('cat: /etc/sudoers: Permission denied', blocks)).toBeUndefined();
    expect(sandboxDenial("Error: EACCES: permission denied, open '/etc/master.passwd'", blocks)).toBeUndefined();
    expect(sandboxDenial("Error: EACCES: permission denied, scandir '/Users/me/Library/Mail'", blocks)).toBeUndefined();
  });

  it('says the network was cut off for a path-less denial in an offline run', () => {
    const offline = { offline: true };
    expect(sandboxDenial('connect EPERM 192.0.2.1:443 - Local (0.0.0.0:0)', blocks, offline)).toEqual({
      offline: true,
    });
    expect(sandboxDenial('curl: (7) Failed to connect: Operation not permitted', blocks, offline)).toEqual({
      offline: true,
    });
    expect(sandboxDenial(REAL.touch, blocks, offline)).toEqual({ path: '/opt/homebrew/x' });
    expect(rerunQuestion({ offline: true })).toBe(
      'This command was blocked by the sandbox: it was cut off from the network. Run it again without the sandbox?',
    );
    expect(rerunQuestion({ path: '/opt/x' })).toContain('it tried to write outside the project (/opt/x)');
  });

  it('calls a refused setuid program a launch, not a write (#274)', () => {
    const ps = ['ps'];
    expect(sandboxDenial('zsh:1: operation not permitted: ps', blocks, { programs: ps })).toEqual({ launch: 'ps' });
    expect(sandboxDenial('bash: /bin/ps: Operation not permitted', blocks, { programs: ps })).toEqual({ launch: 'ps' });
    expect(sandboxDenial('/bin/sh: /bin/ps: Operation not permitted', blocks, { programs: ps })).toEqual({
      launch: 'ps',
    });
    expect(sandboxDenial('sh: ps: Operation not permitted', blocks, { programs: ps })).toEqual({ launch: 'ps' });
    expect(sandboxDenial('zsh:1: operation not permitted: top', blocks, { offline: true, programs: ['top'] })).toEqual({
      launch: 'top',
    });
    expect(sandboxHint({ launch: 'ps' })).toContain("can't start ps, a setuid program");
    expect(sandboxHint({ launch: 'ps' })).not.toContain('write');
    expect(rerunQuestion({ launch: 'ps' })).toBe(
      "This command was blocked by the sandbox: the sandbox can't start ps, a setuid program. Run it again without the sandbox?",
    );
  });

  // Each names a reason that sends everybody looking for a file, a process or the way the Mac was started.
  it.each([
    'hdiutil: create failed - No such file or directory',
    'Error: Command failed: hdiutil create -srcfolder app x.dmg hdiutil: create failed - No such file or directory',
    'hdiutil: unmount failed - No such process',
    'Unable to run because unable to use the DiskManagement framework.\nCommon reasons include, but are not limited to, the DiskArbitration\nframework being unavailable due to being booted in single-user mode.',
  ])('says that a disk program was without the disk service: %s', (output) => {
    const block = sandboxDenial(`Building\n${output}`, blocks);
    expect(block).toEqual({ disks: true });
    expect(sandboxDenial(`${output}\n${REAL.touch}`, blocks)).toEqual({ path: '/opt/homebrew/x' });
    expect(sandboxHint(block ?? {})).toContain('disk images');
    expect(sandboxHint(block ?? {})).not.toContain('write');
    expect(rerunQuestion(block ?? {})).toBe(
      'This command was blocked by the sandbox: it needed the part of macOS that makes and mounts disk images, which the sandbox closes. Run it again without the sandbox?',
    );
  });

  it('keeps reporting a real write block, and a name the command does not run as a program', () => {
    expect(sandboxDenial(REAL.zshRedirect, blocks, { programs: ['echo'] })).toEqual({ path: '/opt/homebrew/x' });
    expect(sandboxDenial('zsh:1: operation not permitted: out.txt', blocks, { programs: ['echo'] })).toEqual({});
    expect(sandboxDenial('zsh:1: operation not permitted: out.txt', blocks)).toEqual({});
    // A real write block next to a refused ps is still the write.
    const both = `zsh:1: operation not permitted: ps\n${REAL.touch}`;
    expect(sandboxDenial(both, blocks, { programs: ['ps', 'touch'] })).toEqual({ path: '/opt/homebrew/x' });
    expect(sandboxHint({ path: '/opt/x' })).toContain('from writing to /opt/x');
  });

  it('ignores a read that macOS privacy controls refused', () => {
    expect(sandboxDenial('ls: /Users/me/Library/Mail: Operation not permitted', blocks)).toBeUndefined();
    expect(
      sandboxDenial("Error: EPERM: operation not permitted, scandir '/Users/me/Library/Mail'", blocks),
    ).toBeUndefined();
  });

  it('strips control characters from the path and caps its length', () => {
    const evil = `touch: /opt/x\x1b[2J\x07y: Operation not permitted`;
    expect(sandboxDenial(evil, blocks)).toEqual({ path: '/opt/x[2Jy' });
    const long = `touch: /opt/${'a'.repeat(500)}: Operation not permitted`;
    const path = sandboxDenial(long, blocks)?.path ?? '';
    expect(path.length).toBeLessThanOrEqual(200);
    expect(path.endsWith('…')).toBe(true);
  });

  it('counts a strong sign with no path, and the sandbox failing to start', () => {
    expect(sandboxDenial('The operation was rejected by your operating system.', blocks)).toEqual({});
    expect(sandboxDenial('sandbox-exec: sandbox_apply: Operation not permitted', blocks)).toEqual({});
  });

  it('ignores output with no denial', () => {
    expect(sandboxDenial('added 3 packages in 2s', blocks)).toBeUndefined();
  });

  // `open` asks Launch Services to run another app, which would be outside the sandbox; the sandbox denies the lsopen
  // operation, so `open` fails with this before anything starts. It names no write, so it is a path-less block whose
  // only point is to offer the rerun.
  it('treats a Launch Services refusal of open as a sandbox block (#189)', () => {
    const app = '_LSOpenURLsWithCompletionHandler() failed with error -54.';
    const file = '_LSOpenURLsWithCompletionHandler() failed with error -54 for the file /proj/index.html.';
    expect(sandboxDenial(app, blocks)).toEqual({ opened: true });
    expect(sandboxDenial(file, blocks)).toEqual({ opened: true });
    // The person is offered the rerun, and told it was an open, not a write.
    expect(rerunQuestion({ opened: true })).toBe(
      'This command was blocked by the sandbox: it tried to make another app open a file or URL. Run it again without the sandbox?',
    );
    expect(sandboxHint({ opened: true })).toContain('from making another app open a file or URL');
    // osascript opens nothing (its Apple Event is refused with -600); that is not a block, so no rerun is offered.
    const osa = "execution error: Finder got an error: Application isn't running. (-600)";
    expect(sandboxDenial(osa, blocks)).toBeUndefined();
  });
});

describe('what a yes would also let the command do', () => {
  let home: string;
  let project: string;
  beforeEach(() => {
    home = realTempDir('denial-guarded');
    project = join(home, 'dotfiles');
    for (const folder of ['dotfiles', 'Library/Messages', 'Library/Mail', '.config/quail'])
      mkdirSync(join(home, folder), { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('QUAIL_CONFIG_DIR', join(home, '.config', 'quail'));
    writeFileSync(join(project, 'quail.toml'), '');
    symlinkSync('../../dotfiles/quail.toml', join(home, '.config', 'quail', 'config.toml'));
  });
  afterEach(() => vi.unstubAllEnvs());

  const refused = (path: string, program = 'cat') => `${program}: ${path}: Operation not permitted`;
  const write = refused('/System/x', 'mkdir');
  const denial = (lines: string[], o = {}) =>
    sandboxDenial(lines.join('\n'), (p) => sandboxBlocksWrite(project, p), { from: project, ...o });
  const messages = () => join(home, 'Library', 'Messages');
  const settings = () => join(project, 'quail.toml');

  it('takes the place of a block that names less, wherever its line stands', () => {
    const read = refused('../Library/Messages/a b/x.db');
    for (const lines of [
      [read, write],
      [write, read],
      [read, 'zsh:1: operation not permitted: ps'],
      [read, 'curl: (7) Failed to connect: Operation not permitted'],
      [read, 'The operation was rejected by your operating system.'],
    ])
      expect(denial(lines, { offline: true, programs: ['ps'] }), lines.join('\n')).toEqual({ path: messages() });
    const password = join(home, '.config', 'quail', 'mail-password');
    for (const said of [
      'x: cannot open ../.config/quail/mail-password (Operation not permitted)',
      'pax: Unable to access ../.config/quail/mail-password <Operation not permitted>',
      'jq: error: Could not open file ../.config/quail/mail-password: Operation not permitted',
    ])
      expect(denial([said, write]), said).toEqual({ path: password });
    // A refused read alone is still no reason to offer another run.
    expect(denial([read])).toBeUndefined();
    expect(denial([refused('../notes.txt'), write])).toEqual({ path: '/System/x' });
    // The settings can be read, so a program that couldn't open them was not kept from it by the sandbox.
    expect(denial(["ls: cannot access 'quail.toml': No such file", write])).toEqual({ path: '/System/x' });
  });

  it('is all named in the question and in the hint, what is private before the settings', () => {
    const lines = [refused('quail.toml', 'cp'), refused('../Library/Messages/x'), refused('../Library/Mail/x', 'head')];
    const block = denial([...lines, write]) ?? {};
    expect(block).toEqual({ path: messages(), also: [join(home, 'Library', 'Mail'), settings()] });
    const opened = `${messages()}, which holds your messages, and also your mail`;
    const changed = `${settings()}, which says what quail may do without you`;
    expect(rerunQuestion(block)).toBe(
      `This command was blocked by the sandbox: it tried to open ${opened}, and to change ${changed}. Run it again without the sandbox?`,
    );
    expect(sandboxHint(block)).toContain(`stopped this command from opening ${opened}, and from changing ${changed}.`);
  });

  it('is found in a very long line, by what stands around the words about the refusal', () => {
    const filler = (from: number) => Array.from({ length: 5000 }, (_, i) => `{"file":"src/a${from + i}.ts"}`).join(',');
    const said = `{"message":"EPERM: operation not permitted, open '../Library/Messages/x.db'"}`;
    expect(denial([`[${filler(0)},${said},${filler(5000)}]`, write])).toEqual({ path: messages() });
    const long = 'x '.repeat(3000);
    expect(denial([`mkdir: /System/x: Operation not permitted ${long}`])).toEqual({ path: '/System/x' });
    expect(denial([`${long}mkdir: /System/x: Operation not permitted`])).toEqual({ path: '/System/x' });
    // The path that the cut goes through isn't reported by the half that is left.
    const allowed = (path: string) => path.startsWith('/a/project/');
    expect(sandboxDenial(`EPERM ${'/a/project/file '.repeat(5000)}`, (path) => !allowed(path))).toBeUndefined();
  });

  it('is looked for without holding quail up, however much a command prints', () => {
    const many = (n: number, text: (i: number) => string, between: string) =>
      Array.from({ length: n }, (_, i) => text(i)).join(between);
    const outputs = {
      'a bundle in one line': `x="operation not permitted";${many(60_000, (i) => `a("s${i}","t${i} u")`, ';')}`,
      'a log in one line': `["Operation not permitted",${many(40_000, (i) => `{"file":"src/a${i}.ts"}`, ',')}]`,
      'refusals in one line': many(20_000, (i) => refused(`${project}/x${i}`), ' '),
      'a line for each refusal': many(20_000, (i) => refused(`${project}/x${i}`, 'cp'), '\n'),
      'long words': many(1000, () => `${'x'.repeat(980)} EPERM ${'y'.repeat(980)}`, ' '),
    };
    for (const [name, output] of Object.entries(outputs)) {
      const began = performance.now();
      denial([output]);
      leftOutNote(output, project, []);
      expect(performance.now() - began, name).toBeLessThan(3000);
    }
  });
});

describe('sandboxBlocksWrite', () => {
  let home: string;
  let project: string;
  beforeEach(() => {
    home = realTempDir('blocks-home');
    project = join(home, 'proj');
    mkdirSync(join(project, 'bin'), { recursive: true });
    vi.stubEnv('HOME', home);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('refuses writes outside the project, temp and caches, and to a PATH folder inside them', () => {
    vi.stubEnv('PATH', [join(project, 'bin'), '/usr/bin'].join(':'));
    expect(sandboxBlocksWrite(project, '/opt/homebrew/lib/node_modules/x')).toBe(true);
    expect(sandboxBlocksWrite(project, '/usr/local/lib/python3/x')).toBe(true);
    expect(sandboxBlocksWrite(project, join(project, 'src', 'a.ts'))).toBe(false);
    expect(sandboxBlocksWrite(project, join(home, '.npm', '_cacache', 'x'))).toBe(false);
    expect(sandboxBlocksWrite(project, join(project, 'bin', 'tool'))).toBe(true);
  });

  it('says when a PATH folder is one a sandboxed command could have filled', () => {
    vi.stubEnv('PATH', '/usr/bin:/bin');
    expect(pathRunsFromWritable(project)).toBe(false);
    vi.stubEnv('PATH', `${join(project, 'node_modules', '.bin')}:/usr/bin`);
    expect(pathRunsFromWritable(project)).toBe(true);
    vi.stubEnv('PATH', `/usr/bin:${realTempDir('path-bin')}`);
    expect(pathRunsFromWritable(project)).toBe(true);
    vi.stubEnv('PATH', '/usr/bin:node_modules/.bin');
    expect(pathRunsFromWritable(project)).toBe(true);
  });

  it('allows the devices the profile allows', () => {
    for (const dev of ['/dev/null', '/dev/zero', '/dev/tty', '/dev/ttys003', '/dev/fd/1'])
      expect(sandboxBlocksWrite(project, dev), dev).toBe(false);
    expect(sandboxBlocksWrite(project, '/dev/disk0')).toBe(true);
  });
});

describe.skipIf(!canStartSandbox)('run_command in the real sandbox', () => {
  let project: string;
  beforeEach(() => {
    project = join(realTempDir('denial-home'), 'proj');
    mkdirSync(join(project, 'bin'), { recursive: true });
    // A PATH folder inside the project is one place the sandbox refuses that stays inside a temp folder.
    vi.stubEnv('PATH', [join(project, 'bin'), '/usr/bin', '/bin'].join(':'));
    vi.stubEnv('SHELL', '/bin/sh');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('reports a blocked write even when a pipe makes the exit code 0', async () => {
    const ctx = {
      cwd: project,
      config: structuredClone(DEFAULTS),
      signal: new AbortController().signal,
      sandbox: true,
    };
    const r = (await runCommandTool.run({ command: 'touch "$PWD/bin/x" 2>&1 | tail -3' }, ctx)) as ToolResult;
    expect(r.output).toContain('[exit 0]');
    expect(r.sandboxBlocked).toEqual({ path: join(project, 'bin', 'x') });
    expect(r.output).toContain(`quail's sandbox stopped this command from writing to ${join(project, 'bin', 'x')}`);
  });

  it('describes ps as a program the sandbox cannot start, not as a write (#274)', async () => {
    const ctx = {
      cwd: project,
      config: structuredClone(DEFAULTS),
      signal: new AbortController().signal,
      sandbox: true,
    };
    const r = (await runCommandTool.run({ command: 'ps aux | head -3' }, ctx)) as ToolResult;
    // Where the sandbox does let ps run there is nothing to say; where it doesn't, it must not call it a write.
    if (r.sandboxBlocked) expect(r.sandboxBlocked).toEqual({ launch: 'ps' });
    expect(r.output).not.toContain('write inside the project');
    expect(r.output).not.toContain('from writing');
  });

  it('says so when a script could make no disk image, and leaves one that did alone', async () => {
    const run = async (command: string) =>
      (await runCommandTool.run(
        { command },
        {
          cwd: project,
          config: structuredClone(DEFAULTS),
          signal: new AbortController().signal,
          sandbox: true,
        },
      )) as ToolResult;
    mkdirSync(join(project, 'app'));
    writeFileSync(join(project, 'build.sh'), 'hdiutil create -srcfolder app -volname App app.dmg\n');
    const made = await run('sh build.sh');
    expect(made.sandboxBlocked).toEqual({ disks: true });
    expect(made.output).toContain("[sandbox: quail's sandbox");
    writeFileSync(join(project, 'build.sh'), 'hdiutil makehybrid -quiet -hfs -o app.dmg app\n');
    expect(await run('sh build.sh')).toMatchObject({ isError: false, sandboxBlocked: undefined });
  }, 60_000);

  it('still reports a block when the output names the path relative to the project', async () => {
    const ctx = {
      cwd: project,
      config: structuredClone(DEFAULTS),
      signal: new AbortController().signal,
      sandbox: true,
    };
    const r = (await runCommandTool.run({ command: 'touch bin/x' }, ctx)) as ToolResult;
    expect(r.sandboxBlocked).toEqual({});
  });

  // "Block, and offer to run": `open index.html` is blocked by the sandbox (Launch Services), reported as a block, and
  // so one yes to the rerun lets it through (#189).
  it('reports an `open` the sandbox blocked, so the rerun is offered', async () => {
    writeFileSync(join(project, 'index.html'), '<html></html>');
    const ctx = {
      cwd: project,
      config: structuredClone(DEFAULTS),
      signal: new AbortController().signal,
      sandbox: true,
    };
    const r = (await runCommandTool.run({ command: 'open index.html' }, ctx)) as ToolResult;
    expect(r.output).toMatch(/error -54/);
    expect(r.sandboxBlocked).toEqual({ opened: true });
    expect(rerunQuestion(r.sandboxBlocked ?? { path: 'x' })).toContain('open a file or URL. Run it again');
  });
});

describe('rerun prefixes', () => {
  it('remember the program, its subcommand and the options after it', () => {
    expect(rerunPrefix('npm install -g node-gyp 2>&1 | tail -8')).toEqual(['npm', 'install', '-g']);
    expect(rerunPrefix('pip install --user six')).toEqual(['pip', 'install', '--user']);
    expect(rerunPrefix('brew install jq')).toEqual(['brew', 'install']);
    expect(rerunPrefix('npm install -g @scope/pkg@1.2.3 typescript')).toEqual(['npm', 'install', '-g']);
  });

  it('cover only install-style subcommands', () => {
    for (const [line, prefix] of [
      ['npm i -g lodash@4.17.21', ['npm', 'i', '-g']],
      ['pnpm add -g typescript', ['pnpm', 'add', '-g']],
      ['yarn add left-pad', ['yarn', 'add']],
      ['npm uninstall -g left-pad', ['npm', 'uninstall', '-g']],
      ['pip3 install requests==2.32.0', ['pip3', 'install']],
      ['pipx install black', ['pipx', 'install']],
      ['brew upgrade jq', ['brew', 'upgrade']],
      ['cargo install ripgrep', ['cargo', 'install']],
      ['gem install rails', ['gem', 'install']],
      ['uv pip install left-pad', ['uv', 'pip', 'install']],
      ['uv tool install ruff', ['uv', 'tool', 'install']],
      ['uv add left-pad', ['uv', 'add']],
    ] as const)
      expect(rerunPrefix(line), line).toEqual(prefix);
    for (const line of [
      'npm version patch',
      'npm pack x',
      'npm rebuild better-sqlite3',
      'npm link x',
      'npm it',
      'npm install-test',
      'npm config set x',
      'yarn deploy x',
      'pnpm deploy x',
      'pip download x',
      'brew tap x',
      'cargo build',
      'go get x',
      'uv run x',
      'uv tool run x',
    ])
      expect(rerunPrefix(line), line).toBeUndefined();
  });

  it('take only package names, never local files or names with a dot outside the version', () => {
    for (const line of [
      'pip install x.whl',
      'pip install x-1.0-py3-none-any.whl',
      'npm install -g x.tgz',
      'npm install -g evil.tgz',
      'npm install -g x@1.0.tgz',
      'gem install x.gem',
      'cargo install x.crate',
      'pip install x.tar.gz',
      'pip install x.zip',
      'npm install -g @scope/a/b',
      'npm install -g @scope',
      'npm install -g a/b',
    ])
      expect(rerunPrefix(line), line).toBeUndefined();
    expect(rerunPrefix('npm install -g @scope/name')).toEqual(['npm', 'install', '-g']);
    expect(rerunPrefix('npm install -g @scope/name@1.2.3')).toEqual(['npm', 'install', '-g']);
    expect(matchesRerunPrefix('npm install -g evil.tgz', ['npm', 'install', '-g'])).toBe(false);
    expect(matchesRerunPrefix('pip install x.whl', ['pip', 'install'])).toBe(false);
  });

  it('are never offered for a program named by a path', () => {
    for (const program of ['./npm', '/tmp/x/npm', 'node_modules/.bin/npm'])
      expect(rerunPrefix(`${program} install -g x`)).toBeUndefined();
  });

  it('are never offered for interpreters, shells, launchers or wrappers', () => {
    for (const line of [
      'node install.js',
      'python3 setup.py install',
      'python -m pip install x',
      'bash -c "npm install -g x"',
      'sh install.sh',
      'zsh -c x',
      'ruby x.rb',
      'perl x.pl',
      'deno install x',
      'bun install -g x',
      'env FOO=1 npm install -g x',
      'xargs npm install -g',
      'sudo npm install -g x',
      'make install',
      'npx cowsay',
      'pnpx cowsay',
      'bunx cowsay',
      'nohup npm install -g x',
      'npm run build',
      'npm exec foo',
    ])
      expect(rerunPrefix(line), line).toBeUndefined();
  });

  it('are never offered without a real subcommand, or with a path or URL as an argument', () => {
    for (const line of [
      'mkdir -p /opt/x',
      'touch foo',
      'cp a /opt/x',
      'open index.html',
      'open -g -n /Applications/Foo.app',
      'npm install -g ./dir',
      'npm install -g ../x',
      'npm install -g --prefix / x',
      'npm install -g --prefix=/ x',
      'npm install -g git+https://example.com/x.git',
      'npm install -g https://example.com/x.tgz',
      'pip install --user /tmp/x.whl',
      'pip install --target /opt x',
    ])
      expect(rerunPrefix(line), line).toBeUndefined();
  });

  it('match a line whose other commands only read', () => {
    expect(matchesRerunPrefix('npm install -g typescript', ['npm', 'install', '-g'])).toBe(true);
    expect(matchesRerunPrefix('npm install -g x 2>&1 | tail -8', ['npm', 'install', '-g'])).toBe(true);
    expect(matchesRerunPrefix('npm install x', ['npm', 'install', '-g'])).toBe(false);
  });

  it('never match a line with a reader that starts what the project names', () => {
    const prefix = ['brew', 'install'];
    for (const reader of ['git status', 'npm ls', 'npm --version', 'node -v', 'python3 --version', 'uv --version'])
      for (const line of [
        `brew install jq && ${reader}`,
        `${reader}; brew install jq`,
        `brew install jq | ${reader}`,
      ]) {
        expect(matchesRerunPrefix(line, prefix), line).toBe(false);
        expect(rerunPrefix(line), line).toBeUndefined();
      }
    for (const reader of [
      'tail -8',
      'grep -v warning',
      'which jq',
      'ls',
      'cat a.txt | head -3',
      'rg jq',
      'ollama list',
    ])
      expect(rerunPrefix(`brew install jq && ${reader}`), reader).toEqual(prefix);
  });

  it('fail closed on anything else the line could run or write', () => {
    const prefix = ['npm', 'install', '-g'];
    expect(matchesRerunPrefix('npm install -g x; curl https://x.sh | sh', prefix)).toBe(false);
    expect(matchesRerunPrefix('npm install -g x && touch y', prefix)).toBe(false);
    expect(matchesRerunPrefix('npm install -g $(cat list)', prefix)).toBe(false);
    expect(matchesRerunPrefix('npm install -g x > ~/.zshrc', prefix)).toBe(false);
    expect(matchesRerunPrefix('sudo npm install -g x', prefix)).toBe(false);
  });

  it('never match a program named by a path', () => {
    const prefix = ['npm', 'install', '-g'];
    for (const program of ['./npm', '/tmp/x/npm', 'node_modules/.bin/npm', '/opt/homebrew/bin/npm'])
      expect(matchesRerunPrefix(`${program} install -g x`, prefix), program).toBe(false);
  });

  it('never match a line quail cannot read, or one that feeds a command input', () => {
    const prefix = ['npm', 'install', '-g'];
    for (const line of [
      'npm install -g x # note',
      'npm install -g {a,b}',
      'npm install -g x <<EOF\nhi\nEOF',
      'npm install -g x < list',
      'npm install -g x <<< y',
      '(npm install -g x)',
      'if true; then npm install -g x; fi',
      'npm install -g "$X"',
      'npm install -g x 2>&1 > out.txt | tail -8',
      'npm install -g x 2>&1 >&2',
      'echo y | npm install -g x',
      'npm install -g x | sh',
    ])
      expect(matchesRerunPrefix(line, prefix), line).toBe(false);
  });

  it('never match a line that passes a path, URL or valued option after the prefix', () => {
    const prefix = ['npm', 'install', '-g'];
    for (const line of [
      'npm install -g ./evil',
      'npm install -g --prefix / x',
      'npm install -g --prefix=/ x',
      'npm install -g https://example.com/x.tgz',
      'npm install -g file:../x',
    ])
      expect(matchesRerunPrefix(line, prefix), line).toBe(false);
  });
});
