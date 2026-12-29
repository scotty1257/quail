import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MacScriptError, runMacScript, runMacScriptSync } from '../src/util/macscript';
import { realTempDir } from './helpers';

/**
 * What a script that opens a file from anywhere can't do, even if the file takes it over. Each test tries it for real,
 * and most try the same without the sandbox as well: a probe that never works would prove nothing.
 */

const never = () => new AbortController().signal;
const NOTHING = Buffer.alloc(0);

/** Runs a script as quail does. */
const sandboxed = (script: string, args: string[] = []) => runMacScript({ script, args, input: NOTHING }, never());

/** Runs the same script with nothing around it. */
function free(script: string, args: string[] = []): string {
  const r = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, ...args], { encoding: 'utf8' });
  return r.stdout.trim();
}

/** Asks macOS which of these operations the script may do. It says so without doing any. */
const MAY = `
ObjC.bindFunction('sandbox_check', ['int', ['int', 'char *', 'int']]);
ObjC.bindFunction('getpid', ['int', []]);
function run(operations) {
  return operations.map((o) => o + ' ' + ($.sandbox_check($.getpid(), o, 0) ? 'denied' : 'allowed')).join('\\n');
}`;

const READ_FILE = `
ObjC.import('Foundation');
function run([path]) {
  const data = $.NSData.dataWithContentsOfFile(path);
  return data.isNil() ? 'nothing' : String(data.length);
}`;

afterEach(() => vi.unstubAllEnvs());

describe.skipIf(process.platform !== 'darwin')('a script that opens a file from anywhere', { timeout: 60_000 }, () => {
  it('gets the file and its arguments, and gives what it says', async () => {
    const script = `
ObjC.import('Foundation');
function run(args) {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  return JSON.stringify([ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, 4)), ...args]);
}`;
    const job = { script, args: ['a "b" $HOME', '2'], input: Buffer.from('the file') };
    const expected = JSON.stringify(['the file', 'a "b" $HOME', '2']);
    expect((await runMacScript(job, never())).trim()).toBe(expected);
    expect(runMacScriptSync(job).trim()).toBe(expected);
  });

  it('takes a file of many megabytes, also when it never reads it', async () => {
    const input = Buffer.alloc(30_000_000, 'x');
    const script = `ObjC.import('Foundation');
function run() { return String($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile.length); }`;
    expect((await runMacScript({ script, args: [], input }, never())).trim()).toBe('30000000');
    expect((await runMacScript({ script: 'function run() { return 1; }', args: [], input }, never())).trim()).toBe('1');
  });

  // It can still find its parent's by asking the kernel: see `command` in src/util/macscript.ts.
  it('is started with an empty environment, and not with quail’s', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'secret');
    const script = `ObjC.import('Foundation');
function run() { return Object.keys(ObjC.deepUnwrap($.NSProcessInfo.processInfo.environment)).join(' '); }`;
    expect(free(script)).toContain('OPENROUTER_API_KEY');
    const job = { script, args: [], input: NOTHING };
    for (const names of [await runMacScript(job, never()), runMacScriptSync(job)])
      expect(names).not.toMatch(/OPENROUTER_API_KEY|HOME|PATH/);
  });

  it('can read no file, not even by the other name of the disk', async () => {
    const path = join(realTempDir('secret'), 'key');
    writeFileSync(path, 'secret');
    expect(free(READ_FILE, [path])).toBe('6');
    for (const name of [path, `/System/Volumes/Data${path}`])
      expect((await sandboxed(READ_FILE, [name])).trim(), name).toBe('nothing');
  });

  it('can write nothing, and not even to /dev/null, which macOS lets any program do', async () => {
    const script = `
ObjC.import('Foundation');
function run([path]) {
  const made = $.NSFileManager.defaultManager.createFileAtPathContentsAttributes(path, $(), $());
  const sink = $.NSFileHandle.fileHandleForWritingAtPath('/dev/null');
  return [made ? 'made' : 'not made', sink.isNil() ? 'not opened' : 'opened'].join(', ');
}`;
    const dir = realTempDir('written');
    expect(free(script, [join(dir, 'free')])).toBe('made, opened');
    // macOS has programs that crash write to /cores, where files outlive the test: there is nothing to compare with.
    const cores = '/cores/quail-test-must-not-write-this';
    try {
      for (const path of [join(dir, 'boxed'), cores])
        expect((await sandboxed(script, [path])).trim()).toBe('not made, not opened');
    } finally {
      rmSync(cores, { force: true });
    }
  });

  it('reaches no server, and not even the log of macOS, which any program may write to', async () => {
    const script = `
ObjC.import('Foundation');
ObjC.bindFunction('socket', ['int', ['int', 'int', 'int']]);
ObjC.bindFunction('connect', ['int', ['int', 'void *', 'int']]);
function run([family, type, address]) {
  const data = $.NSData.alloc.initWithBase64EncodedStringOptions(address, 0);
  const isThere = $.connect($.socket(Number(family), Number(type), 0), data.bytes, data.length) === 0;
  return isThere ? 'reached' : 'refused';
}`;
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    // Each address as connect() takes it: its length, its family, and where it is.
    const local = Buffer.from([16, 2, port >> 8, port & 255, 127, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
    const log = Buffer.concat([Buffer.from([106, 1]), Buffer.from('/private/var/run/syslog'), Buffer.alloc(81)]);
    try {
      for (const args of [
        ['2', '1', local.toString('base64')],
        ['1', '2', log.toString('base64')],
      ]) {
        expect(free(script, args)).toBe('reached');
        expect((await sandboxed(script, args)).trim()).toBe('refused');
      }
    } finally {
      server.close();
    }
  });

  it('finds no other program to ask, and not even the ones that macOS lets any program find', async () => {
    const script = `
ObjC.import('Foundation');
function run(names) {
  return names.map((n) => ($.NSMachBootstrapServer.sharedInstance.portForName(n).isNil() ? 'no' : 'yes')).join(' ');
}`;
    const names = ['com.apple.cfprefsd.agent', 'com.apple.coreservices.launchservicesd'];
    expect(free(script, names)).toBe('yes yes');
    expect((await sandboxed(script, names)).trim()).toBe('no no');
    // The same for the two other kinds of name: a service that comes inside one of macOS's frameworks (12), and one that
    // a program registered for itself (3). sandbox_check takes the name after its fixed arguments, which on Apple
    // silicon means on the stack, past the eight that go in registers.
    const mayAsk = `
ObjC.bindFunction('sandbox_check', [
  'int',
  ['int', 'char *', 'int', 'long', 'long', 'long', 'long', 'long', 'char *'],
]);
ObjC.bindFunction('getpid', ['int', []]);
function run([kind, name]) {
  return $.sandbox_check($.getpid(), 'mach-lookup', Number(kind), 0, 0, 0, 0, 0, name) ? 'denied' : 'allowed';
}`;
    for (const args of [
      ['12', 'com.apple.WebKit.Networking'],
      ['3', 'com.apple.cfprefsd.agent'],
    ]) {
      expect(free(mayAsk, args)).toBe('allowed');
      expect((await sandboxed(mayAsk, args)).trim()).toBe('denied');
    }
  });

  it('starts no program', async () => {
    const script = `
ObjC.bindFunction('system', ['int', ['char *']]);
function run() { return $.system('/usr/bin/true') === 0 ? 'ran' : 'did not run'; }`;
    expect(free(script)).toBe('ran');
    expect((await sandboxed(script)).trim()).toBe('did not run');
  });

  it('has no address opened in a browser', async () => {
    // Nothing handles this address, so macOS says that (-10814) when it is let to look for what does.
    const script = `
ObjC.import('CoreServices');
ObjC.bindFunction('LSOpenCFURLRef', ['int', ['id', 'void *']]);
function run([url]) { return String($.LSOpenCFURLRef($.NSURL.URLWithString(url), null)); }`;
    const url = 'quail-nothing-handles-this://x';
    expect(free(script, [url])).toBe('-10814');
    expect((await sandboxed(script, [url])).trim()).not.toMatch(/^(?:0|-10814)$/);
  });

  it('may do none of the things that would let it act for the user', async () => {
    const operations = [
      ...['lsopen', 'appleevent-send', 'signal', 'user-preference-write', 'process-fork'],
      ...['network-outbound', 'network-bind', 'file-write*', 'mach-lookup'],
    ];
    expect(free(MAY, operations)).not.toContain('denied');
    expect((await sandboxed(MAY, operations)).trim().split('\n')).toEqual(operations.map((o) => `${o} denied`));
  });

  it('is ended when its time is up', async () => {
    const job = { script: 'function run() { while (true) {} }', args: [], input: NOTHING, timeoutMs: 1000 };
    const slow = await runMacScript(job, never()).catch((e) => e);
    expect(slow).toBeInstanceOf(MacScriptError);
    expect(slow.isSlow).toBe(true);
    expect(() => runMacScriptSync(job)).toThrow(MacScriptError);
  });

  it('ends with the turn', async () => {
    const job = { script: 'function run() { while (true) {} }', args: [], input: NOTHING };
    const stop = new AbortController();
    const running = runMacScript(job, stop.signal);
    setTimeout(() => stop.abort(), 200);
    await expect(running).rejects.toThrow(/abort/i);
    await expect(runMacScript(job, stop.signal)).rejects.toThrow(/abort/i);
  });

  it('says that it failed when it does', async () => {
    const job = { script: 'function run() { throw new Error("no"); }', args: [], input: NOTHING };
    await expect(runMacScript(job, never())).rejects.toMatchObject({ isSlow: false });
    expect(() => runMacScriptSync(job)).toThrow(MacScriptError);
  });
});

it('is never run where there is no sandbox', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  const job = { script: '', args: [], input: NOTHING };
  await expect(runMacScript(job, never())).rejects.toThrow(MacScriptError);
  expect(() => runMacScriptSync(job)).toThrow(MacScriptError);
  vi.restoreAllMocks();
});
