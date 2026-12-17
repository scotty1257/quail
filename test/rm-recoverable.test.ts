import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyCommand } from '../src/tools/classify';
import { runCommandTool } from '../src/tools/shell';
import { tempDir } from './helpers';

const RM_REASON = 'recursive/forced delete';

let project: string;
let outside: string;

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), 'quail-rm-proj-'));
  outside = mkdtempSync(join(tmpdir(), 'quail-rm-outside-'));
  mkdirSync(join(project, 'src', 'types'), { recursive: true });
  writeFileSync(join(project, 'src', 'types', 'a.ts'), '');
  writeFileSync(join(project, 'src', 'db.ts'), '');
  mkdirSync(join(project, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(project, 'node_modules', 'x', 'i.js'), '');
  mkdirSync(join(project, '.git'));
  mkdirSync(join(project, '.quail'));
  symlinkSync(outside, join(project, 'src', 'link'));
});

const yes = vi.fn(() => true);
const no = () => false;

describe('rm -rf of files quail can restore is not a danger', () => {
  it.each([
    'rm -rf src/types',
    'rm -f src/db.ts',
    'rm src/db.ts && rm -rf src/types && ls src',
    'rm -rf node_modules dist',
    'rm -rf src/types 2>/dev/null',
    'cd src && rm -rf types',
    'rm -rf -- src/types',
    'rm -fr ./src/types',
  ])('%j is not a danger when the paths are recoverable', (command) => {
    expect(classifyCommand(command, project, { deleteRecoverable: yes }).danger).toBeUndefined();
  });

  it('asks the recoverable check about the real paths of the deleted folder', () => {
    yes.mockClear();
    classifyCommand('rm -rf src/types', project, { deleteRecoverable: yes });
    expect(yes).toHaveBeenCalledWith([join(realpathSync(project), 'src', 'types')]);
  });
});

describe('rm -rf stays a danger when it is not clearly recoverable', () => {
  it.each([
    'rm -rf .',
    'rm -rf ./',
    'rm -rf src/..',
    'rm -rf ..',
    'rm -rf ../other',
    'rm -rf /usr/local/x',
    'rm -rf ~/x',
    'rm -rf *',
    'rm -rf src/*',
    'rm -rf "$PWD"',
    'rm -rf $DIR',
    'rm -rf "$(pwd)/src"',
    'rm -rf',
    "sh -c 'rm -rf src/types'",
    'xargs rm -rf < list.txt',
    'find . -name x -exec rm -rf {} +',
    'command rm -rf src/types',
    'sudo rm -rf src/types',
    'rm -rf .git',
    'rm -rf .quail',
    'rm -rf src/link/',
    'rm -rf src/types; git push',
  ])('%j is still a danger with deleteRecoverable = yes', (command) => {
    expect(classifyCommand(command, project, { deleteRecoverable: yes }).danger).toBeDefined();
  });

  it('is a danger when deleteRecoverable says no', () => {
    expect(classifyCommand('rm -rf src/types', project, { deleteRecoverable: no }).danger).toBe(RM_REASON);
    expect(classifyCommand('rm -f src/db.ts', project, { deleteRecoverable: no }).danger).toBe(RM_REASON);
  });

  it('is a danger with no third argument, as before', () => {
    expect(classifyCommand('rm -rf src/types', project).danger).toBe(RM_REASON);
  });
});

// The Mac's volume finds /bin/rm for RM (#193). A capital RM behind a wrapper must keep its danger exactly as `rm`
// does there: the reader can't say which folder the wrapper runs it in, so the paths it would check are not the ones
// that get deleted (`find app -execdir RM -rf src ;` deletes app/src, not src).
describe('RM in capitals keeps its danger wherever rm does, though the paths are recoverable', () => {
  const danger = (command: string) => classifyCommand(command, project, { deleteRecoverable: yes }).danger;

  it.each([
    'find src -type d -execdir RM -rf types ;',
    'find src -type d -exec RM -rf {} ;',
    'env -C src RM -rf types',
    'ssh mac RM -rf src/types',
    'command RM -rf src/types',
    "sh -c 'RM -rf src/types'",
    'SH -c "RM -rf src/types"',
    '/BIN/RM -rf src/types',
    '/bin/RM -rf src/types',
    'sudo RM -rf src/types',
    'echo src/types | xargs RM -rf',
    'nohup RM -rf src/types',
    'ls && command RM -rf src/types',
    // Wrappers the reader does not know: only the whole line shows that an rm is in there.
    'arch -arm64 RM -rf src/types',
    'script -q /dev/null RM -rf src/types',
    'caffeinate -i RM -rf src/types',
  ])('%j', (command) => {
    expect(danger(command)).toBe(RM_REASON);
    // The same line in lower case is the reference: it asked before, and still does.
    expect(
      danger(
        command
          .replace(/\bRM\b/g, 'rm')
          .replace(/\bSH\b/g, 'sh')
          .replace('/BIN/', '/bin/'),
      ),
    ).toBe(RM_REASON);
  });

  it('a plain RM of recoverable project files runs like rm', () => {
    expect(danger('RM -rf src/types')).toBeUndefined();
    expect(danger('Rm -f src/db.ts')).toBeUndefined();
    expect(classifyCommand('RM -rf src/types', project, { deleteRecoverable: no }).danger).toBe(RM_REASON);
    expect(classifyCommand('RM -rf src/types', project).danger).toBe(RM_REASON);
    expect(danger('RM -rf ../other')).toBe(RM_REASON);
  });
});

describe('run_command alwaysAsk follows the context field', () => {
  // Built inside each test: `project` is only set by beforeAll.
  const ctxBase = () => ({ cwd: project, config: {}, signal: new AbortController().signal });

  it('does not ask for a recoverable rm when the context says so', () => {
    const ctx = { ...ctxBase(), deleteRecoverable: yes } as never;
    expect(runCommandTool.alwaysAsk!({ command: 'rm -rf src/types' }, ctx)).toBeUndefined();
  });

  it('asks for rm -rf when the context has no deleteRecoverable', () => {
    const ctx = { ...ctxBase() } as never;
    expect(runCommandTool.alwaysAsk!({ command: 'rm -rf src/types' }, ctx)).toBeDefined();
  });
});

// A model on iOS work writes throwaway scripts and screenshots to /tmp and clears them before the next try. rm -f of
// such a file outside the project is not a danger: it is a temp file, and temp writes already run unasked.
describe('a forced rm of scratch files in a temp folder is not a danger', () => {
  const temp = tmpdir();
  const missing = `/tmp/quail-no-such-file-${process.pid}-${Date.now()}.swift`;
  // Outside every temp folder: the checkout quail is tested in.
  const repo = process.cwd();
  // Made while the tests are collected, so the cases below can name them.
  const scratch = tempDir('rm-scratch');
  const slashTmp = mkdtempSync('/tmp/quail-rm-scratch-');

  beforeAll(() => {
    vi.stubEnv('TMPDIR', temp);
    writeFileSync(join(scratch, 'winlist.swift'), '');
    writeFileSync(join(scratch, 'tasklist_shot.png'), '');
    mkdirSync(join(scratch, 'somedir'));
    symlinkSync(repo, join(scratch, 'out'));
    symlinkSync(join(repo, 'package.json'), join(scratch, 'pkg'));
    writeFileSync(join(slashTmp, 'winid.swift'), '');
  });
  afterAll(() => {
    rmSync(slashTmp, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const danger = (command: string) => classifyCommand(command, project).danger;

  it('runs the line from the iOS session: regular files in the temp folders, then pgrep', () => {
    const command = `rm -f ${scratch}/winlist.swift ${slashTmp}/winid.swift ${scratch}/tasklist_shot.png; pgrep -fl TaskList`;
    expect(danger(command)).toBeUndefined();
    expect(classifyCommand(command, project, { deleteRecoverable: no }).danger).toBeUndefined();
  });

  it.each([
    `rm -f ${missing}`,
    `rm -rf ${scratch}/winlist.swift`,
    `rm -f ${scratch}/not-there.txt ${scratch}/tasklist_shot.png`,
    `rm -f -- ${slashTmp}/winid.swift`,
    `rm -f ${slashTmp}/./winid.swift 2>/dev/null`,
    // Only statements that read, or other deletes, come first.
    `ls ${scratch} && rm -f ${scratch}/winlist.swift`,
    `rm -f ${scratch}/winlist.swift; rm -f ${missing}; pgrep -fl TaskList`,
  ])('runs %j', (command) => {
    expect(danger(command)).toBeUndefined();
  });

  it('leaves a temp write unasked too', () => {
    expect(danger(`cat > ${missing}`)).toBeUndefined();
    expect(danger(`echo hi > ${scratch}/winlist.swift`)).toBeUndefined();
  });

  it('combines a scratch file with a recoverable project file, asking about the project file only', () => {
    const check = vi.fn(() => true);
    const command = `rm -f ${scratch}/winlist.swift src/db.ts`;
    expect(classifyCommand(command, project, { deleteRecoverable: check }).danger).toBeUndefined();
    expect(check).toHaveBeenCalledWith([join(realpathSync(project), 'src', 'db.ts')]);
    expect(classifyCommand(command, project, { deleteRecoverable: no }).danger).toBe(RM_REASON);
    expect(danger(command)).toBe(RM_REASON);
  });

  it.each([
    'rm -rf /tmp',
    'rm -rf /tmp/',
    'rm -rf /private/tmp',
    `rm -rf ${temp}`,
    `rm -rf ${scratch}/somedir`,
    `rm -f ${scratch}/somedir/`,
    `rm -f ${scratch}/winlist.swift/`,
    `rm -f ${scratch}/.`,
    'rm -f /tmp/*.swift',
    'rm -f $X',
    `rm -f "${scratch}/$NAME"`,
    'rm -f /tmp/../etc/hosts',
    `rm -f ${scratch}/../${scratch.split('/').pop()}/winlist.swift`,
    // The folder it sits in leads out of every temp folder.
    `rm -f ${scratch}/out/package.json`,
    // A symlink is not a regular file, whatever it points to.
    `rm -f ${scratch}/pkg`,
    'rm -f ~/x',
    `rm -f ${repo}/package.json`,
    `sh -c 'rm -f ${scratch}/winlist.swift'`,
    `echo ${scratch}/winlist.swift | xargs rm -f`,
    `sudo rm -f ${scratch}/winlist.swift`,
    `rm -f ${scratch}/winlist.swift; rm -rf ${scratch}/somedir`,
    // An earlier statement can put a folder or someone's file where the scratch file was when quail looked.
    `mv ~/Documents ${missing}; rm -rf ${missing}`,
    `mv src ${missing} && rm -rf ${missing}`,
    `rm -f ${missing} && mv ~/Documents ${missing} && rm -rf ${missing}`,
    `mv ~/Documents/thesis.docx ${missing}; rm -f ${missing}`,
    `cp -r src ${missing}; rm -rf ${missing}`,
    `ln -s ~/Documents ${missing} && rm -rf ${missing}`,
    `mv src ${scratch}/winlist.swift; rm -rf ${scratch}/winlist.swift`,
    // Background and pipes run the statements side by side, so a later one can race the rm.
    `rm -rf ${missing} & mv src ${missing}`,
    `rm -rf ${missing} | mv src ${missing}`,
  ])('still asks for %j', (command) => {
    expect(danger(command)).toBeDefined();
    expect(classifyCommand(command, project, { deleteRecoverable: yes }).danger).toBeDefined();
  });

  it('does not count a TMPDIR outside the temp folders as one', () => {
    vi.stubEnv('TMPDIR', repo);
    try {
      expect(danger(`rm -f ${repo}/package.json`)).toBe(RM_REASON);
      expect(danger(`rm -f ${repo}/no-such-file`)).toBe(RM_REASON);
    } finally {
      vi.stubEnv('TMPDIR', temp);
    }
  });

  // Every user's temp folder sits under /private/var/folders; only the per-user `…/<xx>/<hash>/T` shape counts.
  it.runIf(process.platform === 'darwin')('does not count a TMPDIR of any folder under /private/var/folders', () => {
    const above = realpathSync(join(temp, '..'));
    vi.stubEnv('TMPDIR', above);
    try {
      expect(danger(`rm -f ${above}/C/no-such-file`)).toBe(RM_REASON);
    } finally {
      vi.stubEnv('TMPDIR', temp);
    }
  });

  it('counts files in the project as project files, though the project is in a temp folder', () => {
    expect(classifyCommand('rm -f src/db.ts', project, { deleteRecoverable: no }).danger).toBe(RM_REASON);
    expect(danger(`rm -f ${project}/src/db.ts`)).toBe(RM_REASON);
  });
});
