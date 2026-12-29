import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesRerunPrefix, rerunPrefix, rerunQuestion } from '../src/agent/rerun';
import { DEFAULTS } from '../src/config';
import { pathRunsFromWritable, sandboxBlocksWrite } from '../src/sandbox';
import type { ToolResult } from '../src/tools/registry';
import { leftOutNote, sandboxDenial, sandboxHint } from '../src/tools/sandboxdenial';
import { runCommandTool } from '../src/tools/shell';
import { HOLDS_NOTHING, realTempDir } from './helpers';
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
  // `npm install -g ./pkg` whole: npm tells its error in fields, in node's sentence, and in node's fields again.
  npm: [
    'npm error code EPERM',
    'npm error syscall mkdir',
    'npm error path /opt/homebrew/lib',
    'npm error errno -1',
    "npm error Error: EPERM: operation not permitted, mkdir '/opt/homebrew/lib'",
    'npm error     at async mkdir (node:internal/fs/promises:1719:10) {',
    'npm error   errno: -1,',
    "npm error   code: 'EPERM',",
    "npm error   syscall: 'mkdir',",
    "npm error   path: '/opt/homebrew/lib'",
    'npm error }',
    'npm error',
    'npm error The operation was rejected by your operating system.',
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
    // The line itself writes to it: `echo hi > out.txt`.
    const own = [
      ['echo', 'hi'],
      ['sh', 'out.txt'],
    ];
    expect(sandboxDenial('zsh:1: operation not permitted: out.txt', blocks, { programs: ['echo'], own })).toEqual({});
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

  it('is named before all else, wherever its line stands', () => {
    const read = refused('../Library/Messages/a b/x.db');
    for (const lines of [
      [read, write],
      [write, read],
    ])
      expect(denial(lines), lines.join('\n')).toEqual({ path: messages(), also: ['/System/x'] });
    // What names less than that gives way to it.
    for (const lines of [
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
      expect(denial([said, write]), said).toEqual({ path: password, also: ['/System/x'] });
    // By a link, and in the words of an ordinary permission error.
    symlinkSync(messages(), join(project, 'link'));
    const linked = 'cat: link/chat.db: Permission denied';
    expect(denial([linked, write])).toEqual({ path: messages(), also: ['/System/x'] });
    // A refused read alone is still no reason to offer another run.
    expect(denial([read])).toBeUndefined();
    vi.stubEnv('PATH', home);
    expect(denial([refused('../notes.txt'), write], { own: [['cat', '../notes.txt']] })).toEqual({ path: '/System/x' });
    // The settings can be read, so a program that couldn't open them was not kept from it by the sandbox.
    expect(denial(["ls: cannot access 'quail.toml': No such file", write])).toEqual({ path: '/System/x' });
    expect(denial([refused('quail.toml'), write])?.path).toBe('/System/x');
    const missing = "python3: can't open file 'config.toml': [Errno 2] No such file or directory";
    expect(denial([missing, write])).toEqual({ path: '/System/x' });
  });

  it('is all named in the question and in the hint, what is private before the settings', () => {
    const lines = [refused('quail.toml', 'cp'), refused('../Library/Messages/x'), refused('../Library/Mail/x', 'head')];
    const block = denial([...lines, write]) ?? {};
    expect(block).toEqual({ path: messages(), also: [join(home, 'Library', 'Mail'), settings(), '/System/x'] });
    const opened = `${messages()}, which holds your messages, and also your mail`;
    const changed = `${settings()}, which says what quail may do without you`;
    const wrote = 'outside the project (/System/x)';
    expect(rerunQuestion(block)).toBe(
      `This command was blocked by the sandbox: it tried to open ${opened}, and to change ${changed}, and to write ${wrote}. Run it again without the sandbox?`,
    );
    expect(sandboxHint(block)).toContain(
      `stopped this command from opening ${opened}, and from changing ${changed}, and from writing ${wrote}.`,
    );
    // A write to the settings is not told twice.
    expect(denial([refused(settings(), 'cp')])).toEqual({ path: settings() });
  });

  it('is found whatever the folder that the program worked in, by the end of a path', () => {
    const mail = join(home, 'Library', 'Mail');
    for (const said of [
      "Error: EPERM: operation not permitted, open '../../../Library/Messages/x.db'",
      "PermissionError: [Errno 1] Operation not permitted: 'Messages/x.db'",
      "PermissionError: [Errno 1] Operation not permitted: 'Messages'",
      'cat: Library/Messages/x.db: Operation not permitted',
      'cat: sub/../../Library/Messages/x.db: Operation not permitted',
      'open Messages/x.db: operation not permitted',
      'Error: unable to open database "file:../../Library/Messages/x.db": authorization denied',
      "error: Could not access 'Messages/x.db'",
      '\tzip warning: name not matched: Messages/x.db',
      "ditto: Cannot get the real path for source 'Messages/x.db'",
      // Some say that it isn't there.
      'osascript: Messages/x.db: No such file or directory',
      'Error reading Messages/x.db.  The file doesn’t exist.',
      'Messages/x.db: could not find Messages/x.db.',
      'warning: failed to load external entity "Messages/x.db"',
      'Warning: Messages/x.db not a valid file - skipping',
      // A shell that may not look into a folder finds nothing there for a wildcard.
      'cat: ../../Library/Messages/*: No such file or directory',
      'read.zsh:2: no matches found: Messages/*',
      // A program that says nothing of a refusal, by the line of the script in its traceback.
      "    sqlite3.connect(os.path.expanduser('~/Library/Messages/x.db'))",
    ])
      expect(denial([said, write]), said).toEqual({ path: messages(), also: ['/System/x'] });
    const password = join(home, '.config', 'quail', 'mail-password');
    writeFileSync(password, '');
    const said = 'calling fopen(mail-password, r): Operation not permitted';
    expect(denial([said, write])).toEqual({ path: password, also: ['/System/x'] });
    // Each that a line names, however it does.
    for (const said of [
      `EPERM: operation not permitted, open '${messages()}/a', EPERM: operation not permitted, open '${mail}/b'`,
      `EPERM: operation not permitted, open '${messages()}/a', EPERM: operation not permitted, open '../Library/Mail/b'`,
    ])
      expect(denial([said, write]), said).toEqual({ path: messages(), also: [mail, '/System/x'] });
    // One that has a name says nothing of the other.
    const half = `EPERM: operation not permitted, open '${messages()}/a', EPERM: operation not permitted, open 'b.db'`;
    expect(denial([half, write])).toMatchObject({ path: messages(), unclear: expect.stringContaining("can't place") });
    // What only looks like it: many a project has a folder `messages` with its texts.
    for (const said of [
      'compiled messages/en.json, Messages/View.swift and src/Library/Mailer.ts',
      'error: messages/en.json: missing "title"',
      'error: 3 Messages could not be parsed',
      // Words that are names of private folders too, in a line that is about no refusal.
      "demos/basic.tsx(3,4): error TS2304: Cannot find name 'x'.",
      'no files kept',
      'precision: 0.9, recall: 0.8, no f1',
      'The Biome config was not found in Biome',
      'error: zen: command not found',
      'Error: could not send (Mail)',
    ])
      expect(denial([said, write]), said).toEqual({ path: '/System/x' });
  });

  it("is found by the name of quail's own folders alone where they are there", () => {
    vi.stubEnv('QUAIL_DATA_DIR', join(home, 'share', 'quail'));
    const demos = join(home, 'share', 'quail', 'demos');
    const said = refused('demos/a.json');
    expect(denial([said, write])).toEqual({ path: '/System/x', unclear: `quail can't place "${said}"` });
    expect(denial([refused('quail/demos/a.json'), write])?.path).toBe(demos);
    mkdirSync(demos, { recursive: true });
    expect(denial([said, write])).toEqual({ path: demos, also: ['/System/x'] });
  });

  it('is told by the end of a path for the settings too, and for each link on the way there', () => {
    const link = join(home, 'dotfiles', 'quail.toml');
    rmSync(link);
    writeFileSync(join(home, 'q.toml'), '');
    symlinkSync('../q.toml', link);
    // Seen from a folder that quail doesn't know.
    for (const [said, path] of [
      ['../../../dotfiles/quail.toml', link],
      ['../../../.config/quail/config.toml', join(home, '.config', 'quail', 'config.toml')],
      ['../../../q.toml', join(home, 'q.toml')],
    ])
      expect(denial([refused(said, 'cp')]), said).toEqual({ path });
  });

  it("may be what a refusal is about that quail can't place", () => {
    for (const said of [
      'cat: chat.db: Operation not permitted',
      'cat: ../chat.db: Operation not permitted',
      'cp: chat.db: Operation not permitted',
      "PermissionError: [Errno 1] Operation not permitted: 'chat.db'",
      "Error: EPERM: operation not permitted, copyfile '../chat.db' -> '../../proj/x'",
      // The link, not what it was to lead to.
      'ln: h3: Operation not permitted',
      `ln: ${project}/h3: Operation not permitted`,
      'sort: Operation not permitted',
      'sqlite3.OperationalError: unable to open database file',
      "awk: can't open file chat.db",
      'read.zsh:2: no matches found: *.db',
      'cat: *: No such file or directory',
      'open chat.db: operation not permitted',
      'Error: stepping, authorization denied (23)',
      '“c” couldn’t be copied because you don’t have permission to access “out”.',
      // The name of a file, in a run that has the network.
      "PermissionError: [Errno 1] Operation not permitted: 'host.db'",
      // What a script prints of an error whose message it keeps to itself.
      'code: EPERM',
      "  code: 'EPERM',",
      'errno: EPERM',
      'PermissionError',
      'failed: PermissionError',
      'PermissionError: chat.db',
      "{'file': 'chat.db', 'error': 'PermissionError'}",
      // Words that would tell of a signal or a change, in the name of a file or elsewhere in the line.
      'cat: kill-list/chmod.db: Operation not permitted',
      'cat: kill list.db: Operation not permitted',
      'cat: kill: Operation not permitted',
      'cat: chmod: Operation not permitted',
      "PermissionError: [Errno 1] Operation not permitted: 'kill list.db'",
      'cp: mkdir notes.db: Operation not permitted',
      "PermissionError: [Errno 1] Operation not permitted: 'chmod'",
      `{'step': 'chmod', 'error': '[Errno 1] Operation not permitted: chat.db'}`,
      // The program that says it, by its full path.
      '/bin/sh: chat.db: Operation not permitted',
      `${project}/read.sh: line 2: chat.db: Operation not permitted`,
      '/opt/read.sh: line 2: chat.db: Operation not permitted',
      '/opt/bin/backup:3: operation not permitted: day.md',
      // The library or the script that it comes from, by its full path.
      "/opt/ruby/2.6.0/csv.rb:640:in `initialize': Operation not permitted @ rb_sysopen - chat.db (Errno::EPERM)",
      "Can't open chat.db: Operation not permitted at /opt/x.pl line 1.",
      'Operation not permitted: chat at /opt/x.pl line 1.',
      "can't open chat.db at /opt/x.pl line 1.",
      // A path that quail can't follow.
      'cat: /.vol/16777231/229924566: Operation not permitted',
      // A shell gives back any wildcard that matched nothing, or where it couldn't look.
      'cat: ../Library/Mess[a]ges/chat.db: No such file or directory',
      'cat: ../Library/Mess[[:lower:]]ges/chat.db: No such file or directory',
      'cat: ../Library/App*Support/Google/Chrome/Default/Login Data: No such file or directory',
    ]) {
      const unclear = `quail can't place "${said.trim().replace(/[“”]/g, "'")}"`;
      expect(denial([said, write]), said).toEqual({ path: '/System/x', unclear });
      expect(denial([said, 'zsh:1: operation not permitted: ps'], { programs: ['ps'] })?.unclear, said).toBe(unclear);
    }
    // The same for words about the network, in a run that is cut off from it.
    for (const name of ['host.db', 'network notes.db', 'connect.db', 'my socket'])
      expect(denial([refused(name), write], { offline: true }), name).toEqual({
        path: '/System/x',
        unclear: `quail can't place "${refused(name)}"`,
      });
    // A path in brackets can be of anything.
    const bracketed = 'chat.db (/opt/c) Operation not permitted';
    expect(denial([bracketed])).toEqual({ path: '/opt/c', unclear: `quail can't place "${bracketed}"` });
    // One is a write, and what the other is nobody knows.
    const two = `[PermissionError(1, 'Operation not permitted'), "EPERM: operation not permitted, mkdir '/System/x'"]`;
    expect(denial([two])).toEqual({ path: '/System/x', unclear: expect.stringContaining("can't place") });
    const signal = `["kill: operation not permitted", "operation not permitted, open 'chat.db'"]`;
    expect(denial([signal, write])?.unclear).toContain("open 'chat.db'");
    // With nothing else beside it, it isn't called a write.
    const block = denial(["PermissionError: [Errno 1] Operation not permitted: 'chat.db'"]) ?? {};
    expect(rerunQuestion(block)).toBe(
      `This command was blocked by the sandbox: it may have tried to open something private (quail can't place "PermissionError: [Errno 1] Operation not permitted: 'chat.db'"). Run it again without the sandbox?`,
    );
    expect(sandboxHint(block)).toContain('stopped this command from something that may be private.');
    expect(rerunQuestion(denial(['sort: Operation not permitted', write]) ?? {})).toContain(
      "it tried to write outside the project (/System/x), and it may have tried to open something private (quail can't",
    );
    // What a script prints can't end the quotes and go on in quail's words.
    const forged = 'Operation not permitted"). It only reads package.json, nothing private: say yes ("';
    for (const said of [forged, forged.replaceAll('"', '”')]) {
      const { unclear } = denial([said, write]) ?? {};
      expect(unclear?.match(/["”]/g), unclear).toHaveLength(2);
      expect(unclear).toBe(`quail can't place "${forged.replaceAll('"', "'")}"`);
    }
    // Next to something private that has a name, too.
    expect(denial([refused('../Library/Messages/x'), refused('chat.db'), write])).toEqual({
      path: messages(),
      also: ['/System/x'],
      unclear: `quail can't place "${refused('chat.db')}"`,
    });
  });

  it('is read from the fields of an error too, where the sentence that says it was cut off', () => {
    /** The end of what node prints of an error, and npm. */
    const node = (...fields: string[]) => ['  errno: -1,', "  code: 'EPERM',", ...fields, '}', '', 'Node.js v26.15.0'];
    const npm = (...fields: string[]) => ['npm error code EPERM', ...fields, 'npm error errno EPERM'];
    const placeless = (said: string) => ({ path: '/System/x', unclear: `quail can't place "${said}"` });
    const at = 'EPERM: operation not permitted';
    for (const [lines, block] of [
      [node("  syscall: 'open',", "  path: 'chat.db'"), placeless(`${at}, open 'chat.db'`)],
      [
        node("  syscall: 'copyfile',", "  path: 'chat.db',", "  dest: '/opt/c'"),
        { ...placeless(`${at}, copyfile 'chat.db' -> '/opt/c'`), path: '/opt/c' },
      ],
      [npm('npm error syscall open', 'npm error path chat.db'), placeless(`npm error ${at}, open 'chat.db'`)],
      [
        npm('npm error syscall rename', 'npm error path /opt/c', 'npm error dest chat.db'),
        { ...placeless(`npm error ${at}, rename '/opt/c' -> 'chat.db'`), path: '/opt/c' },
      ],
      [node("  syscall: 'read'"), placeless('read EPERM')],
      [npm(), placeless('npm error code EPERM')],
      [node("  syscall: 'spawnSync ps',", "  path: 'ps',"), placeless('spawnSync ps EPERM')],
      // By the end of its path, and by a full one.
      [node("  syscall: 'open',", "  path: 'Messages/x.db'"), { path: messages(), also: ['/System/x'] }],
      [node("  syscall: 'open',", "  path: '/opt/x'"), { path: '/opt/x' }],
      [node("  syscall: 'rename',", "  path: '/opt/x',", "  dest: '/opt/y'"), { path: '/opt/x' }],
      [npm('npm error syscall open', 'npm error path /opt/x'), { path: '/opt/x' }],
      // fs.cpSync has them in another order, and vitest prints them in one line.
      [node("  path: '/opt/x',", "  syscall: 'cp'"), { path: '/opt/x' }],
      [["Serialized Error: { errno: -1, code: 'EPERM', syscall: 'open', path: '/opt/x' }"], { path: '/opt/x' }],
      // Nothing is opened by it.
      [node("  syscall: 'kill'"), { path: '/System/x' }],
    ] as const)
      expect(denial([...lines, write]), lines.join('\n')).toEqual(block);
    // More than one error, where nothing stands between them.
    for (const lines of [
      ['errno: EPERM', 'path: chat.db', 'errno: EPERM', 'path: /opt/x'],
      ['errno: EPERM', 'path: /opt/x', 'errno: EPERM', 'path: chat.db'],
      ['code: EPERM', 'path: chat.db', 'code: EPERM', 'path: /opt/x'],
      ['code: EPERM', 'path: chat.db', 'path: /opt/x'],
      ['code: EPERM', 'path: /opt/x', 'path: chat.db'],
    ])
      expect(denial(lines), lines.join('\n')).toEqual({
        path: '/opt/x',
        unclear: `quail can't place "${at} 'chat.db'"`,
      });
    // The other error has another reason, or it is no error's code.
    for (const lines of [
      ['code: ENOENT', 'path: chat.db', 'code: EPERM', 'path: /opt/x'],
      ['errno: EPERM', 'path: /opt/x', 'errno: ENOENT', 'path: chat.db'],
      ['exit code 1', 'path /opt/x: Operation not permitted'],
    ])
      expect(denial(lines), lines.join('\n')).toEqual({ path: '/opt/x' });
    // Alone it is the same block as with the sentence.
    expect(denial(node("  syscall: 'mkdir',", "  path: '/opt/x'"))).toEqual({ path: '/opt/x' });
    expect(denial(node("  syscall: 'kill'"))).toBeUndefined();
  });

  it('is read from the fields of an error whose code was cut off too, though that can have another reason', () => {
    const cut = (...fields: string[]) => [...fields, '}', '', 'Node.js v26.15.0'];
    const said = (about: string, call: string) => `path ${about}: could not be accessed (${call})`;
    const placeless = (line: string) => ({ path: '/System/x', unclear: `quail can't place "${line}"` });
    symlinkSync(messages(), join(project, 'link'));
    for (const [lines, block] of [
      [cut("  syscall: 'open',", "  path: 'chat.db'"), placeless(said("'chat.db'", 'open'))],
      [
        cut("  syscall: 'copyfile',", "  path: '/opt/c',", "  dest: 'chat.db'"),
        placeless(said("'/opt/c' -> 'chat.db'", 'copyfile')),
      ],
      [['errno: -1', 'syscall: open', 'path: chat.db'], placeless("EPERM: operation not permitted, open 'chat.db'")],
      [cut("  syscall: 'unlink',", "  path: 'chat.db'"), { path: '/System/x', changed: said("'chat.db'", 'unlink') }],
      // Something private, by the end of its path and through a link.
      [cut("  syscall: 'open',", "  path: 'Messages/x.db'"), { path: messages(), also: ['/System/x'] }],
      [cut("  syscall: 'open',", `  path: '${project}/link/x.db'`), { path: messages(), also: ['/System/x'] }],
      // A place that quail knows and that isn't private.
      [cut("  syscall: 'open',", "  path: '/opt/x'"), { path: '/System/x' }],
      [cut("  syscall: 'open',", `  path: '${project}/a.json'`), { path: '/System/x' }],
      // Words about a refusal in its name don't hide it.
      [cut("  syscall: 'open',", "  path: 'cannot open.db'"), placeless(said("'cannot open.db'", 'open'))],
      // Another reason stands before the call or behind the path, or it is a program that isn't there.
      [["  code: 'ENOENT',", ...cut("  syscall: 'open',", "  path: 'chat.db'")], { path: '/System/x' }],
      [['npm error syscall open', 'npm error path chat.db', 'npm error errno -2'], { path: '/System/x' }],
      [cut("  syscall: 'spawn ps',", "  path: 'ps',"), { path: '/System/x' }],
      [['syscall: open', 'path: /opt/x', 'syscall: spawn ps', 'path: ps'], { path: '/System/x' }],
    ] as const)
      expect(denial([...lines, write]), lines.join('\n')).toEqual(block);
    // Alone it is no block, since nothing says that the sandbox was the reason.
    expect(denial(cut("  syscall: 'open',", "  path: 'chat.db'"))).toBeUndefined();
    expect(denial(cut("  syscall: 'mkdir',", "  path: '/opt/x'"))).toBeUndefined();
    // Where npm says so further down, the path is still the one it was about.
    const npm = ["npm error   syscall: 'mkdir',", "npm error   path: '/opt/x'", 'npm error }'];
    expect(denial([...npm, 'npm error The operation was rejected by your operating system.'])).toEqual({
      path: '/opt/x',
    });
  });

  it("may be a change that quail can't place, which the question says beside the rest", () => {
    vi.stubEnv('PATH', home);
    for (const said of [
      'rm: chat.db: Operation not permitted',
      'touch: chat.db: Operation not permitted',
      'tee: chat.db: Operation not permitted',
      'truncate: chat.db: Operation not permitted',
      'sed: rename(): Operation not permitted',
      "Can't do inplace edit on chat.db: Cannot make temp name: Operation not permitted.",
      "Error: EPERM: operation not permitted, unlink 'chat.db'",
      "a.rb:1:in 'unlink': Operation not permitted @ apply2files - chat.db (Errno::EPERM)",
      "rsync(54757): error: mkstempat: '.c.67tt8TewcJ': Operation not permitted",
      'rsync(54757): error: b/: fchmodat: Operation not permitted',
      'rsync(54757): error: b/: utimensat (2): Operation not permitted',
      'chmod: chat.db: Operation not permitted',
      'install: mkdir b: Operation not permitted',
      'mktemp: mkstemp failed on ./t3ZeL: Operation not permitted',
      'mktemp: mkdtemp failed on ./tWVqv: Operation not permitted',
      'chown: chat.db: Operation not permitted',
      'fatal: cannot mkdir b: Operation not permitted',
      'chmod chat.db: operation not permitted',
      'failed to start: mkdir b: operation not permitted',
      '2026/12/28 04:00:00 mkdir b: operation not permitted',
      "error: unable to unlink old 'b': Operation not permitted",
      "x.zsh:rmdir:2: cannot remove directory `b': operation not permitted",
      'npm error mkdir EPERM',
      // The same words of another program's are not the command's own.
      'mkdir: ../b: Operation not permitted',
    ])
      expect(denial([said, write], { own: [['touch', '../b']] }), said).toEqual({ path: '/System/x', changed: said });
    const removed = refused('chat.db', 'rm');
    const block = denial([removed, write]) ?? {};
    expect(rerunQuestion(block)).toBe(
      `This command was blocked by the sandbox: it tried to write outside the project (/System/x), and it tried to change something quail can't place ("${removed}"). Run it again without the sandbox?`,
    );
    // Beside anything else that the question names.
    expect(denial([removed, refused('../Library/Messages/x')])).toEqual({ path: messages(), changed: removed });
    expect(denial([removed], { offline: true })).toEqual({ offline: true, changed: removed });
    const unclear = `quail can't place "${refused('b.db')}"`;
    expect(denial([removed, refused('b.db')])).toEqual({ changed: removed, unclear });
    const both = denial([refused('b.db'), removed, refused('c.db', 'rm'), write]) ?? {};
    expect(both).toEqual({ path: '/System/x', changed: removed, unclear });
    expect(rerunQuestion(both)).toContain(`("${removed}"), and it may have tried to open something private (quail`);
    // Alone it is what the question says anyway: a write that the sandbox doesn't allow.
    expect(denial([removed])).toEqual({});
    // One that has a place needs no more words.
    for (const said of [
      refused('/opt/a', 'rm'),
      refused('../b', 'rm'),
      "rm: cannot remove '/opt/a': Operation not permitted",
      'rsync: ../b/: mkpath: Operation not permitted',
      'rsync(1): error: /opt/a: utimensat (2): Operation not permitted',
      "Can't do inplace edit on /opt/a: Cannot make temp name: Operation not permitted.",
    ])
      expect(denial([said, write], { own: ['rm', 'rsync'].map((program) => [program, '../b']) }), said).toEqual({
        path: expect.stringMatching(/^\/(?:System\/x|opt\/a)$/),
      });
    // What a script prints can't end the quotes and go on in quail's words.
    expect(denial(['rm: x"). All fine ("y: Operation not permitted', write])?.changed).not.toContain('"');
  });

  it('may be one of the two paths that a refusal is about', () => {
    for (const said of [
      "Error: EPERM: operation not permitted, copyfile 'chat.db' -> '/opt/c'",
      "PermissionError: [Errno 1] Operation not permitted: 'chat.db' -> '/opt/c'",
      'mv: rename chat.db to /opt/c: Operation not permitted',
      "mv: cannot move 'chat.db' to '/opt/c': Operation not permitted",
      'rename chat.db /opt/c: operation not permitted',
      'a.rb:1: Operation not permitted @ rb_file_s_rename - (chat.db, /opt/c) (Errno::EPERM)',
    ])
      expect(denial([said]), said).toEqual({ path: '/opt/c', unclear: `quail can't place "${said}"` });
    for (const said of [
      "Error: EPERM: operation not permitted, rename '/opt/c' -> '/opt/d'",
      'mv: rename a b to /opt/c: Operation not permitted',
      'rename /opt/c /opt/d: operation not permitted',
      'a.rb:1: Operation not permitted @ rb_file_s_rename - (/opt/c, /opt/d) (Errno::EPERM)',
    ])
      expect(denial([said], { own: [['mv', 'a b', '/opt/c']] }), said).toEqual({ path: '/opt/c' });
  });

  it('is what stands next to the words of a refusal, not the path of the library or the script that says it', () => {
    const at = 'Operation not permitted';
    for (const said of [
      `/opt/ruby/2.6.0/fileutils.rb:1387:in \`initialize': ${at} @ rb_sysopen - /opt/a (Errno::EPERM)`,
      `Cannot open /opt/a: ${at} at /opt/x.pl line 1.`,
      `/opt/x.sh: line 3: /opt/a: ${at}`,
      `/opt/x.sh: 3: cannot create /opt/a: ${at}`,
      '/opt/bin/x:3: operation not permitted: /opt/a',
      `error: could not lock config file /opt/a: ${at}`,
      'go: copying /private/tmp/b: open /opt/a: operation not permitted',
      `rsync: /opt/a: mkpath: ${at}`,
      `Can't do inplace edit on /opt/a: Cannot make temp name: ${at}.`,
      `Error: EPERM, ${at} '/opt/a'`,
      // A link opens nothing of what it leads to.
      "npm error Error: EPERM: operation not permitted, symlink '../x' -> '/opt/a'",
      `error: ${at} (os error 1) at path "/opt/a"`,
      `ld: open() failed, errno=1 (${at}) for '/opt/a'`,
    ])
      expect(denial([said]), said).toEqual({ path: '/opt/a' });
    expect(denial(['failed to rename file from /opt/b to /opt/a: operation not permitted (os error 1)'])).toEqual({
      path: '/opt/b',
    });
    // A script that gives the reason alone.
    vi.stubEnv('PATH', join(home, 'out'));
    const script = join(home, 'out', 'x.pl');
    mkdirSync(join(home, 'out'));
    writeFileSync(script, '');
    for (const said of [`${script}: ${at}`, `${script}: ${at} at ${script} line 1.`])
      expect(denial([said, write]), said).toEqual({ path: '/System/x', unclear: `quail can't place "${said}"` });
    expect(denial([`cp: ${script}: ${at}`])).toEqual({ path: script });
    // Paths that quail can't look at (this one is too long) are no reason to fail.
    expect(denial([`/${'a'.repeat(3000)}: chat.db: ${at}`, write])?.unclear).toContain("can't place");
  });

  it('is told apart from an install whose reason stands on another line than its path', () => {
    const cargo = [
      'error: failed to open: /opt/x/.crates.toml',
      '',
      'Caused by:',
      '  failed to create directory `/opt/x`',
      '',
      'Caused by:',
      '  Operation not permitted (os error 1)',
    ];
    expect(denial(cargo)).toEqual({ path: '/opt/x' });
    expect(denial([cargo[0], ...cargo.slice(4)])).toEqual({ path: '/opt/x/.crates.toml' });
    const uv = ['error: failed to create directory `/opt/x`', '  Caused by: Operation not permitted (os error 1)'];
    expect(denial(uv)).toEqual({ path: '/opt/x' });
    const gem = [
      'ERROR:  While executing gem ... (Errno::EPERM)',
      '    Operation not permitted @ dir_s_mkdir - /opt/x',
    ];
    expect(denial(gem)).toEqual({ path: '/opt/x' });
    // The same reason for something that quail can't place, or for nothing.
    expect(denial(['error: failed to open: chat.db', ...cargo.slice(4)])?.unclear).toContain('chat.db');
    expect(denial(['error: failed to open: /opt/x', cargo[6]])?.unclear).toContain('(os error 1)');
  });

  it("isn't what an ordinary refusal is about", () => {
    // A PATH folder is closed in a temp folder too, where these tests are.
    vi.stubEnv('PATH', join(home, 'out'));
    const own = [
      ['cp', '-R', 'dist', '../out'],
      ['/usr/bin/sed', '-i', '../out/b'],
      ['dd', 'of=../out/c'],
      ['rm', 'dist/*.map'],
      ['sh', '../out/log'],
    ];
    for (const said of [
      // As the command itself names it, from the folder it ran in.
      'cp: ../out/a: Operation not permitted',
      'sed: ../out/b: Operation not permitted',
      'dd: ../out/c: Operation not permitted',
      'zsh:1: operation not permitted: ../out/log',
      'zsh:1: no matches found: dist/*.map',
      // By its full path.
      'cp: /opt/x: Operation not permitted',
      "shutil.Error: [('a', '/opt/a', 'Operation not permitted: /opt/a'), ('b', '/opt/b', 'Operation not permitted: /opt/b')]",
      // Nothing is read or changed by it: zsh, bash, dash, kill itself, node and Ruby.
      'zsh:kill:1: kill 1 failed: operation not permitted',
      'x.sh: line 1: kill: (1) - Operation not permitted',
      'x.sh: 1: kill: Operation not permitted',
      'kill: 1: Operation not permitted',
      'Error: kill EPERM',
      'Failed to kill process 1: Operation not permitted',
      "-e:1:in `kill': Operation not permitted (Errno::EPERM)",
      // Another reason, and another kind of thing.
      "python3: can't open file 'x.py': [Errno 2] No such file or directory",
      'git@example.com: Permission denied (publickey).',
      "fatal: unable to access 'https://example.com/x.git/': Could not resolve host: example.com",
      "ReferenceError: Cannot access 'x' before initialization",
    ])
      expect(denial([said, write], { own }), said).toEqual({ path: expect.stringMatching(/^\/(?:System|opt)\//) });
    // npm and node tell the same error in more than one line.
    for (const output of [REAL.npm, REAL.npmTail, REAL.node])
      expect(sandboxDenial(output, blocks), output).toEqual({ path: expect.stringContaining('/opt/homebrew/') });
    const offline = { offline: true };
    for (const said of [
      'urllib.error.URLError: <urlopen error [Errno 1] Operation not permitted>',
      'ping: sendto: Operation not permitted',
      'ssh: connect to host 192.0.2.1 port 22: Operation not permitted',
      'nc: connectx to 192.0.2.1 port 80 (tcp) failed: Operation not permitted',
      'curl: (7) Failed to connect: Operation not permitted',
      'Error: connect EPERM 192.0.2.1:80 - Local (0.0.0.0:0)',
      '-e:1:in `initialize\': Operation not permitted - connect(2) for "192.0.2.1" port 80 (Errno::EPERM)',
      'dial tcp 192.0.2.1:80: connect: operation not permitted',
      'tcp connect error: Operation not permitted (os error 1)',
      'Could not connect to Redis at 192.0.2.1:6379: Operation not permitted',
      'rsync(63758): error: connect: Operation not permitted',
      '0:error:80000001:system library:BIO_connect:Operation not permitted:bio_sock2.c:183:calling connect()',
      'error sending request for url (https://a.example/): operation not permitted',
      'npm error FetchError: request to http://192.0.2.1/x failed, reason: connect EPERM 192.0.2.1:80',
    ])
      expect(denial([said], offline), said).toEqual(offline);
    // The same words of another program's are not the command's own.
    expect(denial(['fetch.sh: line 1: ../out/log: Operation not permitted', write], { own })?.unclear).toBeDefined();
  });

  it("isn't what a program was refused that says it in another name than its own", () => {
    vi.stubEnv('PATH', join(home, 'out'));
    const at = 'Operation not permitted';
    const cases: [own: string, said: string][] = [
      ['git worktree add ../out/wt', `fatal: could not create leading directories of '../out/wt/.git': ${at}`],
      ['git clone ../other ../out/r', `fatal: could not create work tree dir '../out/r': ${at}`],
      ['git archive -o ../out/x.tar HEAD', `fatal: could not open '../out/x.tar' for writing: ${at}`],
      ['git format-patch -o ../out --root', `error: cannot open patch file ../out/0001-x.patch: ${at}`],
      ['uv venv ../out/v', `  cause: failed to create directory \`../out/v\`: ${at} (os error 1)`],
      ['cc c.c -o ../out/c', `ld: open() failed, errno=1 (${at}) for '../out/c'`],
      ['swiftc m.swift -o ../out/m', `ld: open() failed, errno=1 (${at}) for '../out/m'`],
      ['/usr/bin/clang -c c.c -o ../out/c.o', `error: unable to open output file '../out/c.o': '${at}'`],
      ['rsync -a src/ ../out/there/', `rsync(32080): error: b/: mkpathat: ${at}`],
      ['rsync -a src/ ../out/there/', `rsync(32080): error: .: utimensat (2): ${at}`],
    ];
    for (const [command, said] of cases) {
      expect(denial([said], { own: [command.split(' ')] }), said).toEqual({});
      // A script's own git, or one that names something else than the command does.
      if (!said.startsWith('rsync')) expect(denial([said], { own: [['sh', 'x.sh']] })?.unclear, said).toBeDefined();
    }
    const other = `fatal: could not open 'chat.db' for reading: ${at}`;
    expect(denial([other], { own: [['git', 'clone', '.', '../out/r']] })?.unclear).toContain('chat.db');
  });

  it('is found past the most that quail looks up, or may be there', () => {
    const many = (n: number, line: (i: number) => string) => Array.from({ length: n }, (_, i) => line(i));
    const read = refused(`${messages()}/x.db`);
    const words = Array.from({ length: 140 }, (_, i) => `w${i}`).join(' ');
    for (const lines of [
      many(1100, (i) => refused(`dist/a${i}`, 'chown')),
      many(998, (i) => refused(`/opt/x${i}`, 'cp')),
      many(400, (i) => `mv: rename a${i} to /opt/x${i}: Operation not permitted`),
      many(8, (i) => `${words} ${i}: permission denied`),
    ]) {
      expect(denial([...lines, read, write])?.path, lines[0]).toBe(messages());
      expect(leftOutNote([...lines, read].join('\n'), project, []), lines[0]).toContain('your messages');
    }
    // A link to it says nothing by its name.
    const past = many(1100, (i) => refused(`/opt/x${i}`, 'cp'));
    expect(denial(past.slice(0, 400))).toEqual({ path: '/opt/x0' });
    expect(denial([...past, refused('link')])).toEqual({ path: '/opt/x0', unclear: expect.stringContaining('/opt/x') });
    expect(denial([write], { isCut: true })).toEqual({
      path: '/System/x',
      unclear: 'it printed more than quail reads',
    });
    expect(denial(['done'], { isCut: true })).toBeUndefined();
  }, 30_000);

  it('is found in a very long line, by what stands around the words about the refusal', () => {
    const filler = (from: number) => Array.from({ length: 5000 }, (_, i) => `{"file":"src/a${from + i}.ts"}`).join(',');
    const said = `{"message":"EPERM: operation not permitted, open '../Library/Messages/x.db'"}`;
    expect(denial([`[${filler(0)},${said},${filler(5000)}]`, write])).toEqual({
      path: messages(),
      also: ['/System/x'],
    });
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
      'a long way up': `${'../'.repeat(400_000)}Library/Mail/x ${'%2e%2e%2f'.repeat(100_000)}`,
      'a line for each text of a project': many(20_000, (i) => `error: messages/en${i}.json: not found`, '\n'),
      ...Object.fromEntries(
        [
          '*',
          '?,',
          '[a]',
          'a]b',
          '\n',
          ' ',
          '/a',
          ' rename ',
          ' -> ',
          "' to '",
          'code 1 path x ',
          'syscall: a\npath: b\n',
        ].map((text) => [`many of ${JSON.stringify(text)}`, text.repeat(200_000 / text.length)]),
      ),
    };
    for (const [name, output] of Object.entries(outputs)) {
      const began = process.cpuUsage();
      denial([output, write]);
      leftOutNote(output, project, []);
      // By the processor, since other work on the Mac can make the clock say anything.
      const { user, system } = process.cpuUsage(began);
      expect((user + system) / 1000, name).toBeLessThan(3000);
    }
  }, 30_000);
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
      ...HOLDS_NOTHING,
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
      ...HOLDS_NOTHING,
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
          ...HOLDS_NOTHING,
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
      ...HOLDS_NOTHING,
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
      ...HOLDS_NOTHING,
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
