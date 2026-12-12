import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screenCheck } from '../src/doctor/screen';
import {
  ensureHelper,
  helperArgs,
  helperBinaryPath,
  helperDir,
  listApps,
  parseHelperOutput,
  ScreenError,
  screenPerms,
  takeScreenshot,
} from '../src/screen';

afterEach(() => {
  vi.unstubAllEnvs();
});

const temp = () => mkdtempSync(join(tmpdir(), 'quail-screen-'));

/** A stand-in helper: a Node script that logs its argv to `log` and prints `stdout`, exiting with `exit`. */
function fakeHelper(o: { stdout: string; exit?: number; sleepMs?: number }): { path: string; log: string } {
  const dir = temp();
  const path = join(dir, 'helper');
  const log = join(dir, 'argv.json');
  writeFileSync(
    path,
    [
      `#!${process.execPath}`,
      `require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));`,
      `setTimeout(() => { process.stdout.write(${JSON.stringify(o.stdout)}); process.exit(${o.exit ?? 0}); }, ${o.sleepMs ?? 0});`,
    ].join('\n'),
  );
  chmodSync(path, 0o755);
  return { path, log };
}

describe('helperArgs', () => {
  it('puts the command first and each option as --name value', () => {
    expect(helperArgs({ cmd: 'apps' })).toEqual(['apps']);
    expect(helperArgs({ cmd: 'tree', pid: 42, max: 100 })).toEqual(['tree', '--pid', '42', '--max', '100']);
    expect(helperArgs({ cmd: 'click', x: 10.5, y: 20, button: 'right', count: 2 })).toEqual([
      'click',
      '--x',
      '10.5',
      '--y',
      '20',
      '--button',
      'right',
      '--count',
      '2',
    ]);
    expect(helperArgs({ cmd: 'click', element: 12 })).toEqual(['click', '--element', '12']);
    expect(helperArgs({ cmd: 'key', combo: 'cmd+shift+t' })).toEqual(['key', '--combo', 'cmd+shift+t']);
    expect(helperArgs({ cmd: 'scroll', dy: -3 })).toEqual(['scroll', '--dy', '-3']);
    expect(helperArgs({ cmd: 'focus', app: 'com.apple.TextEdit' })).toEqual(['focus', '--app', 'com.apple.TextEdit']);
  });

  it('passes typed text as one argument, even when it looks like an option', () => {
    expect(helperArgs({ cmd: 'type', text: '--max "quoted"\nnext' })).toEqual([
      'type',
      '--text',
      '--max "quoted"\nnext',
    ]);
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

describe('parseHelperOutput', () => {
  it('returns the JSON object', () => {
    expect(parseHelperOutput('perms', { stdout: '{"accessibility":true}\n', stderr: '', exitCode: 0 })).toEqual({
      accessibility: true,
    });
  });

  it("throws the helper's own error with its code", () => {
    const run = () =>
      parseHelperOutput('tree', {
        stdout: '{"code":"accessibility","error":"quail needs the Accessibility permission"}',
        stderr: '',
        exitCode: 1,
      });
    expect(run).toThrow(ScreenError);
    expect(run).toThrow('quail needs the Accessibility permission');
    try {
      run();
    } catch (e) {
      expect((e as ScreenError).code).toBe('accessibility');
    }
  });

  it('maps an unknown error code to error', () => {
    try {
      parseHelperOutput('x', { stdout: '{"code":"weird","error":"boom"}', stderr: '', exitCode: 1 });
      expect.unreachable();
    } catch (e) {
      expect((e as ScreenError).code).toBe('error');
    }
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

describe('running the helper', () => {
  it('passes argv and unwraps the answer', async () => {
    const fake = fakeHelper({
      stdout: '{"apps":[{"name":"Finder","bundleId":"com.apple.finder","pid":1,"frontmost":true}]}',
    });
    expect(await listApps({ helper: fake.path })).toEqual([
      { name: 'Finder', bundleId: 'com.apple.finder', pid: 1, frontmost: true },
    ]);
    expect(JSON.parse(readFileSync(fake.log, 'utf8'))).toEqual(['apps']);
  });

  it('returns where a screenshot came from so pixels map back to points', async () => {
    const fake = fakeHelper({
      stdout: '{"path":"/tmp/s.png","width":1280,"height":776,"scale":1.175,"origin":{"x":307,"y":234},"via":"x"}',
    });
    expect(await takeScreenshot({ out: '/tmp/s.png', window: 9 }, { helper: fake.path })).toEqual({
      path: '/tmp/s.png',
      width: 1280,
      height: 776,
      scale: 1.175,
      origin: { x: 307, y: 234 },
    });
  });

  it('uses QUAIL_SCREEN_HELPER when no helper is passed', async () => {
    const fake = fakeHelper({ stdout: '{"accessibility":false,"screenRecording":true}' });
    vi.stubEnv('QUAIL_SCREEN_HELPER', fake.path);
    expect(await screenPerms()).toEqual({ accessibility: false, screenRecording: true });
  });

  it('gives up after the timeout with a plain message', async () => {
    const fake = fakeHelper({ stdout: '{}', sleepMs: 5000 });
    await expect(screenPerms({ helper: fake.path, timeoutMs: 200 })).rejects.toThrow(
      'the screen helper took longer than 0 s on perms',
    );
  });

  it('says so when the helper is missing', async () => {
    await expect(screenPerms({ helper: join(temp(), 'nope') })).rejects.toThrow("the screen helper isn't at");
  });
});

describe.skipIf(process.platform !== 'darwin')('ensureHelper', () => {
  /** A fake swiftc on PATH that writes the `-o` file and counts its runs, or fails with `stderr`. */
  function fakeSwiftc(o: { stderr?: string } = {}) {
    const bin = temp();
    const count = join(bin, 'runs');
    const script = o.stderr
      ? `#!/bin/sh\necho x >> "${count}"\necho "${o.stderr}" >&2\nexit 1\n`
      : `#!/bin/sh\necho x >> "${count}"\nwhile [ "$1" != "-o" ]; do shift; done\necho built > "$2"\n`;
    writeFileSync(join(bin, 'swiftc'), script);
    chmodSync(join(bin, 'swiftc'), 0o755);
    vi.stubEnv('PATH', bin);
    vi.stubEnv('QUAIL_SCREEN_HELPER', '');
    const data = temp();
    vi.stubEnv('QUAIL_DATA_DIR', data);
    const source = join(temp(), 'helper.swift');
    writeFileSync(source, 'print("hi")\n');
    const runs = () => (existsSync(count) ? readFileSync(count, 'utf8').trim().split('\n').length : 0);
    return { source, runs, data };
  }

  it('compiles once into the data folder, named by the source hash, and reuses it', async () => {
    const f = fakeSwiftc();
    const path = await ensureHelper({ sourcePath: f.source });
    expect(path).toBe(helperBinaryPath('print("hi")\n'));
    expect(path.startsWith(join(f.data, 'screen'))).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('built\n');
    expect(statSync(path).mode & 0o777).toBe(0o700);
    expect(statSync(helperDir()).mode & 0o777).toBe(0o700);
    expect(await ensureHelper({ sourcePath: f.source })).toBe(path);
    expect(f.runs()).toBe(1);
    expect(readdirSync(helperDir()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('shares one build between callers at the same time', async () => {
    const f = fakeSwiftc();
    const [a, b] = await Promise.all([ensureHelper({ sourcePath: f.source }), ensureHelper({ sourcePath: f.source })]);
    expect(a).toBe(b);
    expect(f.runs()).toBe(1);
  });

  it('rebuilds after the source changes and removes the old build', async () => {
    const f = fakeSwiftc();
    const first = await ensureHelper({ sourcePath: f.source });
    writeFileSync(f.source, 'print("changed")\n');
    const second = await ensureHelper({ sourcePath: f.source });
    expect(second).not.toBe(first);
    expect(existsSync(first)).toBe(false);
    expect(f.runs()).toBe(2);
  });

  it('says how to install swiftc when it is missing', async () => {
    const f = fakeSwiftc();
    vi.stubEnv('PATH', temp());
    await expect(ensureHelper({ sourcePath: f.source })).rejects.toMatchObject({
      code: 'no-swiftc',
      message: expect.stringContaining('xcode-select --install'),
    });
  });

  it('treats the xcrun shim without the tools as missing swiftc', async () => {
    const f = fakeSwiftc({ stderr: 'xcrun: error: invalid active developer path' });
    await expect(ensureHelper({ sourcePath: f.source })).rejects.toMatchObject({ code: 'no-swiftc' });
  });

  it('reports a compile error and leaves nothing behind', async () => {
    const f = fakeSwiftc({ stderr: 'helper.swift:3:1: error: cannot find foo in scope' });
    await expect(ensureHelper({ sourcePath: f.source })).rejects.toMatchObject({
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

  it("warns when the helper doesn't run", async () => {
    vi.stubEnv('QUAIL_SCREEN_HELPER', join(temp(), 'missing'));
    expect(await screenCheck('darwin')).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining("the screen helper doesn't run"),
    });
  });
});
