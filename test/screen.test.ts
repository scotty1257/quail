import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screenCheck } from '../src/doctor/screen';
import {
  click,
  ensureHelper,
  FRAME_TOLERANCE,
  formatSeconds,
  helperArgs,
  helperBinaryPath,
  helperDir,
  KEEP_FILES_MS,
  KEY_NAMES,
  listApps,
  MODIFIER_NAMES,
  normaliseNewlines,
  onlyMoves,
  parseHelperOutput,
  parseKeyCombo,
  pixelsPerPoint,
  pressElement,
  pressKey,
  pruneScreenFiles,
  readTree,
  ScreenError,
  SWIFTC,
  sameElement,
  screenPerms,
  scroll as scrollBy,
  snapshotPath,
  takeScreenshot,
  toScreenPoint,
  typeText,
} from '../src/screen';

afterEach(() => {
  vi.unstubAllEnvs();
});

const temp = () => mkdtempSync(join(tmpdir(), 'quail-screen-'));
const helperSwift = fileURLToPath(new URL('../src/screen/helper.swift', import.meta.url));

/**
 * A stand-in helper: a Node script that logs its argv to `log`, optionally writes `writeOut` to the path after
 * --out, then prints `stdout` and exits with `exit`.
 */
function fakeHelper(o: {
  stdout: string;
  exit?: number;
  sleepMs?: number;
  writeOut?: string;
  responses?: Record<string, string>;
}): {
  path: string;
  log: string;
} {
  const dir = temp();
  const path = join(dir, 'helper');
  const log = join(dir, 'argv.json');
  writeFileSync(
    path,
    [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'const argv = process.argv.slice(2);',
      `fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(argv));`,
      o.writeOut !== undefined
        ? `fs.writeFileSync(argv[argv.indexOf('--out') + 1], ${JSON.stringify(o.writeOut)}, { mode: 0o644 });`
        : '',
      `const out = (${JSON.stringify(o.responses ?? {})})[argv[0]] ?? ${JSON.stringify(o.stdout)};`,
      `setTimeout(() => { process.stdout.write(out); process.exit(${o.exit ?? 0}); }, ${o.sleepMs ?? 0});`,
    ].join('\n'),
  );
  chmodSync(path, 0o755);
  return { path, log };
}

const argvOf = (log: string) => JSON.parse(readFileSync(log, 'utf8')) as string[];
const optionOf = (argv: string[], name: string) => argv[argv.indexOf(`--${name}`) + 1];

describe('helperArgs', () => {
  it('puts the command first and each option as --name value', () => {
    expect(helperArgs({ cmd: 'apps' })).toEqual(['apps']);
    expect(helperArgs({ cmd: 'tree', pid: 42, max: 100 }, '/s.json')).toEqual([
      'tree',
      '--pid',
      '42',
      '--max',
      '100',
      '--state',
      '/s.json',
    ]);
    expect(helperArgs({ cmd: 'scroll', dy: -3, pid: 7 })).toEqual(['scroll', '--dy', '-3', '--pid', '7']);
    expect(helperArgs({ cmd: 'focus', app: 'com.apple.TextEdit' })).toEqual(['focus', '--app', 'com.apple.TextEdit']);
  });

  it('names the target app for every keyboard, scroll and point-click command', () => {
    const target = { pid: 9, bundleId: 'com.apple.TextEdit' };
    const tail = ['--pid', '9', '--bundle', 'com.apple.TextEdit'];
    expect(helperArgs({ cmd: 'type', text: 'hi', ...target })).toEqual(['type', '--text', 'hi', ...tail]);
    expect(helperArgs({ cmd: 'key', combo: 'cmd+w', ...target })).toEqual(['key', '--combo', 'cmd+w', ...tail]);
    expect(helperArgs({ cmd: 'click', x: 10.5, y: 20, button: 'right', count: 2, ...target })).toEqual([
      'click',
      '--x',
      '10.5',
      '--y',
      '20',
      ...tail,
      '--button',
      'right',
      '--count',
      '2',
    ]);
  });

  it('passes the snapshot id and state file with an element number', () => {
    expect(helperArgs({ cmd: 'click', element: 12, snapshot: 'ab12' }, '/s.json')).toEqual([
      'click',
      '--element',
      '12',
      '--snapshot',
      'ab12',
      '--state',
      '/s.json',
    ]);
    expect(helperArgs({ cmd: 'press', element: 3, snapshot: 'ab12' }, '/s.json')).toEqual([
      'press',
      '--element',
      '3',
      '--snapshot',
      'ab12',
      '--state',
      '/s.json',
    ]);
  });

  it('passes typed text as one argument, even when it looks like an option, with CRLF made LF', () => {
    expect(helperArgs({ cmd: 'type', text: '--max "quoted"\r\nnext\rlast', pid: 1 })).toEqual([
      'type',
      '--text',
      '--max "quoted"\nnext\nlast',
      '--pid',
      '1',
    ]);
    expect(normaliseNewlines('a\r\n\r\nb')).toBe('a\n\nb');
  });

  it('takes the whole screen over a window when both are given', () => {
    expect(helperArgs({ cmd: 'screenshot', out: '/tmp/a.png', screen: true, window: 5 })).toEqual([
      'screenshot',
      '--screen',
      '--out',
      '/tmp/a.png',
    ]);
    expect(helperArgs({ cmd: 'screenshot', out: '/tmp/a.png', window: 5, max: 800 })).toEqual([
      'screenshot',
      '--window',
      '5',
      '--out',
      '/tmp/a.png',
      '--max',
      '800',
    ]);
  });
});

describe('onlyMoves', () => {
  const MOVING = ['tab', 'left', 'right', 'up', 'down', 'pageup', 'pagedown', 'home', 'end'];
  const farther = ['shift+tab', 'option+left', 'alt+right', 'opt+left', 'fn+up', 'fn+left'];

  it.each([...MOVING, ...farther, ' Shift+Tab '])('knows that %s only moves', (combo) => {
    expect(onlyMoves(combo)).toBe(true);
  });

  it.each(KEY_NAMES.filter((key) => !MOVING.includes(key)))('takes %s for a key that may do more', (key) => {
    for (const combo of [key, `shift+${key}`, `cmd+${key}`]) expect(onlyMoves(combo)).toBe(false);
  });

  // They switch apps, tabs or Spaces, leave a page and what was typed there, open a file in Finder, or move a line.
  it.each([
    'cmd+tab',
    'ctrl+tab',
    'ctrl+left',
    'cmd+left',
    'command+right',
    'cmd+down',
    'option+up',
    'cmd+option+left',
    'cmd+end',
  ])('takes %s for one that may do more, though its key moves', (combo) => {
    expect(onlyMoves(combo)).toBe(false);
  });
});

describe('parseKeyCombo', () => {
  it('splits modifiers from the key', () => {
    expect(parseKeyCombo('cmd+shift+t')).toEqual({ modifiers: ['cmd', 'shift'], key: 't' });
    expect(parseKeyCombo('Return')).toEqual({ modifiers: [], key: 'return' });
    expect(parseKeyCombo('ctrl+option+f5')).toEqual({ modifiers: ['ctrl', 'option'], key: 'f5' });
  });

  it('says what is wrong with a bad combo', () => {
    expect(() => parseKeyCombo('cmd+')).toThrow('has an empty part');
    expect(() => parseKeyCombo('')).toThrow('has an empty part');
    expect(() => parseKeyCombo('hyper+t')).toThrow("hyper in hyper+t isn't a modifier");
    expect(() => parseKeyCombo('cmd+launch')).toThrow('unknown key launch in cmd+launch');
  });

  it('matches the key and modifier names the Swift helper knows', () => {
    const swift = readFileSync(helperSwift, 'utf8');
    const table = (name: string) => {
      const start = swift.indexOf(`let ${name}:`);
      const body = swift.slice(start, swift.indexOf('\n]\n', start));
      return [...body.matchAll(/"((?:[^"\\]|\\.)+)":/g)].map((m) => m[1].replace(/\\\\/g, '\\')).sort();
    };
    expect(table('keyCodes')).toEqual([...KEY_NAMES].sort());
    expect(table('modifierFlags')).toEqual([...MODIFIER_NAMES].sort());
  });

  it('sends the trimmed, lower-case combo', async () => {
    const fake = fakeHelper({ stdout: '{"ok":true}' });
    await pressKey({ combo: ' Cmd+W ', pid: 5, bundleId: 'com.apple.TextEdit' }, { helper: fake.path });
    expect(optionOf(argvOf(fake.log), 'combo')).toBe('cmd+w');
  });

  it('stops pressKey before the helper runs', async () => {
    const fake = fakeHelper({ stdout: '{"ok":true}' });
    await expect(pressKey({ combo: 'cmd+nope', pid: 1 }, { helper: fake.path })).rejects.toMatchObject({
      code: 'usage',
    });
    expect(existsSync(fake.log)).toBe(false);
  });
});

describe('sameElement', () => {
  const saved = { role: 'AXButton', texts: { title: 'Delete' }, frame: [100, 200, 80, 24] };
  const now = (
    over: Partial<{
      role: string;
      texts: Record<string, string>;
      frame: { x: number; y: number; w: number; h: number };
    }> = {},
  ) => ({
    role: 'AXButton',
    texts: { title: 'Delete' },
    frame: { x: 100, y: 200, w: 80, h: 24 },
    ...over,
  });

  it('accepts the same element drifted by up to 4 points', () => {
    expect(sameElement(saved, now())).toBe(true);
    expect(sameElement(saved, now({ frame: { x: 104, y: 196, w: 84, h: 20 } }))).toBe(true);
  });

  it('refuses a move past the tolerance, a changed role or text, or a missing frame', () => {
    expect(sameElement(saved, now({ frame: { x: 104.5, y: 200, w: 80, h: 24 } }))).toBe(false);
    expect(sameElement(saved, now({ role: 'AXCheckBox' }))).toBe(false);
    expect(sameElement(saved, now({ texts: { title: 'Save' } }))).toBe(false);
    expect(sameElement(saved, now({ texts: { title: 'Delete', value: '1' } }))).toBe(false);
    expect(sameElement(saved, now({ texts: {} }))).toBe(false);
    expect(sameElement(saved, { role: 'AXButton', texts: { title: 'Delete' } })).toBe(false);
  });

  it('uses the same tolerance as the Swift helper', () => {
    expect(FRAME_TOLERANCE).toBe(4);
    expect(readFileSync(helperSwift, 'utf8')).toContain('let frameTolerance = 4.0');
  });
});

describe('the Swift helper fails closed', () => {
  const swift = () => readFileSync(helperSwift, 'utf8');

  it("refuses when it can't confirm the target isn't quail's terminal", () => {
    expect(swift()).toContain('func protectedPids() -> Set<Int>?');
    expect(swift()).toContain("quail couldn't confirm the target isn't its own terminal");
  });

  it('refuses a point with no window under it, and a scroll with no mouse location', () => {
    expect(swift()).toContain('nothing is on screen at');
    expect(swift()).toContain("quail couldn't tell where the mouse is");
  });

  it('creates every file 0600', () => {
    expect(swift()).toContain('umask(0o077)');
  });
});

describe('screenshot maths', () => {
  it('keeps Retina density until the long edge would pass the limit', () => {
    expect(pixelsPerPoint(400, 300, 2, 1280)).toBe(2);
    expect(pixelsPerPoint(2064, 1290, 2, 1280)).toBeCloseTo(1280 / 2064);
    expect(pixelsPerPoint(0, 0, 2, 1280)).toBe(1);
  });

  it('maps an image pixel back to screen points', () => {
    expect(toScreenPoint({ origin: { x: 307, y: 234 }, scale: 1.175 }, 100, 40)).toEqual({ x: 424.5, y: 281 });
  });
});

describe('parseHelperOutput', () => {
  it('returns the JSON object', () => {
    expect(parseHelperOutput('perms', { stdout: '{"accessibility":true}\n', stderr: '', exitCode: 0 })).toEqual({
      accessibility: true,
    });
  });

  it("throws the helper's own error with its code", () => {
    for (const code of ['accessibility', 'focus', 'self', 'gone'] as const) {
      try {
        parseHelperOutput('tree', { stdout: JSON.stringify({ code, error: 'why' }), stderr: '', exitCode: 1 });
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(ScreenError);
        expect(e).toMatchObject({ code, message: 'why' });
      }
    }
  });

  it('names Quail for a missing permission in the desktop app, and the terminal elsewhere', () => {
    const said = (code: string, inApp: boolean) => {
      const error = 'Turn it on for the terminal app you run quail in.';
      try {
        parseHelperOutput('tree', { stdout: JSON.stringify({ code, error }), stderr: '', exitCode: 1 }, inApp);
      } catch (e) {
        return (e as ScreenError).message;
      }
    };
    expect(said('accessibility', false)).toBe('Turn it on for the terminal app you run quail in.');
    expect(said('accessibility', true)).toMatch(/Turn it on for Quail under .*Accessibility, then quit and reopen/);
    expect(said('screen-recording', true)).toMatch(/for Quail under .*Screen Recording, then quit and reopen/);
  });

  it('maps an unknown error code to error', () => {
    expect(() =>
      parseHelperOutput('x', { stdout: '{"code":"weird","error":"boom"}', stderr: '', exitCode: 1 }),
    ).toThrow(expect.objectContaining({ code: 'error' }));
  });

  it('describes a crash by its stderr, and output that is not JSON', () => {
    expect(() =>
      parseHelperOutput('screenshot', { stdout: '', stderr: 'Assertion failed: did_initialize', exitCode: null }),
    ).toThrow('the screen helper failed on screenshot: Assertion failed: did_initialize');
    expect(() => parseHelperOutput('apps', { stdout: 'hello', stderr: '', exitCode: 0 })).toThrow(
      "the screen helper's answer to apps isn't JSON: hello",
    );
    expect(() => parseHelperOutput('apps', { stdout: '', stderr: '', exitCode: 0 })).toThrow('(nothing)');
  });
});

describe('formatSeconds', () => {
  it('never rounds a short timeout down to 0 s', () => {
    expect(formatSeconds(200)).toBe('0.2 s');
    expect(formatSeconds(1500)).toBe('1.5 s');
    expect(formatSeconds(15_000)).toBe('15 s');
  });
});

describe('running the helper', () => {
  it('passes argv and unwraps the answer', async () => {
    const fake = fakeHelper({
      stdout: '{"apps":[{"name":"Finder","bundleId":"com.apple.finder","pid":1,"frontmost":true}]}',
    });
    expect(await listApps({ helper: fake.path })).toEqual([
      { name: 'Finder', bundleId: 'com.apple.finder', pid: 1, frontmost: true },
    ]);
    expect(argvOf(fake.log)).toEqual(['apps']);
  });

  it("keeps each session's snapshot in its own private file", async () => {
    const fake = fakeHelper({ stdout: '{"pid":1,"window":2,"snapshot":"ab12","elements":[],"truncated":false}' });
    const tree = await readTree({ pid: 1 }, { helper: fake.path, session: 's1' });
    expect(tree.snapshot).toBe('ab12');
    const state = optionOf(argvOf(fake.log), 'state');
    expect(state).toBe(join(helperDir(), 'snapshots', 's1.json'));
    expect(statSync(join(helperDir(), 'snapshots')).mode & 0o777).toBe(0o700);
    await pressElement({ element: 3, snapshot: 'ab12' }, { helper: fake.path, session: 's2' });
    expect(optionOf(argvOf(fake.log), 'state')).toBe(join(helperDir(), 'snapshots', 's2.json'));
    expect(optionOf(argvOf(fake.log), 'snapshot')).toBe('ab12');
    await click({ element: 3, snapshot: 'ab12' }, { helper: fake.path });
    expect(optionOf(argvOf(fake.log), 'state')).not.toBe(state);
    expect(() => snapshotPath('../escape')).toThrow("isn't a usable session name");
  });

  it('passes the target app with typed text', async () => {
    const fake = fakeHelper({ stdout: '{"ok":true}' });
    await typeText({ text: 'hi', pid: 5, bundleId: 'com.apple.TextEdit' }, { helper: fake.path });
    expect(argvOf(fake.log)).toEqual(['type', '--text', 'hi', '--pid', '5', '--bundle', 'com.apple.TextEdit']);
  });

  it('looks up the bundle id when the caller gave only a pid', async () => {
    const fake = fakeHelper({
      stdout: '{"ok":true}',
      responses: { apps: '{"apps":[{"name":"TextEdit","bundleId":"com.apple.TextEdit","pid":5,"frontmost":true}]}' },
    });
    await typeText({ text: 'hi', pid: 5 }, { helper: fake.path });
    expect(optionOf(argvOf(fake.log), 'bundle')).toBe('com.apple.TextEdit');
    await expect(scrollBy({ dy: 1, pid: 6 }, { helper: fake.path })).rejects.toMatchObject({ code: 'gone' });
  });

  it('deletes snapshots and screenshots older than a day', () => {
    const now = Date.now();
    const files = ['snapshots/old.json', 'snapshots/new.json', 'shots/old.png', 'shots/new.png'].map((f) =>
      join(helperDir(), f),
    );
    for (const f of files) {
      mkdirSync(join(f, '..'), { recursive: true, mode: 0o700 });
      writeFileSync(f, 'x');
    }
    const old = (now - KEEP_FILES_MS - 60_000) / 1000;
    utimesSync(files[0], old, old);
    utimesSync(files[2], old, old);
    expect(pruneScreenFiles(now)).toBe(2);
    expect(files.map((f) => existsSync(f))).toEqual([false, true, false, true]);
  });

  it('saves screenshots in the private shots folder, readable only by the user', async () => {
    const fake = fakeHelper({
      stdout: '{"path":"/x.png","width":1280,"height":776,"scale":1.175,"origin":{"x":307,"y":234},"via":"x"}',
      writeOut: 'png',
    });
    const shot = await takeScreenshot({ window: 9 }, { helper: fake.path });
    expect(shot).toEqual({ path: '/x.png', width: 1280, height: 776, scale: 1.175, origin: { x: 307, y: 234 } });
    const out = optionOf(argvOf(fake.log), 'out');
    expect(out.startsWith(join(helperDir(), 'shots'))).toBe(true);
    expect(statSync(join(helperDir(), 'shots')).mode & 0o777).toBe(0o700);
    expect(statSync(out).mode & 0o777).toBe(0o600);
  });

  it('passes an out path that starts with - as an absolute path', async () => {
    const fake = fakeHelper({ stdout: '{"path":"x","width":1,"height":1,"scale":1,"origin":{"x":0,"y":0}}' });
    const cwd = temp();
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    try {
      await takeScreenshot({ out: '-l1', screen: true }, { helper: fake.path });
    } finally {
      vi.restoreAllMocks();
    }
    expect(optionOf(argvOf(fake.log), 'out')).toBe(join(cwd, '-l1'));
  });

  it('removes a half-written screenshot when the capture fails, but never a file that was there', async () => {
    const failing = fakeHelper({ stdout: '{"code":"error","error":"capture failed"}', exit: 1, writeOut: 'partial' });
    const dir = temp();
    const fresh = join(dir, 'new.png');
    await expect(takeScreenshot({ out: fresh, screen: true }, { helper: failing.path })).rejects.toThrow(
      'capture failed',
    );
    expect(existsSync(fresh)).toBe(false);
    const old = join(dir, 'old.png');
    writeFileSync(old, 'keep');
    await expect(takeScreenshot({ out: old, screen: true }, { helper: failing.path })).rejects.toThrow();
    expect(existsSync(old)).toBe(true);
  });

  it('uses QUAIL_SCREEN_HELPER when no helper is passed', async () => {
    const fake = fakeHelper({ stdout: '{"accessibility":false,"screenRecording":true}' });
    vi.stubEnv('QUAIL_SCREEN_HELPER', fake.path);
    expect(await screenPerms()).toEqual({ accessibility: false, screenRecording: true });
  });

  it('gives up after the timeout with a plain message', async () => {
    const fake = fakeHelper({ stdout: '{}', sleepMs: 5000 });
    await expect(screenPerms({ helper: fake.path, timeoutMs: 200 })).rejects.toThrow(
      'the screen helper took longer than 0.2 s on perms',
    );
  });

  it('says what to do when the helper is missing', async () => {
    const missing = join(temp(), 'nope');
    await expect(screenPerms({ helper: missing })).rejects.toThrow('run quail doctor');
    vi.stubEnv('QUAIL_SCREEN_HELPER', missing);
    await expect(screenPerms()).rejects.toThrow('unset or fix QUAIL_SCREEN_HELPER');
  });
});

describe.skipIf(process.platform !== 'darwin')('ensureHelper', () => {
  /** A fake swiftc that writes the `-o` file and counts its runs, or fails with `stderr`. */
  function fakeSwiftc(o: { stderr?: string } = {}) {
    const bin = temp();
    const count = join(bin, 'runs');
    const swiftc = join(bin, 'swiftc');
    const script = o.stderr
      ? `#!/bin/sh\necho x >> "${count}"\necho "${o.stderr}" >&2\nexit 1\n`
      : `#!/bin/sh\necho x >> "${count}"\nwhile [ "$1" != "-o" ]; do shift; done\necho built > "$2"\n`;
    writeFileSync(swiftc, script);
    chmodSync(swiftc, 0o755);
    vi.stubEnv('QUAIL_SCREEN_HELPER', '');
    const data = temp();
    vi.stubEnv('QUAIL_DATA_DIR', data);
    const source = join(temp(), 'helper.swift');
    writeFileSync(source, 'print("hi")\n');
    const runs = () => (existsSync(count) ? readFileSync(count, 'utf8').trim().split('\n').length : 0);
    return { source, runs, data, swiftc };
  }

  it('compiles once into the data folder, named by the source hash, and reuses it', async () => {
    const f = fakeSwiftc();
    const onBuild = vi.fn();
    const path = await ensureHelper({ sourcePath: f.source, swiftc: f.swiftc, onBuild });
    expect(path).toBe(helperBinaryPath('print("hi")\n'));
    expect(path.startsWith(join(f.data, 'screen'))).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('built\n');
    expect(statSync(path).mode & 0o777).toBe(0o700);
    expect(statSync(helperDir()).mode & 0o777).toBe(0o700);
    expect(await ensureHelper({ sourcePath: f.source, swiftc: f.swiftc, onBuild })).toBe(path);
    expect(f.runs()).toBe(1);
    expect(onBuild).toHaveBeenCalledTimes(1);
    expect(readdirSync(helperDir()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('shares one build between callers at the same time', async () => {
    const f = fakeSwiftc();
    const o = { sourcePath: f.source, swiftc: f.swiftc };
    const [a, b] = await Promise.all([ensureHelper(o), ensureHelper(o)]);
    expect(a).toBe(b);
    expect(f.runs()).toBe(1);
  });

  it('rebuilds after the source changes and removes the old build', async () => {
    const f = fakeSwiftc();
    const o = { sourcePath: f.source, swiftc: f.swiftc };
    const first = await ensureHelper(o);
    writeFileSync(f.source, 'print("changed")\n');
    const second = await ensureHelper(o);
    expect(second).not.toBe(first);
    expect(existsSync(first)).toBe(false);
    expect(f.runs()).toBe(2);
  });

  it('refuses a cached helper that is a symlink', async () => {
    const f = fakeSwiftc();
    const target = helperBinaryPath('print("hi")\n');
    await ensureHelper({ sourcePath: f.source, swiftc: f.swiftc });
    const elsewhere = join(temp(), 'evil');
    writeFileSync(elsewhere, '#!/bin/sh\n');
    rmSync(target);
    symlinkSync(elsewhere, target);
    await expect(ensureHelper({ sourcePath: f.source, swiftc: f.swiftc })).rejects.toMatchObject({
      code: 'build',
      message: expect.stringContaining('delete it and try again'),
    });
  });

  it('builds with /usr/bin/swiftc, never one found on PATH', () => {
    expect(SWIFTC).toBe('/usr/bin/swiftc');
  });

  it('says how to install swiftc when it is missing', async () => {
    const f = fakeSwiftc();
    await expect(ensureHelper({ sourcePath: f.source, swiftc: join(temp(), 'swiftc') })).rejects.toMatchObject({
      code: 'no-swiftc',
      message: expect.stringContaining('xcode-select --install'),
    });
  });

  it('treats the xcrun shim without the tools as missing swiftc', async () => {
    const f = fakeSwiftc({ stderr: 'xcrun: error: invalid active developer path' });
    await expect(ensureHelper({ sourcePath: f.source, swiftc: f.swiftc })).rejects.toMatchObject({
      code: 'no-swiftc',
    });
  });

  it('reports a compile error and leaves nothing behind', async () => {
    const f = fakeSwiftc({ stderr: 'helper.swift:3:1: error: cannot find foo in scope' });
    await expect(ensureHelper({ sourcePath: f.source, swiftc: f.swiftc })).rejects.toMatchObject({
      code: 'build',
      message: "the screen helper didn't compile: helper.swift:3:1: error: cannot find foo in scope",
    });
    expect(readdirSync(helperDir())).toEqual([]);
  });
});

describe('the Screen control doctor line', () => {
  it('is off on other systems', async () => {
    expect(await screenCheck('linux')).toEqual({ name: 'Screen control', status: 'ok', detail: 'macOS only — off' });
  });

  it('passes with both permissions', async () => {
    vi.stubEnv('QUAIL_SCREEN_HELPER', fakeHelper({ stdout: '{"accessibility":true,"screenRecording":true}' }).path);
    expect(await screenCheck('darwin')).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('helper built'),
    });
  });

  it('names the missing permission and where to turn it on', async () => {
    vi.stubEnv('QUAIL_SCREEN_HELPER', fakeHelper({ stdout: '{"accessibility":false,"screenRecording":true}' }).path);
    const check = await screenCheck('darwin');
    expect(check).toMatchObject({ status: 'warn', detail: 'helper built · Accessibility off' });
    expect(check.fix).toContain('the terminal app you run quail in');
    expect(check.fix).toContain('Privacy & Security');
  });

  it('names Quail in the desktop app, which is what macOS lists there', async () => {
    vi.stubEnv('QUAIL_SCREEN_HELPER', fakeHelper({ stdout: '{"accessibility":false,"screenRecording":false}' }).path);
    const check = await screenCheck('darwin', undefined, 'app');
    expect(check.fix).toBe(
      'Turn on Accessibility and Screen Recording for Quail (System Settings → Privacy & Security), then quit and reopen it',
    );
  });

  it("warns when the helper doesn't run", async () => {
    vi.stubEnv('QUAIL_SCREEN_HELPER', join(temp(), 'missing'));
    expect(await screenCheck('darwin')).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining("the screen helper doesn't run"),
    });
  });
});
