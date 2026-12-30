import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Engine, type MainPortLike, type ParentChannel, startEngine } from '../electron/engine-core';
import type { MainToEngine } from '../electron/messages';
import { SMOKE_PROMPT, type SmokePort, smokeLine, smokePortFrom, smokeTurn } from '../electron/smoke';
// @ts-expect-error: a plain .mjs build script with no type declarations.
import { defaultAppProgram, registeredApps } from '../scripts/desktop-default-markdown.mjs';
// @ts-expect-error: a plain .mjs build script with no type declarations.
import { appPackageJson, LOCAL_IDENTITY, packagerOptions, signingIdentity } from '../scripts/desktop-package.mjs';
// @ts-expect-error: a plain .mjs build script with no type declarations.
import { runApp, smokeConfig, smokeEnv } from '../scripts/desktop-smoke.mjs';
import { loadConfig } from '../src/config';
import type { FramePort } from '../src/engine/channel';
import { FakeOpenAI } from './fake-openai';

const ROOT = join(__dirname, '..');

type Options = {
  name: string;
  appBundleId: string;
  platform: string;
  arch: string;
  icon: string;
  asar: boolean;
  prune: boolean;
  dir: string;
  out: string;
  extendInfo: Record<string, unknown>;
  osxSign: {
    identity: string;
    identityValidation: boolean;
    continueOnError: boolean;
    optionsForFile: (file: string) => Record<string, unknown>;
  };
  ignore: (path: string) => boolean;
  afterCopy: ((o: { buildPath: string }) => Promise<void> | void)[];
  sanitizePackageJson: ((pkg: Record<string, unknown>) => Record<string, unknown>)[];
};

const options = (identity?: string): Options => packagerOptions({ repo: ROOT, out: '/tmp/quail-out', identity });

describe('packagerOptions', () => {
  it('names the app Quail with its own bundle id, for this Mac, with its files on disk rather than in an asar', () => {
    const o = options(LOCAL_IDENTITY);
    expect(o).toMatchObject({
      name: 'Quail',
      appBundleId: 'dev.quail.desktop',
      platform: 'darwin',
      arch: 'arm64',
      asar: false,
      dir: ROOT,
      out: '/tmp/quail-out',
    });
  });

  it("takes quail's logo for its icon, drawn into dist/ before packaging, so the Dock does not show Electron's", () => {
    expect(options(LOCAL_IDENTITY).icon).toBe(join(ROOT, 'dist', 'Quail.icns'));
  });

  it('carries the Reminders, Calendar and microphone usage strings, and no camera or speech-recognition string', () => {
    const info = options(LOCAL_IDENTITY).extendInfo;
    expect(info.NSAppleEventsUsageDescription).toBe(
      'Quail uses Reminders, Calendar and Notes when you ask it to add a reminder, event or note, or read your reminders and events.',
    );
    // The Calendar app checks this permission too before it answers, and macOS doesn't ask without a reason to show.
    expect(info.NSCalendarsFullAccessUsageDescription).toBe(
      'Quail reads your calendars when you ask what is on, and adds the events you ask for.',
    );
    expect(info.NSCalendarsUsageDescription).toBe(info.NSCalendarsFullAccessUsageDescription);
    expect(info.NSMicrophoneUsageDescription).toBe(
      'Quail listens when you press the mic button or turn on Talk, and turns your speech into text on your Mac.',
    );
    expect(Object.keys(info)).not.toContain('NSCameraUsageDescription');
    expect(Object.keys(info)).not.toContain('NSSpeechRecognitionUsageDescription');
  });

  it("shows the assistant's notifications as alerts, so macOS gives them their Stop and Open buttons", () => {
    expect(options(LOCAL_IDENTITY).extendInfo.NSUserNotificationAlertStyle).toBe('alert');
  });

  it('gives the app and its plain helpers JIT and the microphone, and no camera, Bluetooth or location', () => {
    const { optionsForFile } = options(LOCAL_IDENTITY).osxSign;
    for (const file of [
      '/x/Quail.app',
      '/x/Quail.app/Contents/Frameworks/Quail Helper.app',
      '/x/Quail.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib',
    ])
      expect(optionsForFile(file).entitlements, file).toEqual([
        'com.apple.security.cs.allow-jit',
        'com.apple.security.device.audio-input',
      ]);
  });

  it("leaves the GPU, renderer and plugin helpers on osx-sign's own entitlements for them", () => {
    const { optionsForFile } = options(LOCAL_IDENTITY).osxSign;
    for (const kind of ['GPU', 'Renderer', 'Plugin'])
      expect(optionsForFile(`/x/Quail.app/Contents/Frameworks/Quail Helper (${kind}).app`), kind).not.toHaveProperty(
        'entitlements',
      );
  });

  // plutil ships with macOS, where the app is packaged; the Linux CI runner has none.
  it.runIf(process.platform === 'darwin')(
    "drops the camera, microphone and Bluetooth strings Electron's own Info.plist carries",
    async () => {
      // The packager's afterCopy hooks get the app folder inside the unzipped Electron.app, before it merges extendInfo.
      const contents = join(mkdtempSync(join(tmpdir(), 'quail-plist-')), 'Electron.app', 'Contents');
      const buildPath = join(contents, 'Resources', 'app');
      mkdirSync(buildPath, { recursive: true });
      const plist = join(contents, 'Info.plist');
      writeFileSync(
        plist,
        JSON.stringify({
          CFBundleName: 'Electron',
          NSHighResolutionCapable: true,
          NSMicrophoneUsageDescription: 'This app needs access to the microphone',
          NSCameraUsageDescription: 'This app needs access to the camera',
          NSAudioCaptureUsageDescription: 'This app needs access to audio capture',
          NSBluetoothAlwaysUsageDescription: 'This app needs access to Bluetooth',
        }),
      );
      execFileSync('plutil', ['-convert', 'xml1', plist]);

      for (const hook of options(LOCAL_IDENTITY).afterCopy) await hook({ buildPath });

      const kept = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' }));
      expect(kept).toEqual({ CFBundleName: 'Electron', NSHighResolutionCapable: true });
    },
  );

  it('declares folders and Markdown as document types, so both reach the app from Finder', () => {
    expect(options(LOCAL_IDENTITY).extendInfo.CFBundleDocumentTypes).toEqual([
      {
        CFBundleTypeName: 'Folder',
        CFBundleTypeRole: 'Viewer',
        LSHandlerRank: 'Alternate',
        LSItemContentTypes: ['public.folder'],
      },
      {
        CFBundleTypeName: 'Markdown document',
        CFBundleTypeRole: 'Editor',
        LSHandlerRank: 'Default',
        LSItemContentTypes: ['net.daringfireball.markdown'],
      },
    ]);
  });

  it('imports the Markdown type with its extensions, so every .md file is one Quail can open', () => {
    const [type] = options(LOCAL_IDENTITY).extendInfo.UTImportedTypeDeclarations as {
      UTTypeIdentifier: string;
      UTTypeTagSpecification: Record<string, string[]>;
    }[];
    expect(type.UTTypeIdentifier).toBe('net.daringfireball.markdown');
    expect(type.UTTypeTagSpecification['public.filename-extension']).toEqual(['md', 'markdown', 'mdown', 'mkd']);
  });

  it('signs with the given identity, even one macOS does not trust, and stops the build when signing fails', () => {
    const sign = options('Quail Local Signing').osxSign;
    expect(LOCAL_IDENTITY).toBe('Quail Local Signing');
    expect(sign.identity).toBe('Quail Local Signing');
    // A self-signed certificate is "not trusted", and osx-sign's validation would skip it.
    expect(sign.identityValidation).toBe(false);
    expect(sign.continueOnError).toBe(false);
    // No hardened runtime (it would need entitlements for Apple Events) and no network timestamp.
    expect(sign.optionsForFile('/x/Quail.app')).toMatchObject({ hardenedRuntime: false, timestamp: 'none' });
  });

  it('signs ad hoc when no identity is given', () => {
    expect(options().osxSign.identity).toBe('-');
  });

  it('packs the bundles, the web client and production dependencies, never macos/, test/ or dev dependencies', () => {
    const { ignore } = options(LOCAL_IDENTITY);
    for (const kept of [
      '',
      '/package.json',
      '/dist',
      '/dist/desktop-main.mjs',
      '/dist/desktop-preload.cjs',
      '/dist/desktop-engine.mjs',
      '/dist/desktop-glass.node',
      '/dist/cad-worker.js',
      '/dist/office-worker.js',
      '/dist/screen-helper.swift',
      '/dist/quail_tts.py',
      '/dist/voice/refined.wav',
      '/dist/voice/refined.txt',
      '/dist/quail-disclaim',
      '/dist/web',
      '/dist/web/index.html',
      '/dist/web/app.js',
      '/node_modules',
      '/node_modules/zod',
      '/node_modules/zod/package.json',
      '/node_modules/@vscode',
      '/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm',
      '/node_modules/occt-import-js/dist/occt-import-js.wasm',
    ])
      expect(ignore(kept), kept).toBe(false);
    for (const dropped of [
      '/macos',
      '/macos/QuailApp/Package.swift',
      '/test',
      '/test/desktop-package.test.ts',
      '/src',
      '/electron',
      '/native',
      '/scripts',
      '/docs',
      '/package-lock.json',
      '/node_modules/vitest',
      '/node_modules/electron',
      '/node_modules/@electron',
      '/node_modules/@electron/packager',
      '/node_modules/@biomejs',
      '/node_modules/.bin',
      '/dist/app.js',
      '/dist/desktop-helper.js',
      '/dist/desktop-main.mjs.map',
      // The web client's source map carries quail's sources, which the app never ships.
      '/dist/web/app.js.map',
      '/dist/web/assets/app.css.map',
      '/dist/Quail.app',
      '/dist/Quail-darwin-arm64',
      '/dist/helper',
      '/dist/quail-disclaim.4711',
    ])
      expect(ignore(dropped), dropped).toBe(true);
  });

  it("ships node-pty's macOS arm64 prebuild and code, and none of its Windows binaries or C++ sources", () => {
    const { ignore } = options(LOCAL_IDENTITY);
    for (const kept of [
      '/node_modules/node-pty',
      '/node_modules/node-pty/package.json',
      '/node_modules/node-pty/lib/index.js',
      '/node_modules/node-pty/prebuilds',
      '/node_modules/node-pty/prebuilds/darwin-arm64',
      '/node_modules/node-pty/prebuilds/darwin-arm64/pty.node',
      '/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper',
      '/node_modules/node-addon-api',
    ])
      expect(ignore(kept), kept).toBe(false);
    for (const dropped of [
      '/node_modules/node-pty/prebuilds/win32-x64',
      '/node_modules/node-pty/prebuilds/win32-arm64/winpty.dll',
      '/node_modules/node-pty/prebuilds/darwin-x64/spawn-helper',
      '/node_modules/node-pty/deps',
      '/node_modules/node-pty/third_party/conpty/x.dll',
      '/node_modules/node-pty/src/unix/pty.cc',
    ])
      expect(ignore(dropped), dropped).toBe(true);
  });

  it("makes node-pty's spawn-helper executable in the copied app, which npm installs without the bit", async () => {
    const buildPath = mkdtempSync(join(tmpdir(), 'quail-pty-'));
    const helper = join(buildPath, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper');
    mkdirSync(join(helper, '..'), { recursive: true });
    writeFileSync(helper, '');
    chmodSync(helper, 0o644);
    const hooks = options(LOCAL_IDENTITY).afterCopy;
    // The plist hook needs Electron's Info.plist; only the spawn-helper hook is run here.
    await hooks[hooks.length - 1]({ buildPath });
    expect(statSync(helper).mode & 0o777).toBe(0o755);
  });

  it('gives the app a package.json that starts the main process and lists no dev dependencies or scripts', () => {
    const repoPackage = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const sanitize = options(LOCAL_IDENTITY).sanitizePackageJson;
    const pkg = sanitize.reduce((p, fn) => fn(p), structuredClone(repoPackage));
    expect(pkg).toEqual(appPackageJson(repoPackage));
    expect(pkg).toMatchObject({ main: 'dist/desktop-main.mjs', type: 'module', version: repoPackage.version });
    expect(pkg.dependencies).toEqual(repoPackage.dependencies);
    expect(pkg).not.toHaveProperty('devDependencies');
    expect(pkg).not.toHaveProperty('scripts');
  });
});

describe('defaultAppProgram', () => {
  it('makes the app the default for the Markdown type the app declares, with the path quoted for Swift', () => {
    const program = defaultAppProgram('/Users/me/a "b"/Quail.app');
    expect(program).toContain('URL(fileURLWithPath: "/Users/me/a \\"b\\"/Quail.app")');
    expect(program).toContain('UTType("net.daringfireball.markdown")');
    expect(program).toContain('setDefaultApplication(at: app, toOpen: type)');
  });
});

describe('registeredApps', () => {
  it('lists each app path in lsregister -dump once, with spaces kept', () => {
    const dump = [
      'path:                       /Users/me/a/Quail.app (0x1a2b)',
      'path:                       /Users/me/My Apps/Quail.app',
      'path:                       /Users/me/a/Quail.app (0x9)',
      'path:                       /Users/me/a/Quail.app/Contents/Frameworks/Helper.framework (0x3)',
      'name:                       Quail',
    ].join('\n');
    expect(registeredApps(dump)).toEqual(['/Users/me/a/Quail.app', '/Users/me/My Apps/Quail.app']);
  });
});

describe('signingIdentity', () => {
  it('uses Quail Local Signing when the keychain lists it, trusted or not', () => {
    const listed = [
      '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Quail Local Signing" (CSSMERR_TP_NOT_TRUSTED)',
      '     1 identities found',
    ].join('\n');
    expect(signingIdentity(listed)).toBe('Quail Local Signing');
  });

  it('is undefined when the keychain has no such identity', () => {
    expect(signingIdentity('     0 identities found\n')).toBeUndefined();
    expect(signingIdentity('  1) ABC "Quail Local Signing Old" \n')).toBeUndefined();
  });
});

/** Two FramePorts joined in memory, delivering each message on a later tick as a MessagePort does. */
function portPair(): [FramePort, FramePort] {
  type End = { listener?: (text: string) => void; closers: (() => void)[] };
  const a: End = { closers: [] };
  const b: End = { closers: [] };
  let closed = false;
  const hangUp = () => {
    if (closed) return;
    closed = true;
    for (const fn of [...a.closers, ...b.closers]) fn();
  };
  const end = (me: End, other: End): FramePort => ({
    post: (text) => {
      if (!closed) setImmediate(() => other.listener?.(text));
    },
    onMessage: (fn) => {
      me.listener = fn;
    },
    onClose: (fn) => {
      me.closers.push(fn);
    },
    close: hangUp,
  });
  return [end(a, b), end(b, a)];
}

/** An engine's side the test scripts: every frame the smoke run sends, and a way to answer. */
function scriptedEngine(answer: (frame: Record<string, unknown>, reply: (f: unknown) => void) => void) {
  const sent: Record<string, unknown>[] = [];
  let listener: (text: string) => void = () => {};
  let closers: (() => void)[] = [];
  const port: SmokePort = {
    post: (text) => {
      const frame = JSON.parse(text) as Record<string, unknown>;
      sent.push(frame);
      setImmediate(() => answer(frame, (f) => listener(JSON.stringify(f))));
    },
    onMessage: (fn) => {
      listener = fn;
    },
    onClose: (fn) => {
      closers.push(fn);
    },
  };
  const hangUp = () => {
    for (const fn of closers) fn();
    closers = [];
  };
  return { port, sent, hangUp };
}

const READY = {
  kind: 'ready',
  protocol: { major: 1, minor: 1 },
  engine: { version: '0' },
  capabilities: [],
  limits: { maxFrameBytes: 1 },
};

/** An engine that answers hello, opens session s1 and runs the turn, ending it with `outcome` after `events`. */
function engineEnding(outcome: string, events: unknown[] = [assistant('OK.')]) {
  return scriptedEngine((frame, reply) => {
    if (frame.kind === 'hello') return reply(READY);
    if (frame.method === 'session.open')
      return reply({ kind: 'reply', requestId: frame.requestId, ok: true, result: { sessionId: 's1' } });
    if (frame.method !== 'turn.submit') return;
    reply({ kind: 'reply', requestId: frame.requestId, ok: true, result: { turnId: 't1' } });
    let seq = 0;
    for (const event of events) reply({ kind: 'event', sessionId: 's1', seq: ++seq, turnId: 't1', event });
    reply({ kind: 'event', sessionId: 's1', seq: ++seq, controller: { kind: 'turn.ended', turnId: 't1', outcome } });
  });
}

function assistant(content: string) {
  return { type: 'assistant', message: { role: 'assistant', content }, stats: {} };
}

describe('smokeTurn', () => {
  const CWD = '/Users/someone';

  it('says hello, opens a chat in the folder, sends the prompt and is ok when the turn ends done with a reply', async () => {
    const engine = engineEnding('done');
    expect(await smokeTurn(engine.port, { cwd: CWD, version: '1' })).toEqual({ ok: true });
    expect(engine.sent.map((f) => f.method ?? f.kind)).toEqual(['hello', 'session.open', 'turn.submit']);
    expect(engine.sent[1].params).toEqual({ cwd: CWD, mode: 'chat' });
    expect(engine.sent[2].params).toEqual({ sessionId: 's1', text: 'Say OK.' });
    expect(SMOKE_PROMPT).toBe('Say OK.');
  });

  it('names the outcome and the notice that came with it when the turn does not end done', async () => {
    const notice = { type: 'notice', text: 'smoke 500: the model is down' };
    const result = await smokeTurn(engineEnding('error', [notice]).port, { cwd: CWD, version: '1' });
    expect(result).toEqual({ ok: false, reason: 'the turn ended with error: smoke 500: the model is down' });
  });

  it('fails a turn that ends done without a reply from the model', async () => {
    const result = await smokeTurn(engineEnding('done', []).port, { cwd: CWD, version: '1' });
    expect(result).toEqual({ ok: false, reason: 'the turn ended without a reply from the model' });
  });

  it("passes on the engine's words when it refuses the hello or the folder", async () => {
    const rejecting = scriptedEngine((_frame, reply) =>
      reply({ kind: 'reject', error: { code: 'incompatible', message: 'Reinstall Quail.app.' } }),
    );
    expect(await smokeTurn(rejecting.port, { cwd: CWD, version: '1' })).toEqual({
      ok: false,
      reason: 'the engine refused the hello: Reinstall Quail.app.',
    });

    const refusing = scriptedEngine((frame, reply) => {
      if (frame.kind === 'hello') return reply(READY);
      reply({
        kind: 'reply',
        requestId: frame.requestId,
        ok: false,
        error: { code: 'untrusted', message: 'Quail runs conversations only inside your home folder.' },
      });
    });
    expect(await smokeTurn(refusing.port, { cwd: CWD, version: '1' })).toEqual({
      ok: false,
      reason: 'the engine could not open a conversation: Quail runs conversations only inside your home folder.',
    });
  });

  it('says what it was waiting for when the channel closes or nothing comes', async () => {
    const closing = scriptedEngine(() => {});
    const closed = smokeTurn(closing.port, { cwd: CWD, version: '1' });
    closing.hangUp();
    expect(await closed).toEqual({
      ok: false,
      reason: 'the engine closed the channel while Quail waited for the answer to hello',
    });

    const silent = scriptedEngine((frame, reply) => {
      if (frame.kind === 'hello') reply(READY);
    });
    expect(await smokeTurn(silent.port, { cwd: CWD, version: '1', timeoutMs: 50 })).toEqual({
      ok: false,
      reason: 'nothing came for 0.05 seconds while Quail waited for a conversation to open',
    });
  });

  it('prints one line the smoke script looks for', () => {
    expect(smokeLine({ ok: true })).toBe('smoke: ok');
    expect(smokeLine({ ok: false, reason: 'the turn ended with error' })).toBe('smoke: the turn ended with error');
  });
});

describe('smokePortFrom', () => {
  it("adapts the main process's MessagePort: text out, text in once started, and its close", () => {
    const listeners: Record<string, ((e: { data: unknown }) => void)[]> = { message: [], close: [] };
    const posted: string[] = [];
    let started = false;
    const port = smokePortFrom({
      on: ((event: string, fn: (e: { data: unknown }) => void) => listeners[event].push(fn)) as MainPortLike['on'],
      postMessage: (text: string) => posted.push(text),
      start: () => {
        started = true;
      },
      close: () => {},
    });
    const received: string[] = [];
    let closed = 0;
    port.onMessage((text) => received.push(text));
    port.onClose(() => closed++);
    port.post('{"kind":"hello"}');
    for (const fn of listeners.message) fn({ data: '{"kind":"ready"}' });
    for (const fn of listeners.message) fn({ data: 42 });
    for (const fn of listeners.close) fn({ data: undefined });

    expect(started).toBe(true);
    expect(posted).toEqual(['{"kind":"hello"}']);
    expect(received).toEqual(['{"kind":"ready"}', '']);
    expect(closed).toBe(1);
  });
});

describe('the smoke run against a real engine', () => {
  let fake: FakeOpenAI | undefined;
  let engine: Engine | undefined;
  afterEach(async () => {
    await engine?.shutdown();
    engine = undefined;
    fake?.close();
    fake = undefined;
    vi.unstubAllEnvs();
  });

  it("the smoke script's config sends every model to the fake server, and the turn comes back ok", async () => {
    fake = await new FakeOpenAI('openai').start();
    fake.script = [{ content: 'OK.' }];
    const configDir = mkdtempSync(join(tmpdir(), 'quail-smoke-config-'));
    writeFileSync(join(configDir, 'config.toml'), smokeConfig(fake.base));
    vi.stubEnv('QUAIL_CONFIG_DIR', configDir);
    const config = loadConfig();
    expect(config.configIssues ?? []).toEqual([]);
    expect(Object.values(config.models).filter(Boolean)).toEqual(Array(6).fill('smoke/fake'));
    expect(config.local.start).toBe(false);

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-smoke-home-')));
    let onMessage: (msg: MainToEngine, port?: FramePort) => void = () => {};
    const parent: ParentChannel = {
      post: () => {},
      onMessage: (fn) => {
        onMessage = fn;
      },
    };
    engine = startEngine({ config, parent, roots: [root], closeDb: () => {} });
    const [window, served] = portPair();
    onMessage({ type: 'connect' }, served);

    expect(await smokeTurn(window, { cwd: root, version: '1' })).toEqual({ ok: true });
    const asked = JSON.stringify(fake.requests.at(-1)?.messages);
    expect(asked).toContain(SMOKE_PROMPT);
  });

  it("reads the app's last line even when its output arrives after it exits", async () => {
    // A child process's 'exit' can come before the last of its stdout is read; 'close' comes after.
    const child = Object.assign(new EventEmitter(), {
      stdout: Object.assign(new EventEmitter(), { setEncoding() {} }),
    });
    const echoed: string[] = [];
    const run = runApp('/nowhere/Quail', {}, { spawn: () => child, echo: (text: string) => echoed.push(text) });
    child.emit('exit', 0);
    child.stdout.emit('data', 'smoke: ok\n');
    child.emit('close', 0);
    expect(await run).toEqual({ code: 0, ok: true });
    expect(echoed).toEqual(['smoke: ok\n']);
  });

  it("the smoke script runs the app with a temp HOME and nothing from the developer's shell", () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-secret');
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
    const home = '/tmp/quail-desktop-smoke-test';
    const env = smokeEnv(home);
    expect(env).toMatchObject({
      HOME: home,
      QUAIL_DESKTOP_SMOKE: '1',
      QUAIL_CONFIG_DIR: join(home, '.config', 'quail'),
      QUAIL_DATA_DIR: join(home, '.local', 'share', 'quail'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      SHELL: '/bin/zsh',
    });
    expect(env).not.toHaveProperty('OPENROUTER_API_KEY');
    expect(env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
  });
});
