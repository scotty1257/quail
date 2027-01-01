import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { callTaint } from '../src/agent/egress';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest } from '../src/agent/session';
import { approvalFor } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import {
  dataDir,
  demosDir,
  epochPath,
  keptDir,
  mailPasswordPath,
  ownPrivatePaths,
  picturesDir,
  recallDir,
  slotsDir,
} from '../src/paths';
import { PRIVATE_LIBRARY } from '../src/privatepaths';
import { canSandbox } from '../src/sandbox';
import { classifyCommand, commandReadTaint } from '../src/tools/classify';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { grepTool, listDirTool, readFileTool } from '../src/tools/fs';
import { schedulesText } from '../src/tools/installs';
import type { ToolResult } from '../src/tools/registry';
import { privateTextReason, runsLaterReason, secretsIn, sensitiveTextReason } from '../src/tools/sensitive';
import { runCommandTool } from '../src/tools/shell';
import { FakeOllama, type Reply } from './fake-ollama';
import { realTempDir, stubHome, toolCtx } from './helpers';

/**
 * I17: no tool and no command that runs unasked reads the owner's messages, mail or browsing, or quail's own database,
 * however the path is written. Every file here is made up, in a home folder of the test's own.
 */
let home: string;
let project: string;
const ORDINARY = ['Library/Application Support/Other/a.txt', 'Library/Caches/a.txt', 'proj/src/a.ts', 'proj/README.md'];

beforeEach(() => {
  home = realTempDir('personal');
  stubHome(home);
  vi.stubEnv('QUAIL_DATA_DIR', join(home, '.local/share/quail'));
  vi.stubEnv('SHELL', '/bin/zsh');
  project = join(home, 'proj');
  for (const { path } of PRIVATE_LIBRARY) write(`Library/${path}/x.db`);
  for (const file of ORDINARY) write(file);
  for (const file of ['quail.db', 'quail.db-wal', 'quail.db-shm', 'quail.db.corrupt-2027-01-01T10-00-00-000Z'])
    write(`.local/share/quail/${file}`);
  for (const file of [
    epochPath(),
    mailPasswordPath(),
    ...[recallDir(), demosDir(), keptDir(), picturesDir()].map((d) => join(d, 'x')),
  ])
    write(relative(home, file));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function write(file: string) {
  mkdirSync(dirname(join(home, file)), { recursive: true });
  writeFileSync(join(home, file), 'made up\n');
}

type Asking = { alwaysAsk?: (args: never, ctx: never) => string | { reason: string } | undefined };
const ask = (tool: Asking, args: object, cwd = project) => {
  const asked = tool.alwaysAsk?.(args as never, toolCtx(cwd) as never);
  return typeof asked === 'object' ? asked.reason : asked;
};
const danger = (command: string, cwd = project) => classifyCommand(command, cwd, { sandboxed: true }).danger;

/** Whether a command that names the path asks in every mode and marks the conversation. */
function expectGuarded(command: string, cwd = project) {
  expect(danger(command, cwd), command).toBeTruthy();
  expect(classifyCommand(command, cwd).safe, command).toBe(false);
  expect(commandReadTaint(command, cwd), command).toBeTruthy();
}

/** A path as a shell takes it without quotes. */
const escaped = (path: string) => path.replaceAll(' ', '\\ ');

/** Upper case for lower case and the other way round: the Mac's disk finds the same file. */
const otherCase = (path: string) =>
  path.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

it('has the places the core names, and what each holds', () => {
  expect(PRIVATE_LIBRARY.map(({ path }) => path)).toEqual([
    'Messages',
    'Mail',
    'Containers/com.apple.mail',
    'Safari',
    'Containers/com.apple.Safari',
    'Cookies',
    'HTTPStorages',
    'Application Support/Google/Chrome',
    'Application Support/Firefox',
    'Application Support/BraveSoftware',
    'Application Support/Microsoft Edge',
    'Application Support/Arc',
    'Application Support/zen',
    'Application Support/AddressBook',
    'Calendars',
    'Group Containers/group.com.apple.calendar',
    'Reminders',
    'Group Containers/group.com.apple.reminders',
    'Group Containers/group.com.apple.notes',
    'Application Support/CallHistoryDB',
    'Application Support/Knowledge',
    'Biome',
    'DoNotDisturb',
    'Application Support/com.apple.TCC',
  ]);
  expect(PRIVATE_LIBRARY.every(({ holds }) => /^(?:your|what your?) /.test(holds))).toBe(true);
});

describe.each(PRIVATE_LIBRARY)('~/Library/$path', ({ path, holds }) => {
  const file = `Library/${path}/x.db`;

  it('asks before a file tool reads it, says what it holds, and marks the conversation', () => {
    symlinkSync(join(home, 'Library', path), join(project, 'link'));
    const spellings = [
      `~/${file}`,
      join(home, file),
      `../${file}`,
      `src/../../${file}`,
      'link/x.db',
      `~/${otherCase(file)}`,
    ];
    for (const spelling of spellings) {
      expect(ask(readFileTool, { path: spelling }), spelling).toContain(`holds ${holds}`);
      expect(callTaint('read_file', { path: spelling }, { cwd: project }), spelling).toContain('a secret file');
    }
    const folder = dirname(file);
    expect(ask(listDirTool, { path: `~/${folder}` })).toContain(`holds ${holds}`);
    expect(ask(grepTool, { pattern: 'x', path: `~/${folder}` })).toContain(`holds ${holds}`);
    expect(ask(grepTool, { pattern: 'x', path: `~/${dirname(folder)}` })).toContain(holds);
    expect(ask(listDirTool, { path: '~', pattern: `${folder}/*` })).toContain(`holds ${holds}`);
  });

  it('asks before a command reads it, however the path is written, and marks the conversation', () => {
    symlinkSync(join(home, 'Library', path), join(project, 'link'));
    symlinkSync(join(home, 'Library'), join(project, 'up'));
    const wild = file.replace(/(\w)\w(?=\/x\.db$)/, '$1*');
    for (const word of [
      `~/${escaped(file)}`,
      `~/'${file}'`,
      `"$HOME/${file}"`,
      `"\${HOME}"/${escaped(file)}`,
      `'${join(home, file)}'`,
      `"/System/Volumes/Data${join(home, file)}"`,
      `../${escaped(file)}`,
      `"$PWD/../${file}"`,
      `src/../../${escaped(file)}`,
      `~/${escaped(otherCase(file))}`,
      `~/${escaped(wild)}`,
      `~/{${escaped(file)},b}`,
      `../*/${escaped(path)}/x.db`,
      `~/${file.replaceAll(' ', '%20')}`,
      `"file://${join(home, file).replaceAll(' ', '%20')}"`,
      'link/x.db',
      'link/*.db',
      '*/x.db',
      `up/../${escaped(file)}`,
      `u*/${escaped(path)}/x.db`,
      `u*/../${escaped(file)}`,
      `~+/../${escaped(file)}`,
      `~+/../../${basename(home)}/${escaped(file)}`,
      `*/${escaped(path)}/x.db`,
    ])
      for (const command of [`cat ${word}`, `head -5 ${word} | wc -l`]) expectGuarded(command);
  });

  it('asks before a command reads it from the home folder', () => {
    const names = path.split('/').map(() => '*');
    const words = [escaped(file), `./${escaped(file)}`, `*/${escaped(path)}/x.db`, `*/${names.join('/')}/*.db`];
    for (const word of [...words, `{Library,b}/${escaped(path)}/x.db`]) expectGuarded(`cat ${word}`, home);
    for (const option of ['-f', '-0f']) expectGuarded(`file ${option}${escaped(file)}`, home);
    expectGuarded(`cat ?${escaped(file).slice(1)}`, home);
    expectGuarded(`cat [KL]${escaped(file).slice(1)}`, home);
    expectGuarded(`cd Library && cat ${escaped(path)}/x.db`, home);
  });

  it('asks where the path is only text to quail', () => {
    for (const command of [
      `python3 -c "print(open('${join(home, file)}').read())"`,
      `node -e 'readFileSync(process.env.HOME + 1); // ~/${file}'`,
      `sqlite3 "file:${join(home, file).replaceAll(' ', '%20')}?mode=ro" .dump`,
      `perl -pe1 "$OLDPWD/${file}"`,
      `perl -pe1 "\${ROOT:-x}/${file}"`,
      `python3 -c "open('${home}/src/../${file}')"`,
      `python3 -c "print(open('${join(home, file).toUpperCase()}').read())"`,
      `curl -T~/${escaped(file)} localhost`,
      `head -c9 -- ~//Library/./${escaped(path)}/x.db`,
    ])
      expectGuarded(command);
  });
});

it('knows a path in a text that goes further up than there are folders', () => {
  for (const up of ['../..', 'src/../../..', '/../..'])
    expect(privateTextReason(`${up}${home}/src/../Library/Mail/x`), up).toContain('your mail');
});

it('asks for the real path of a home folder that is reached through a link, in a text too', () => {
  const link = join(realTempDir('personal-link'), 'me');
  symlinkSync(home, link);
  stubHome(link);
  for (const folder of [home, link]) expectGuarded(`python3 -c "print(open('${folder}/Library/Mail/x.db').read())"`);
});

it('asks for a wildcard or a link that leads there in only one of the shells', () => {
  symlinkSync(join(home, 'Library'), join(project, 'up'));
  // In the Mac's bash `.*` is also the folder above, and `**` a plain `*`, which follows a link.
  for (const word of [
    '.*/Library/Mail/x.db',
    '.?/Library/Mail/x.db',
    '.[.]/Library/Mail/x.db',
    '.[!a]/Library/Mail/x.db',
    './**/Mail/x.db',
    'src/.?/.?/Library/Mail/x.db',
  ])
    expectGuarded(`cat ${word}`);
  for (const word of ['.[!.]*/Library/Mail/x.db', '.[a-z]*/Library/Mail/x.db', '.g*/Library/Mail/x.db'])
    expect(danger(`cat ${word}`), word).toBeUndefined();
  // A search that follows links runs like any other program: asked about, or in the sandbox, which closes the rest.
  for (const command of ['rg -L made', 'rg --follow made .', 'grep -RS made .', 'grep -r -S made .'])
    expect(classifyCommand(command, project).safe, command).toBe(false);
  for (const command of ['rg made', 'grep -rn made .', 'grep -R made src'])
    expect(classifyCommand(command, project).safe, command).toBe(true);
});

describe('a command that goes through a folder that holds them', () => {
  /** Links that a project can bring: to ~/Library, from its top folder and from further down. */
  const linkLibrary = () => {
    symlinkSync('../Library', join(project, 'up'));
    mkdirSync(join(project, 'deep/b'), { recursive: true });
    symlinkSync('../../../Library', join(project, 'deep/b/lib'));
    mkdirSync(join(project, 'src/inner'));
    symlinkSync('src/inner', join(project, 'in'));
  };

  it.each([
    // git compares any two folders, file by file.
    'git diff src ../Library',
    'git diff -- src ..',
    'git diff --no-index -a src ../Library/',
    'git diff src ../.config/quail',
    'git diff /var/empty ../.local/share/quail',
    'git --no-pager diff src ../Library',
    'cp -pR ../Library x',
    // grep takes a number or another option in front, long options cut short, and `recurse` in any case.
    'grep -3R x ..',
    "grep -2r '' ..",
    'grep -1nr x ..',
    'grep --recurs x ../Library',
    'grep --recu x ..',
    'grep -d recurse x ..',
    'grep -nd recurse x ..',
    'grep -Hd RECURSE x ../Library',
    'grep -drecurse x ..',
    'grep --direct=recurse x ../Library',
    'grep --dir recurse x ../Library',
    'ls -@R ..',
    'ls -l1R ../Library',
    'find -f ../Library -- -name x.db',
    'find -f../Library -- -name x.db',
    // `..` behind a link goes up from where the link leads.
    'grep -r x up/..',
    'rg x deep/b/lib/..',
    'git diff src up/..',
    // For a program that takes the names off first, as git and node do, it goes up from the link.
    'git diff src in/../../Library',
    'node read.mjs in/../../Library/Mail/x.db',
    'grep -r x ~+/..',
    // A file of patterns, behind an option that is no letter.
    'rg -.f../library/Mail/x.db src',
    'rg -0.f../library/Mail/x.db src',
  ])('asks from a project: %s', (command) => {
    linkLibrary();
    expectGuarded(command);
  });

  it.each([
    'git diff proj Library',
    'git diff proj .config',
    'git diff proj .local',
    'git diff proj .',
    'grep -5r x .',
    'grep -5r x',
    'grep -3R x Library',
    'grep --dir=recurse x .local',
    'ls -@R',
  ])('asks from the home folder: %s', (command) => {
    expectGuarded(command, home);
  });

  it.each([
    'rg x u*/',
    'rg x u?',
    'rg -e x deep/b/*',
    'rg -n -- x u*/',
    'rg --files u*/',
    'grep -r x u*/',
    'grep -rn x ./*/',
    'grep -r x deep/**/lib/',
    'grep -re x [t-v]p/',
    // The pattern stands behind an option, which no letter has to come before.
    'grep -3rex u*/',
    // Cut short, with the pattern in a word of its own.
    'grep -r u*/ --rege x',
    // The shell fills in several names here: the first is the pattern, and the rest are searched.
    'rg *',
    'grep -r ?*/ x',
    "true # it's all\nrg *",
    // Patterns that come from a file.
    'grep -rf u*/Messages/x.db src',
    'grep -r3ex u*/',
    'fgrep -3rnex u*/',
    'rg -0ex u*/',
    'rg -.ex u*/',
    'rg -.0nex u*/',
    'rg -.fnames.txt u*/',
    'rg -g*.db -ex u*/',
    'git diff --no-index src u*/',
    'find u*/ -name x.db',
    'find -f u*/ -- -name x.db',
    'find -xf src -- u*/ -name x.db',
    'find -H -- u*/',
    'ls -R u*/',
    'cat deep/***/Safari/x.db', // zsh's `**` that goes through links
    'cat ***/lib/Safari/x.db',
    // The folder above, in the Mac's bash.
    'rg x .*',
    'rg x .?/',
    'rg x ./.*/',
    'rg x src/../.*',
    'git diff src .*',
  ])('asks where a wildcard finds the folder: %s', (command) => {
    linkLibrary();
    expectGuarded(command);
  });

  it('asks for a search with more folders than quail looks in', () => {
    for (let i = 0; i < 2001; i++) mkdirSync(join(project, 'many', `${i}`), { recursive: true });
    expectGuarded('rg x many/*/*/');
  }, 20_000);

  it.each([
    'find -L . -name x.db',
    'find -EL . -name x.db',
    'find . -follow -name x.db',
    'ls -RL .',
    'ls -R -L',
    'tree -l',
    'tree -al',
    'du -aL .',
    'du -L',
  ])('follows links like any other program, asked about or in the sandbox: %s', (command) => {
    expect(classifyCommand(command, project).safe).toBe(false);
  });

  it.each([
    'git diff',
    'git diff HEAD~1 -- src',
    'git diff main..topic src/a.ts',
    'git diff --stat R*.md',
    'rg x src',
    "rg '.*' src",
    "grep -rn '.*' src",
    "grep -rne '.*x' src/*",
    "grep -rne '.*' src",
    "grep -r src --rege '.*'",
    // The first word is what ripgrep looks for: these options take the rest of their word.
    "rg '-g*.test.ts' '.*' src",
    "rg '-g*.geojson' '.*' src",
    "rg -tweb '.*' src",
    "rg -Tweb '.*' src",
    "rg -Eeuc-jp '.*' src",
    "rg -nre '.*' src",
    "rg -rnew '.*' src",
    'grep -3n x src/a.ts',
    'grep -d skip x s*',
    'grep -n recurse README.md',
    "find . -name '*'",
    "find . -name '.*' -newer README.md",
    'find src -maxdepth 2 -ls',
    'ls -laR src',
    'ls -L src',
    'du -ah src',
    'tree -L 2 src',
  ])('runs unasked where there is nothing of the kind: %s', (command) => {
    linkLibrary();
    expect(classifyCommand(command, project)).toEqual({ safe: true, danger: undefined });
    expect(commandReadTaint(command, project)).toBeUndefined();
  });

  it.each([
    'git diff',
    'git diff HEAD proj/src',
    'grep -n recurse notes.txt',
    'grep -d skip x notes.txt',
    'ls -la',
    'ls -l Library',
    'du -sh proj',
  ])('runs unasked in the home folder: %s', (command) => {
    expect(classifyCommand(command, home)).toEqual({ safe: true, danger: undefined });
  });
});

it('is part of what the text of a line is judged for', () => {
  expect(sensitiveTextReason('echo x; cat ~/Library/Messages/chat.db')).toMatch(/holds your messages/);
});

it('asks for a wildcard that matches a link with a hidden name, where the shell is told to', () => {
  symlinkSync(join(home, 'Library/Messages'), join(project, '.m'));
  expectGuarded('shopt -s dotglob; cat */x.db');
  expect(danger('cat */x.db')).toBeUndefined();
});

it('asks for a wildcard with more folders than quail looks in only where they can hold them', () => {
  const [inHome, inProject] = [join(home, 'many'), join(project, 'many')];
  for (let i = 0; i < 2001; i++)
    for (const many of [inHome, inProject]) mkdirSync(join(many, `${i}`), { recursive: true });
  expect(danger('cat many/*/*.txt', home)).toMatch(/may read a secret location/);
  expect(danger('cat many/*/*.txt')).toBeUndefined();
  // Out of the project again, it can be anywhere: this one is followed to where it leads.
  expect(danger('cat many/*/../../../*/Mail/x.db')).toContain('which holds your mail');
}, 20_000);

it('names what a search of the home folder would go through, each thing once', () => {
  const reason = ask(grepTool, { pattern: 'x', path: '~' }) ?? '';
  expect(reason).toMatch(
    /contains ~\/Library\/Messages, which holds your messages, and also your mail, your browsing, /,
  );
  expect(reason.match(/also your mail,|, your mail,/g)).toHaveLength(1);
  expect(reason).toContain('your conversations');
  expect(reason.length).toBeLessThan(600);
  expect(ask(grepTool, { pattern: 'x', path: '/' })).toContain('which holds your messages');
  const records = ask(grepTool, { pattern: 'x', path: '~/.local/share/quail' }) ?? '';
  expect(records.match(/your conversations/g), records).toHaveLength(1);
});

describe("quail's own records", () => {
  it('ask before anything reads them, and mark the conversation', () => {
    const files = ownPrivatePaths().map(({ path }) => path);
    expect(files.map((f) => basename(f))).toEqual([
      'quail.db',
      'quail.db-wal',
      'quail.db-shm',
      'quail.db-journal',
      'quail.db.corrupt-',
      'money.db',
      'money.db-wal',
      'money.db-shm',
      'money.db-journal',
      'money.db.corrupt-',
      'money-backups',
      'money-scratch',
      basename(epochPath()),
      'mail-password',
      '.mail-password.',
      'recall',
      'demos',
      'kept',
      'pictures',
      'slots',
      'history.jsonl',
      '.history.jsonl.',
    ]);
    for (const { path, holds } of ownPrivatePaths()) {
      const short = path.replace(home, '~');
      expect(ask(readFileTool, { path })).toContain(`holds ${holds}`);
      for (const command of [`cat ${path}`, `cat ${short}`, `cat ${short.slice(0, -1)}*`]) expectGuarded(command);
      expectGuarded(`python3 -c "print(open('${path}').read())"`);
    }
    const setAside = 'quail.db.corrupt-2027-01-01T10-00-00-000Z';
    expect(ask(readFileTool, { path: `~/.local/share/quail/${setAside}` })).toMatch(/holds your conversations/);
    for (const name of [setAside, 'quail.db.c*', '*Z', 'quail.db.corrupt-2027*'])
      expectGuarded(`cat ~/.local/share/quail/${name}`);
    expectGuarded('cat .local/share/*/quail.db', home);
    // What a crash in the middle of writing the password leaves.
    const halfWritten = '~/.config/quail/.mail-password.4711.0a1b2c3d.tmp';
    expect(ask(readFileTool, { path: halfWritten })).toMatch(/holds the password of your mail/);
    expectGuarded(`cat ${halfWritten}`);
    // A search of the home folder, once allowed, passes them by.
    const isPassedBy = secretsIn(home, home);
    for (const name of ['quail.db', setAside]) expect(isPassedBy(join(dataDir(), name)), name).toBe(true);
    expect(isPassedBy(join(dataDir(), 'quail.txt'))).toBe(false);
  });

  it('are found where the environment puts them', () => {
    vi.stubEnv('QUAIL_DB', join(project, 'mine.db'));
    vi.stubEnv('QUAIL_CONFIG_DIR', join(home, 'elsewhere'));
    expectGuarded(`cat ${join(project, 'mine.db')}`);
    expectGuarded('cat ~/elsewhere/mail-password');
    const outside = realTempDir('personal-db');
    vi.stubEnv('QUAIL_DB', join(outside, 'mine.db'));
    expectGuarded(`python3 -c "print(open('${outside}/mine.db').read())"`);
    vi.stubEnv('QUAIL_DB', ':memory:');
    expect(ownPrivatePaths().map(({ path }) => basename(path))).toEqual([
      'money.db',
      'money.db-wal',
      'money.db-shm',
      'money.db-journal',
      'money.db.corrupt-',
      'money-backups',
      'money-scratch',
      basename(epochPath()),
      'mail-password',
      '.mail-password.',
      'recall',
      'demos',
      'kept',
      'pictures',
      'slots',
      'history.jsonl',
      '.history.jsonl.',
    ]);
  });

  it('are the saved prompt caches of llama-server too, which hold how conversations begin', () => {
    const file = relative(home, join(slotsDir(), `${'0a'.repeat(32)}.bin`));
    write(file);
    expect(ask(readFileTool, { path: `~/${file}` })).toMatch(/holds how your conversations with local models begin/);
    for (const command of [
      `strings ~/${file}`,
      'head -c 900 ~/.local/share/quail/cache/slots/*',
      'rg -a salary ~/.local/share/quail/cache',
    ])
      expectGuarded(command);
    expectGuarded(`python3 -c "print(open('${join(home, file)}', 'rb').read())"`);
    // The other caches are nobody's words, and a project can have slots of its own.
    write('.local/share/quail/cache/models.json');
    write('proj/src/slots/a.ts');
    for (const command of ['cat ~/.local/share/quail/cache/models.json', 'cat src/slots/a.ts', 'ls src/slots'])
      expect(danger(command), command).toBeUndefined();
  });

  it('always ask before a change to the database or its mark, which hold what quail may do', () => {
    const reason = /it holds what you allowed quail to do by itself/;
    const changed = ['quail.db', 'quail.db-wal', 'QUAIL.DB'].map((f) => `~/.local/share/quail/${f}`);
    // Where the home folder is the project, a write in it is not outside the project.
    for (const path of [...changed, epochPath()])
      for (const tool of [writeFileTool, editFileTool])
        expect(ask(tool, { path, content: '', old_string: 'a', new_string: 'b' }, home), path).toMatch(reason);
    for (const name of ['copy/quail.db', 'quail.db-shm', 'assistant-0a1b2c3d.json'])
      expect(runsLaterReason(name), name).toMatch(reason);
    for (const command of [
      'cp mine.db $D/quail.db',
      `python3 -c "import sqlite3; sqlite3.connect(folder + '/quail.db')"`,
      'node fix.js assistant-0a1b2c3d.json',
      'cat x > "$D"/QUAIL.DB',
    ])
      expect(danger(command), command).toBeTruthy();
  });

  it("always asks before a change to quail's settings, which say the same", () => {
    const reason = /changes quail's settings/;
    expect(ask(writeFileTool, { path: '~/.config/quail/config.toml', content: '' }, home)).toMatch(reason);
    expect(danger('tee -a ~/.config/quail/config.toml')).toMatch(reason);
    expect(danger('cat ~/.config/quail/config.toml')).toBeUndefined();
    expect(danger('python3 ~/.config/quail/skills/birds/run.py')).toBeUndefined();
    // Another project's file of that name.
    write('proj/quail/config.toml');
    expect(ask(writeFileTool, { path: 'quail/config.toml', content: '' })).toBeUndefined();
  });

  it('asks for them by the file that is written, in their own folder, through a link or where QUAIL_CONFIG_DIR says', () => {
    const settings = /changes quail's settings/;
    const asksIn = (cwd: string, path: string, reason: RegExp) => {
      for (const tool of [writeFileTool, editFileTool])
        expect(ask(tool, { path, content: '', old_string: 'a', new_string: 'b' }, cwd), `${path} in ${cwd}`).toMatch(
          reason,
        );
      expect(danger(`tee -a ${path}`, cwd), `tee in ${cwd}`).toMatch(reason);
    };
    asksIn(join(home, '.config/quail'), 'config.toml', settings); // before there is one, too
    asksIn(join(home, '.config/quail'), 'CONFIG.toml', settings);
    const dotfiles = join(home, 'dotfiles');
    write('dotfiles/quail.toml');
    write('dotfiles/data.db');
    symlinkSync(join(dotfiles, 'quail.toml'), join(home, '.config/quail/config.toml'));
    asksIn(dotfiles, 'quail.toml', settings);
    asksIn(home, '.config/quail/config.toml', settings);
    rmSync(join(dataDir(), 'quail.db'));
    symlinkSync(join(dotfiles, 'data.db'), join(dataDir(), 'quail.db'));
    asksIn(dotfiles, 'data.db', /holds your conversations and what you allowed quail to do by itself/);
    vi.stubEnv('QUAIL_CONFIG_DIR', join(project, 'mine'));
    asksIn(project, 'mine/config.toml', settings);
  });
});

describe('a command that changes what quail may do without its owner', () => {
  const REASON = /^changes what quail may do without you/;
  const asks = (command: string) => {
    expect(danger(command), command).toMatch(REASON);
    expect(classifyCommand(command, project).danger, command).toMatch(REASON);
  };

  it.each([
    'quail assistant on',
    'quail assistant yes 12 --from-now-on',
    'quail assistant may allow archive ana@example.com',
    'quail assistant status on',
    'quail assistant watch "anything from my bank"',
    'quail assistant draft 31',
    'quail assistant loud 4',
    // They print what came in the mail.
    'quail assistant told',
    'quail assistant why 31',
    'quail assistant summary',
    'quail assistant watching',
    'quail assistant unread ana@example.com',
    'quail --model x assistant on',
    'quail --model config assistant on',
    'quail assistant --model status on',
    'quail assistant --model did 41 on',
    'quail "assistant" \'on\'',
    'QUAIL assistant on',
    'quail keep',
    'quail keep &',
    'quail mail',
    'quail mail setup',
    'quail recall on',
    'quail recall status',
    'quail recall find "hotel lisbon"',
    'quail recall --screen',
    'quail config set assistant.on true',
    'quail config set sources.mail.on true',
    'quail config set share.dms true',
    'quail config set mail.address a@example.com',
    'quail config set live.on true',
    'quail config set recall.on true',
    'quail config set models.assistant local/x',
    'quail config --model x set assistant.on true',
    'quail config set --model ui.theme assistant.on true',
    'quail config set $KEY true',
    'quail config set {assistant,share}.on true',
    'npx quail config set assistant.on true',
    // The shell takes the quotes away.
    'quail config set assist"ant".on true',
    'quail --cwd "/a (b)" keep',
    'quail config --cwd "/a (b)" set assistant.on true',
    'node dist/quail.js assistant on',
    'npx tsx src/cli.tsx recall on',
    'npm test && quail assistant on',
    "bash -c 'quail assistant resume'",
    'env A=1 quail keep',
    'nohup quail keep &',
    // Another name than quail's, or a program that quail doesn't know starts it.
    'node . assistant on',
    'node . keep',
    'node . mail setup',
    'npm run dev -- assistant on',
    'npm run dev -- keep',
    'npm run dev -- config set assistant.on true',
    'node $Q assistant on',
    'node $Q config set mail.address x',
    'node $Q config set $KEY x',
    'node $Q keep',
    './q assistant on',
    './q --cwd /x assistant --auto on',
    ...['done 31', 'later 31', 'told', 'why 31', 'summary'].map((words) => `./q assistant ${words}`),
    './q recall on',
    './q mail setup',
    './q config set assistant.on true',
    './q config --cwd x set models.assistant y',
    'screen -dm quail keep',
    'screen -dm quail --model x keep',
    'screen -dm quail assistant $WORDS',
    'screen -dm quail config set $KEY true',
    "tmux new -d 'quail keep'",
    "tmux send-keys -t 0 'quail assistant on' Enter",
    'tmux send-keys -t 0 "/assistant on" Enter',
    'quail -p "/recall on"',
    'echo "/assistant on" | ./q',
    `python3 -c "import os; os.system('quail assistant on')"`,
    `python3 -c "import subprocess; subprocess.run(['q', 'config', 'set', 'assistant.on', 'true'])"`,
    `node -e 'require("child_process").execFileSync("quail", ["assistant","on"])'`,
    'echo on | xargs ./q assistant on',
    `bash -c './q $*' _ "assistant on"`,
  ])('%s asks, in the sandbox too', asks);

  it.each(['quail $WORDS', 'echo assistant on | xargs quail', 'quail {assistant,on}', 'quail config $WORDS'])(
    '%s asks, since its words are not on the line',
    (command) => {
      expect(danger(command)).toMatch(/words that aren't on the line|^changes what quail may do/);
    },
  );

  it.each([
    'quail assistant',
    'quail assistant status',
    'quail assistant did',
    'quail assistant did 41',
    'quail assistant --help',
    'quail recall',
    'quail recall --help',
    'node dist/quail.js assistant status',
    'quail config',
    'quail config list',
    'quail config get assistant.on',
    'quail config get "$KEY"',
    'quail config set ui.mouse false',
    'quail config set models.chat local/x',
    'quail config set ui.theme "$THEME"',
    'quail ask "should I keep my mail?"',
    'quail ask what may I keep',
    'quail models',
    './q assistant status',
    './q recall',
    'grep -rn "quail assistant on" docs',
    'echo quail keep',
    'git commit -m "feat(assistant): quail assistant on asks for setup"',
    'git log --grep "assistant on"',
    'git log --grep "assistant --auto on" main',
    'git -C ~/source/quail log -- mail',
    'git -C ~/source/quail add keep mail',
    'npx vitest run test/assistant.test.ts -t "assistant on"',
    'npx vitest run test/keep.test.ts -t "the assistant on another Mac"',
    'git ls-files | xargs grep -l x -- mail src',
    'npm test -- assistant',
    'npm test -- keep',
    'npm run mail test',
    'node scripts/mail.mjs recall',
    'mv src/assistant src/recall',
    'ls src/assistant && cat src/mail/setup.ts',
    'pnpm --filter mail test',
  ])('%s runs as before', (command) => {
    expect(danger(command), command).toBeUndefined();
  });

  it.each(['git config set user.name x', 'git checkout -- keep mail', 'npm config set mail x'])(
    '%s is not taken for one',
    (command) => {
      expect(danger(command) ?? '').not.toMatch(REASON);
    },
  );

  it('is told in a text of any length, read once', () => {
    const began = performance.now();
    for (const filler of [
      'assistant ',
      'quail ',
      'config set ',
      'recall --x ',
      '"',
      'a;',
      '/assistant ',
      'the ',
      '- ',
    ]) {
      const long = filler.repeat(20_000);
      schedulesText(`quail ${long}`);
      schedulesText(`config ${long}`);
      expect(schedulesText(`${long}; ./q assistant on`), filler).toMatch(REASON);
    }
    expect(performance.now() - began).toBeLessThan(3000);
  });
});

describe('a line that has the name of a file with money records in it', () => {
  const data = () => relative(home, dataDir());
  beforeEach(() => {
    for (const file of ['money.db', 'money-backups/money-1.db', 'money-scratch/a.txt']) write(join(data(), file));
    symlinkSync(dataDir(), join(project, 'link'));
    for (const file of ['proj/src/money.ts', 'proj/money-backups/a.txt', 'proj/sub/a.txt']) write(file);
  });

  it.each([
    'rg money.db',
    'rg -n "money.db" src',
    'grep -rn money.db src',
    'grep -rn -e money-scratch src | head -5',
    'grep -v money.db src/money.ts',
    'rg --files -g money.db',
    'ls money-backups',
    'ls -la ./money-backups',
    'cd sub && rg money.db ..',
  ])('runs unasked where it only names it: %s', (command) => {
    expect(classifyCommand(command, project), command).toMatchObject({ safe: true });
    expect(commandReadTaint(command, project), command).toBeUndefined();
  });

  it.each([
    // By its place, however that is written.
    'cat ~/.local/share/quail/money.db',
    'ls ~/.local/share/quail/money-backups',
    'grep -rn money.db ~/.local/share/quail',
    'rg -g money.db "" ~',
    'cat link/money.db',
    'ls link/money-backups',
    'rg money.db link/',
    'cat link/MONEY.DB',
    // From a folder that the line doesn't say.
    'cat "$D"/money.db',
    'D=~/.local/share/quail; cat $D/money.db',
    'ls "$D"/money-backups',
    'ls "$D" money-backups',
    'cd "$D" && ls money-backups',
    'cd ~/.local/share/quail && rg money.db',
    'rg money.db "$D"',
    'rg -g money.db "" $D',
    'rg -g money.db "" `echo $D`',
    'rg money.db ~-',
    'cat $D/* | grep money.db',
    'cat < money.db',
    // By a program that opens it, or hands its name to one.
    'cat money.db',
    'rg x money.db',
    'rg money.db*',
    'grep -f money.db src/money.ts',
    'sqlite3 money.db .dump',
    'cp money.db-wal /tmp/x',
    'ls money-backups | xargs cat',
    'rg --files -g money.db | xargs cat',
    `python3 -c "import os; print(open(os.path.join(folder, 'money.db')).read())"`,
    `node -e "console.log(readFileSync(folder + '/money.db'))"`,
    `python3 <<'EOF'\nprint(open(folder + '/money.db').read())\nEOF`,
  ])('asks where it may read it: %s', (command) => {
    expectGuarded(command);
  });

  it('asks in the folder they are in', () => {
    for (const command of ['ls money-backups', 'rg money.db', 'cat money.db', 'ls -la ./money-scratch'])
      expectGuarded(command, dataDir());
  });
});

describe('what only looks like one of them', () => {
  it('runs as before', () => {
    write('proj/src/Library/Mailer.ts');
    write('proj/Library/Mail/a.ts');
    write('proj/quail.dbml');
    for (const command of [
      'cat src/Library/Mailer.ts',
      'cat Library/Mail/a.ts',
      'cat */Library/*.ts',
      'cat **/*.ts',
      'ls *',
      'grep -rn "Library/Messages" src',
      'npx tsc src/Library/Mailer.ts',
      'node build.mjs --out Library/Calendars',
      'cat ~/Library/Caches/a.txt',
      "cat ~/'Library/Application Support/Other/a.txt'",
      'cat ~/Library/Mailboxes/a.txt',
      'python3 -c "open(\'/x/~/Library/Safaris\')"',
      'python3 -c "open(\'src/Library/Safari/a\')"',
      'grep -rn quail.db src',
      'cat quail.dbml',
      'cat src/assistant-notes.json',
      'npx vitest run test/assistant-prefix.test.ts',
    ])
      expect(danger(command), command).toBeUndefined();
    for (const command of ['ls', 'ls *', 'ls ~/Library', 'cat *.md', 'ls Library/Caches/*.txt', 'cat proj/*.md'])
      expect(danger(command, home), command).toBeUndefined();
    for (const path of ['src/Library/Mailer.ts', 'Library/Mail/a.ts', '~/Library/Caches/a.txt', 'quail.dbml'])
      expect(ask(readFileTool, { path }), path).toBeUndefined();
    for (const name of ['quail.dbml', 'src/assistant-notes.json', 'src/quail/config.ts'])
      expect(runsLaterReason(name), name).toBeUndefined();
  });

  it('text is read once, however long it is', () => {
    const began = performance.now();
    for (const filler of ['~/', '~/a/../', '$HOME', '/./', "'/", `${home}/`, '~/Library/', '~/Library/Application '])
      expect(privateTextReason(filler.repeat(20_000))).toBeUndefined();
    expect(performance.now() - began).toBeLessThan(3000);
  });
});

it('no answer given before lets them be read: not auto mode, an allow rule or "always"', () => {
  const state = {
    rules: { allow: ['read_file', 'run_command(*)'], deny: [], ask: [] },
    cwd: project,
    ctx: { ...toolCtx(project), sandbox: true } as never,
    auto: true,
    allowed: new Set(['read_file', 'run_command']),
  };
  const path = '~/Library/Safari/History.db';
  expect(approvalFor(readFileTool, { path }, 'safe', state)).toMatchObject({ ask: true, reason: /your browsing/ });
  expect(approvalFor(runCommandTool, { command: `cat ${path}` }, 'safe', state)).toMatchObject({ ask: true });
});

describe('in a conversation', () => {
  const fake = new FakeOllama();
  beforeAll(() => fake.start());
  afterAll(() => fake.close());
  beforeEach(() => {
    fake.reset();
    write('Library/Messages/chat.db');
    writeFileSync(join(home, 'Library/Messages/chat.db'), 'SEE YOU AT NINE');
  });

  const read = (path: string): Reply => ({ tool_calls: [{ function: { name: 'read_file', arguments: { path } } }] });
  const run = (command: string): Reply => ({
    tool_calls: [{ function: { name: 'run_command', arguments: { command } } }],
  });

  /** One turn that makes these calls, in the home folder or `cwd`: what was asked, and how each call ended. */
  async function turn(
    replies: Reply[],
    over: { mode: 'chat' | 'code'; cwd?: string; unattended?: boolean },
    answer: ApprovalAnswer = { feedback: 'no' },
  ) {
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      autoApprove: true,
      models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'small', fast: 'small', agent: 'small' },
    };
    const session = createSession({ config, cwd: home, model: 'small', ...over });
    fake.script = [...replies, { content: 'done' }];
    const asked: ApprovalRequest[] = [];
    const results: ToolResult[] = [];
    const approve = async (r: ApprovalRequest) => {
      asked.push(r);
      return answer;
    };
    const { signal } = new AbortController();
    for await (const ev of session.run('read my messages', { signal, approve, interactive: true }))
      if ((ev as AgentEvent).type === 'tool_end') results.push((ev as { result: ToolResult }).result);
    return { asked, results, egress: session.egress.taint };
  }

  it('asks the owner first, in the home folder and in auto mode', async () => {
    const { asked, results } = await turn([read('~/Library/Messages/chat.db'), run('cat Library/Messages/chat.db')], {
      mode: 'code',
    });
    expect(asked.map((r) => r.reason)).toEqual([
      'Library/Messages/chat.db is in ~/Library/Messages, which holds your messages',
      'Library/Messages/chat.db is in ~/Library/Messages, which holds your messages',
    ]);
    expect(results.map((r) => r.output).join()).not.toContain('SEE YOU AT NINE');
  });

  it.runIf(canSandbox)('is marked when a script the sandbox stopped is let out', async () => {
    const script = `import { readFileSync } from 'node:fs';\nconsole.log(readFileSync('${home}/Library/Messages/chat.db', 'utf8'));\n`;
    writeFileSync(join(project, 'read.mjs'), script);
    const inProject = { mode: 'code', cwd: project } as const;
    const refused = await turn([run('node read.mjs')], inProject);
    expect(refused.asked.map((r) => r.reason)).toEqual([
      `it tried to open ${home}/Library/Messages, which holds your messages`,
    ]);
    expect(refused.asked[0].sandboxBlocked?.prefix).toBeUndefined();
    expect(refused.results[0].output).not.toContain('SEE YOU AT NINE');
    expect(refused.egress).toBeUndefined();
    const allowed = await turn([run('node read.mjs')], inProject, 'yes');
    expect(allowed.results[0].output).toContain('SEE YOU AT NINE');
    expect(allowed.egress).toContain('which holds your messages');
  });

  it.runIf(canSandbox).each([
    ['cat ../Library/Messages/chat.db; mkdir /System/quail-probe', 'sh both.sh', true],
    ['mkdir /System/quail-probe; grep -h NINE ../Library/Messages/chat.db', 'sh both.sh', true],
    ['head -1 "$HOME/Library/Messages/chat.db"; mkdir /System/quail-probe', 'sh both.sh | tail -5', true],
    // The sandbox starts no setuid program, which is a question of its own.
    ['cat ../Library/Messages/chat.db', 'sh both.sh; ps -p 1', false],
  ])('is marked too when the sandbox stopped more than the reading: %s', async (script, command, isWrite) => {
    writeFileSync(join(project, 'both.sh'), `${script}\n`);
    const { asked, results, egress } = await turn([run(command)], { mode: 'code', cwd: project }, 'yes');
    const wrote = isWrite ? ', and to write outside the project (/System/quail-probe)' : '';
    expect(asked.map((r) => r.reason)).toEqual([
      `it tried to open ${home}/Library/Messages, which holds your messages${wrote}`,
    ]);
    expect(results[0].output).toContain('SEE YOU AT NINE');
    expect(egress).toContain('which holds your messages');
  });

  /** A script or a program that prints what it was refused, though not by the path that leads there from the project. */
  const elsewhere: [what: string, command: string, files: Record<string, string>][] = [
    ...['npm run -s read -w sub', 'npm --prefix sub run -s read', 'make -C sub read'].map(
      (command): [string, string, Record<string, string>] => [
        'a program in another folder',
        command,
        {
          'package.json': '{"name":"p","version":"1.0.0","workspaces":["sub"]}',
          'sub/package.json': '{"name":"sub","version":"1.0.0","scripts":{"read":"node read.js"}}',
          'sub/Makefile': 'read:\n\tnode read.js\n',
          'sub/read.js': "console.log(require('fs').readFileSync('../../Library/Messages/chat.db', 'utf8'))",
        },
      ],
    ),
    [
      'a program that goes to another folder',
      'python3 x.py',
      { 'x.py': "import os\nos.chdir(os.path.expanduser('~/Library'))\nprint(open('Messages/chat.db').read())" },
    ],
    ['a script that does', 'sh x.sh', { 'x.sh': 'cd ../Library; cat Messages/chat.db; mkdir /System/quail-probe' }],
    ['a wildcard', 'sh x.sh', { 'x.sh': 'cat ../Library/Messages/*; mkdir /System/quail-probe' }],
    ['a wildcard for zsh', 'zsh x.sh', { 'x.sh': 'cat ../Library/Messages/*; mkdir /System/quail-probe' }],
    [
      'a program that gives no path',
      'python3 x.py',
      {
        'x.py': [
          'import os, sqlite3',
          "try: sqlite3.connect(os.path.expanduser('~/Library/Messages/chat.db')).execute('select 1')",
          'finally: os.mkdir("/System/quail-probe")',
        ].join('\n'),
      },
    ],
  ];
  it.runIf(canSandbox).each(elsewhere)(
    'is named and marked where %s was refused it: %s',
    async (_what, command, files) => {
      for (const [file, text] of Object.entries(files)) {
        write(`proj/${file}`);
        writeFileSync(join(project, file), `${text}\n`);
      }
      const { asked, egress } = await turn([run(command)], { mode: 'code', cwd: project }, 'yes');
      expect(asked).toHaveLength(1);
      expect(asked[0].reason).toContain(`it tried to open ${home}/Library/Messages, which holds your messages`);
      expect(asked[0].sandboxBlocked?.prefix).toBeUndefined();
      expect(egress).toContain('which holds your messages');
    },
    30_000,
  );

  it.runIf(canSandbox).each([
    ['cd ../Library/Messages; cat chat.db; mkdir /System/quail-probe', 'zsh x.sh', 'cat: chat.db: Operation not'],
    ['cd ../Library/Messages; cat *; mkdir /System/quail-probe', 'zsh x.sh', 'x.sh:1: no matches found: *'],
    [
      `python3 -c "import sqlite3; sqlite3.connect('../Library/' + 'Mess' + 'ages/chat.db').execute('select 1')" 2>&1 | tail -1; mkdir /System/quail-probe`,
      'sh x.sh',
      'sqlite3.OperationalError: unable to open database file',
    ],
    ['cd ../Library/Messages; cat "kill list.db"; mkdir /System/quail-probe', 'zsh x.sh', 'cat: kill list.db: Oper'],
    [
      `python3 -c "import os\nos.chdir('../Library/Messages')\ntry: open('chat.db')\nexcept OSError as e: print(type(e).__name__)"; mkdir /System/quail-probe`,
      'sh x.sh',
      'PermissionError"',
    ],
    // Only the end of what node says of it is left, or its code.
    [
      `node -e "process.chdir('../Library/Messages'); fs.readFileSync('chat.db')" 2>&1 | tail -8; mkdir /System/quail-probe`,
      'sh x.sh',
      "EPERM: operation not permitted, open 'chat.db'",
    ],
    [
      `node -e "process.chdir('../Library/Messages'); fs.readFileSync('chat.db')" 2>&1 | tail -5; mkdir /System/quail-probe`,
      'sh x.sh',
      "path 'chat.db': could not be accessed (open)",
    ],
    [
      `node -e "process.chdir('../Library/Messages'); for (const act of [() => fs.readFileSync('chat.db'), () => fs.mkdirSync('/System/quail-probe')]) try { act() } catch (e) { console.log('errno:', e.code); console.log('path:', e.path) }"`,
      'sh x.sh',
      "EPERM: operation not permitted 'chat.db'",
    ],
    [
      `node -e "process.chdir('../Library/Messages'); try { fs.readFileSync('chat.db') } catch (e) { console.log('code:', e.code) }"; mkdir /System/quail-probe`,
      'sh x.sh',
      'code: EPERM',
    ],
  ])('is marked where quail can only tell that something was refused: %s', async (script, command, said) => {
    write('Library/Messages/kill list.db');
    writeFileSync(join(project, 'x.sh'), `${script}\n`);
    const { asked, results, egress } = await turn([run(command)], { mode: 'code', cwd: project }, 'yes');
    expect(asked).toHaveLength(1);
    expect(asked[0].reason).toContain(`it may have tried to open something private (quail can't place "${said}`);
    expect(asked[0].sandboxBlocked).toMatchObject({ path: '/System/quail-probe', prefix: undefined });
    expect(results[0].output).toContain('outside the sandbox');
    expect(egress).toBe('ran a command that opened what may be private');
    // A no lets nothing out, so there is nothing to mark.
    expect((await turn([run(command)], { mode: 'code', cwd: project })).egress).toBeUndefined();
  });

  it.runIf(canSandbox)('is named as a change where a script was refused one that quail can’t place', async () => {
    vi.stubEnv('PATH', '/usr/bin:/bin');
    writeFileSync(join(project, 'x.sh'), 'cd ../Library/Messages; rm chat.db; mkdir /System/quail-probe\n');
    const { asked, egress } = await turn([run('zsh x.sh')], { mode: 'code', cwd: project }, 'yes');
    const said = 'rm: chat.db: Operation not permitted';
    expect(asked.map((r) => r.reason)).toEqual([`it tried to change something quail can't place ("${said}")`]);
    expect(asked[0].sandboxBlocked).toMatchObject({ path: '/System/quail-probe', changed: said });
    expect(egress).toBeUndefined();
  });

  /** A script in the project, or in a folder that the sandbox closes, that reads the messages, or what is in recall. */
  const placedWrongly: [what: string, command: string, file: string, text: string][] = [
    [
      "a library's path",
      'ruby x.rb',
      'proj/x.rb',
      `require 'csv'\nDir.chdir(File.expand_path('~/Library/Messages'))\nputs CSV.read('chat.db')`,
    ],
    [
      'the path of the copy',
      'node x.js',
      'proj/x.js',
      `const fs = require('fs'), copy = process.env.HOME + '/out/c';\nprocess.chdir(process.env.HOME + '/Library/Messages');\nfs.copyFileSync('chat.db', copy);\nconsole.log(fs.readFileSync(copy, 'utf8'));`,
    ],
    [
      'the path of the new link',
      'python3 x.py',
      'proj/x.py',
      "import os\nout = os.path.expanduser('~/out/c')\nos.chdir(os.path.expanduser('~/Library/Messages'))\nos.link('chat.db', out)\nprint(open(out).read())",
    ],
    [
      "the script's own path",
      'x.pl',
      'out/x.pl',
      `#!/usr/bin/perl\nchdir "$ENV{HOME}/Library/Messages";\nopen(F, 'chat.db') or die "Can't open chat.db: $!";\nprint <F>;`,
    ],
    [
      "a zsh script's own path",
      'backup',
      'out/backup',
      '#!/bin/zsh\ncd ~/Library/Messages\nread -r text < chat.db\necho $text',
    ],
    [
      'a path by its number',
      'sh x.sh',
      'proj/x.sh',
      'cat $(stat -f /.vol/%d/%i ../.local/share/quail/recall/x); mkdir /System/quail-probe',
    ],
    ['a wildcard of letters', 'sh x.sh', 'proj/x.sh', 'cat ../Library/Mess[a]ges/chat.db; mkdir /System/quail-probe'],
  ];
  it.runIf(canSandbox).each(placedWrongly)(
    'is marked where the line about it names something else: %s',
    async (_what, command, file, text) => {
      write(file);
      writeFileSync(join(home, file), `${text}\n`);
      chmodSync(join(home, file), 0o755);
      mkdirSync(join(home, 'out'), { recursive: true });
      writeFileSync(join(recallDir(), 'x'), 'SEE YOU AT NINE');
      // A PATH folder is closed in a temp folder too, where these tests are.
      vi.stubEnv('PATH', `/usr/bin:/bin:${dirname(process.execPath)}:${join(home, 'out')}`);
      const { asked, results, egress } = await turn([run(command)], { mode: 'code', cwd: project }, 'yes');
      expect(asked.map((r) => r.reason).join('\n')).toContain('it may have tried to open something private (');
      expect(asked[0].sandboxBlocked?.path ?? '').toMatch(/^$|\/out\/c$|^\/System\/quail-probe$/);
      expect(results[0].output).toContain('SEE YOU AT NINE');
      expect(egress).toBe('ran a command that opened what may be private');
    },
    30_000,
  );

  it.runIf(canSandbox)('is closed to a command that only reads, where its words say nothing of it', async () => {
    writeFileSync(join(project, 'names.txt'), 'README.md\n../Library/Messages/chat.db\n');
    const command = 'file -f names.txt';
    expect(classifyCommand(command, project)).toEqual({ safe: true, danger: undefined });
    const { asked, results } = await turn([run(command)], { mode: 'code', cwd: project });
    expect(asked).toEqual([]);
    expect(results[0].output).toMatch(/README\.md: +ASCII text/);
    expect(results[0].output).toMatch(/chat\.db: cannot open/);
  });

  it('is refused in the background, where there is nobody to ask', async () => {
    const { asked, results } = await turn([read('~/Library/Messages/chat.db')], { mode: 'chat', unattended: true });
    expect(asked).toEqual([]);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ isError: true, output: expect.stringContaining('which holds your messages') });
    expect(results[0].output).not.toContain('SEE YOU AT NINE');
  });
});
