import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentLabel,
  agentLoaded,
  agentNumbers,
  agentPath,
  installAgent,
  macLaunchd,
  readAgent,
  removeAgent,
  startAgent,
} from '../src/schedule/launchd';
import { showNotification } from '../src/schedule/notify';
import { agentPlist, logIn, programIn } from '../src/schedule/plist';
import {
  carriedVariables,
  NoProgram,
  quailProgram,
  type Runtime,
  scheduleEnv,
  schedulePath,
} from '../src/schedule/program';
import { calendarIntervals, parseTiming } from '../src/schedule/when';
import { fakeLaunchd } from './fake-launchd';
import { realTempDir, tempDir } from './helpers';
import { takeMacCalls } from './real-mac';

afterEach(() => {
  vi.unstubAllEnvs();
});

const intervals = (when: string) => calendarIntervals(parseTiming(when) as never);

/** A plist as macOS reads it, which is the reader that counts. */
const readByMac = (plist: string) =>
  JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: plist, encoding: 'utf8' }));

const file = {
  label: agentLabel(3),
  program: ['/opt/homebrew/bin/node', '/Users/o/R&D "x" <y>/quail.js', 'schedule', 'fire', '3'],
  env: { PATH: "/opt/homebrew/bin:/Users/o/it's:/usr/bin" },
  folder: '/Users/o',
  log: '/Users/o/.local/share/quail/schedules/3.log',
  intervals: intervals('mon,thu 18:00'),
};

describe.runIf(process.platform === 'darwin')('the file launchd reads', () => {
  it('says what to run, with what, and when', () => {
    expect(readByMac(agentPlist(file))).toEqual({
      Label: 'fly.quail.schedule.3',
      ProgramArguments: file.program,
      EnvironmentVariables: file.env,
      WorkingDirectory: '/Users/o',
      StartCalendarInterval: [
        { Weekday: 1, Hour: 18, Minute: 0 },
        { Weekday: 4, Hour: 18, Minute: 0 },
      ],
      StandardOutPath: file.log,
      StandardErrorPath: file.log,
      ProcessType: 'Interactive',
    });
  });

  it('gives one time as itself, and every hour as minute 0', () => {
    expect(readByMac(agentPlist({ ...file, intervals: intervals('hourly') })).StartCalendarInterval).toEqual({
      Minute: 0,
    });
    const daily = readByMac(agentPlist({ ...file, intervals: intervals('daily 8:05') }));
    expect(daily.StartCalendarInterval).toEqual({ Hour: 8, Minute: 5 });
  });
});

describe('reading the file back', () => {
  it('finds the program and the log as they were written', () => {
    const plist = agentPlist({ ...file, log: '/Users/o/<a>&amp;/3.log' });
    expect(programIn(plist)).toEqual(file.program);
    expect(logIn(plist)).toBe('/Users/o/<a>&amp;/3.log');
  });

  it('finds nothing in a file that is not one of quail’s', () => {
    expect(programIn('<plist></plist>')).toEqual([]);
    expect(logIn('')).toBeUndefined();
  });

  it('refuses a path with a control character, which XML has no way to write', () => {
    expect(() => agentPlist({ ...file, folder: '/Users/o/a\u0007b' })).toThrow(/control character/);
  });
});

/** A program that can be run, at `path`. */
function program(path: string): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '#!/bin/sh\n');
  chmodSync(path, 0o755);
  return path;
}

describe('what launchd runs', () => {
  /** Homebrew's way of keeping node, and quail linked as `npm link` does. */
  function setUp(): Runtime & { root: string } {
    const root = realTempDir('program');
    const node = program(join(root, 'Cellar/node/26.1.0/bin/node'));
    const script = program(join(root, 'checkout/dist/quail.js'));
    mkdirSync(join(root, 'bin'));
    symlinkSync(node, join(root, 'bin/node'));
    symlinkSync(script, join(root, 'bin/quail'));
    // The folder is a temporary one, as every test's is, so another part of it stands for the Mac's.
    const ground = { temporary: [join(root, 'tmp')], homebrew: join(root, 'homebrew'), top: root };
    return { root, execPath: node, script, path: join(root, 'bin'), desktop: false, ground };
  }

  /** Puts a folder with links to the node and the quail that run in front of the PATH. */
  function linkedFirst(r: ReturnType<typeof setUp>, folder: string) {
    const at = join(r.root, folder);
    mkdirSync(at, { recursive: true });
    symlinkSync(r.execPath as string, join(at, 'node'));
    symlinkSync(r.script as string, join(at, 'quail'));
    program(join(at, 'llama-server'));
    return { ...r, path: `${at}:${r.path}` };
  }
  const links = (r: Runtime & { root: string }, folder = 'bin') => [
    join(r.root, folder, 'node'),
    join(r.root, folder, 'quail'),
  ];

  it('is the links on the PATH, which an upgrade of node keeps', () => {
    const r = setUp();
    expect(quailProgram(r)).toEqual([join(r.root, 'bin/node'), join(r.root, 'bin/quail')]);
  });

  it('is the program itself when what the PATH has is another one', () => {
    const r = setUp();
    unlinkSync(join(r.root, 'bin/node'));
    program(join(r.root, 'bin/node'));
    unlinkSync(join(r.root, 'bin/quail'));
    expect(quailProgram(r)).toEqual([r.execPath, r.script]);
  });

  it('is the shell’s own quail and node in the desktop app, which is Electron', () => {
    const r = {
      ...setUp(),
      execPath: '/Applications/Quail.app/Contents/MacOS/Quail',
      script: undefined,
      desktop: true,
    };
    expect(quailProgram(r)).toEqual([join(r.root, 'bin/node'), join(r.root, 'bin/quail')]);
  });

  it('says how to get one when the shell has none', () => {
    const r = { ...setUp(), desktop: true };
    unlinkSync(join(r.root, 'bin/quail'));
    expect(() => quailProgram(r)).toThrow(NoProgram);
    expect(() => quailProgram(r)).toThrow(/run `npm link` in quail's checkout, then quit and reopen Quail/);
    symlinkSync(r.script as string, join(r.root, 'bin/quail'));
    unlinkSync(join(r.root, 'bin/node'));
    expect(() => quailProgram(r)).toThrow(/has none\. Install it with `brew install node`/);
  });

  it('is refused when quail can’t tell where its own program is', () => {
    expect(() => quailProgram({ ...setUp(), script: undefined })).toThrow(/npm link/);
    expect(() => quailProgram({ ...setUp(), script: 'dist/quail.js' })).toThrow(/npm link/);
  });

  it.each(['tmp/x', 'project/bin', 'project/.venv/bin', 'venv/bin', 'a/node_modules/.bin'])(
    'is no link in a folder that is not there to stay: %s',
    (folder) => {
      const r = linkedFirst(setUp(), folder);
      mkdirSync(join(r.root, 'project', '.git'), { recursive: true });
      mkdirSync(join(r.root, 'venv'), { recursive: true });
      writeFileSync(join(r.root, 'venv', 'pyvenv.cfg'), '');
      for (const desktop of [false, true]) expect(quailProgram({ ...r, desktop })).toEqual(links(r));
      expect(schedulePath(links(r), r)).toBe(`${join(r.root, 'bin')}:/usr/bin:/bin:/usr/sbin:/sbin`);
    },
  );

  it.each([
    ['one that everyone', 'open', 0o777],
    ['one that a group', 'open', 0o775],
    ['one in a folder that everyone', 'open/bin', 0o777],
  ])('is no link in %s can write to', (_, folder, mode) => {
    const r = linkedFirst(setUp(), folder);
    chmodSync(join(r.root, 'open'), mode);
    expect(quailProgram(r)).toEqual(links(r));
    expect(schedulePath(links(r), r)).not.toContain('open');
  });

  it('may be a link in Homebrew’s folder, which its group can write to', () => {
    const r = linkedFirst(setUp(), 'homebrew/bin');
    chmodSync(join(r.root, 'homebrew/bin'), 0o775);
    expect(quailProgram(r)).toEqual(links(r, 'homebrew/bin'));
  });

  it('runs with the folders of its own programs and llama-server’s, Homebrew’s and the system’s, and no others', () => {
    const r = setUp();
    const at = (name: string) => join(r.root, name);
    program(at('llama/llama-server'));
    program(at('other/llama-server'));
    program(at('tools/git'));
    mkdirSync(at('homebrew/bin'), { recursive: true });
    const path = ['tools', 'llama', 'bin', 'homebrew/bin', 'other'].map(at).join(':');
    expect(schedulePath(links(r), { ...r, path: `${path}/:/usr/bin:/usr/local/games` })).toBe(
      `${at('llama')}:${at('bin')}:${at('homebrew/bin')}:/usr/bin:/bin:/usr/sbin:/sbin`,
    );
  });

  it('keeps of the PATH only folders that mean the same everywhere, each once', () => {
    const npms = '/opt/homebrew/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin';
    const relative = ['', '.', 'bin', './x', '~/bin'];
    const path = ['/a/node_modules/.bin', npms, '/opt/homebrew/bin', ...relative, '/usr/bin', '/opt/homebrew/bin'];
    const ground = { temporary: [], homebrew: '/opt/homebrew', top: '/' };
    const kept = (given: string) => schedulePath(['/usr/bin/node', '/usr/bin/quail'], { path: given, ground });
    expect(kept(path.join(':'))).toBe('/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin');
    expect(kept('')).toBe('/usr/bin:/bin:/usr/sbin:/sbin');
  });

  it('gets where quail’s folders and Ollama are and the language, and no key or program', () => {
    const env = {
      ...{ LANG: 'de_DE.UTF-8', LC_ALL: '', BRAVE_API_KEY: 'k', HOME: '/h' },
      ...{ OLLAMA_HOST: '10.0.0.2:11434', QUAIL_OLLAMA_BIN: '/tmp/ollama' },
    };
    expect(carriedVariables({ ...env, QUAIL_DATA_DIR: '/d' })).toEqual({
      QUAIL_DATA_DIR: '/d',
      OLLAMA_HOST: '10.0.0.2:11434',
      LANG: 'de_DE.UTF-8',
    });
    expect(Object.keys(scheduleEnv(['/usr/bin/node', '/usr/bin/quail']))).toContain('PATH');
  });

  it('gets each folder in full, since it doesn’t run where the schedule was made', () => {
    const env = { QUAIL_DATA_DIR: 'data', QUAIL_CONFIG_DIR: './conf', QUAIL_DB: '../q.db', XDG_DATA_HOME: '/x' };
    expect(carriedVariables(env, '/Users/o/trial')).toEqual({
      ...{ QUAIL_DATA_DIR: '/Users/o/trial/data', QUAIL_CONFIG_DIR: '/Users/o/trial/conf' },
      ...{ QUAIL_DB: '/Users/o/q.db', XDG_DATA_HOME: '/x' },
    });
  });

  it('gets no address with a password in it, which quail doesn’t use either', () => {
    for (const host of ['http://o:pw@10.0.0.2:11434', 'o:pw@10.0.0.2'])
      expect(carriedVariables({ OLLAMA_HOST: host })).toEqual({});
  });
});

describe('launchd', () => {
  it('gets the file whole and for its owner alone, in a folder that stays as it was', () => {
    const d = fakeLaunchd();
    mkdirSync(d.folder, { recursive: true, mode: 0o755 });
    installAgent(d, 3, 'text');
    expect(readAgent(d, 3)).toBe('text');
    expect(statSync(agentPath(d, 3)).mode & 0o777).toBe(0o600);
    expect(statSync(d.folder).mode & 0o777).toBe(0o755);
    expect(readdirSync(d.folder)).toEqual(['fly.quail.schedule.3.plist']);
    expect(d.calls).toEqual([`bootstrap ${agentPath(d, 3)}`]);
    expect(agentLoaded(d, 3)).toBe(true);
    expect(agentLoaded(d, 4)).toBe(false);
  });

  it('that will not take one leaves no file', () => {
    const d = fakeLaunchd();
    d.refuses.bootstrap = 'Bootstrap failed: 5: Input/output error';
    expect(() => installAgent(d, 3, 'text')).toThrow(
      'macOS would not take the schedule (Bootstrap failed: 5: Input/output error).',
    );
    expect(readdirSync(d.folder)).toEqual([]);
  });

  it('forgets one whose file or agent is already gone', () => {
    const d = fakeLaunchd();
    installAgent(d, 3, 'text');
    unlinkSync(agentPath(d, 3));
    removeAgent(d, 3);
    expect(d.loaded.size).toBe(0);
    removeAgent(d, 3);
  });

  it('starts one now without ending a run that goes on, and says why it can’t', () => {
    const d = fakeLaunchd();
    expect(startAgent(d, 3)).toMatch(/Could not find service/);
    installAgent(d, 3, 'text');
    expect(startAgent(d, 3)).toBeUndefined();
    expect(d.calls.at(-1)).toBe('kickstart gui/501/fly.quail.schedule.3');
  });

  it('has the numbers of every schedule in its folder', () => {
    const d = fakeLaunchd();
    expect(agentNumbers(d)).toEqual([]);
    installAgent(d, 7, '');
    installAgent(d, 12, '');
    writeFileSync(join(d.folder, 'fly.quail.schedule.99.plist.bak'), '');
    writeFileSync(join(d.folder, 'com.example.40.plist'), '');
    expect(agentNumbers(d).sort((a, b) => a - b)).toEqual([7, 12]);
  });
});

/** A number no schedule on the Mac these tests run on has: were a guard to fail, nothing of the owner's would go. */
const NOBODYS = 999_999_999;

describe('the Mac the tests run on', () => {
  it('is left alone by a test that forgets to hand in a fake launchd or notifier', () => {
    const d = macLaunchd();
    expect(d.folder).toBe(join(homedir(), 'Library/LaunchAgents'));
    expect(d.folder.startsWith(process.env.HOME as string)).toBe(true);
    expect(() => installAgent(d, NOBODYS, 'text')).toThrow(/refused: this is a test/);
    expect(showNotification('title', 'text')).toBe(false);
    const calls = takeMacCalls();
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatch(/A test ran the real `launchctl bootstrap gui\/\d+ .*`\. Hand in a fake one/);
    expect(calls[2]).toMatch(/osascript/);
    expect(takeMacCalls()).toEqual([]);
  });

  it('is left alone by a process with another home folder, even without the scripts', () => {
    vi.stubEnv('QUAIL_LAUNCHCTL_BIN', '');
    const d = macLaunchd();
    expect(() => installAgent(d, NOBODYS, 'text')).toThrow(
      /^macOS would not take the schedule \(HOME is .*not your home folder\)\.$/,
    );
    expect(agentLoaded(d, NOBODYS)).toBe(false);
    expect(readAgent(d, NOBODYS)).toBeUndefined();
  });

  it('shows a notification from arguments, so nothing in its text is run', () => {
    const folder = tempDir('notifier');
    const seen = join(folder, 'seen');
    const script = program(join(folder, 'osascript'));
    writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}'\n`);
    vi.stubEnv('QUAIL_OSASCRIPT_BIN', script);
    const text = `-e " & (do shell script "touch x") & "`;
    showNotification('quail', text);
    expect(existsSync(seen)).toBe(true);
    const args = execFileSync('/bin/cat', [seen], { encoding: 'utf8' }).trim().split('\n');
    expect(args.slice(-3)).toEqual(['--', 'quail', text]);
    expect(args.slice(0, -3).join(' ')).not.toContain('touch');
  });
});
