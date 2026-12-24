import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import { closeDb, loadSession } from '../src/store/db';
import { FakeOllama } from './fake-ollama';

// The helper is spawned as the built file, over real pipes, exactly as the app will run it.
const repo = resolve(import.meta.dirname, '..');
const bundle = join(repo, 'dist', `desktop-helper-test-${process.pid}.mjs`);
const fake = new FakeOllama();
const TIMEOUT_MS = 15_000;

type RequestFrame = Extract<Frame, { kind: 'request' }>;

/** One spawned helper: its stdout as protocol lines, its stderr, and how it exited. */
class Helper {
  readonly child: ChildProcessWithoutNullStreams;
  /** Every complete stdout line, exactly as written. */
  readonly stdoutLines: string[] = [];
  /** Stdout lines that parsed as JSON, in order. */
  readonly frames: unknown[] = [];
  stderr = '';
  private partial = '';
  private nextId = 0;
  private exitStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(env: Record<string, string>, cwd: string) {
    this.child = spawn(process.execPath, [bundle], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.readStdout(chunk));
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.child.stdin.on('error', () => {});
    this.exited = new Promise((resolveExit) => {
      this.child.once('close', (code, signal) => {
        if (this.partial !== '') this.stdoutLines.push(this.partial);
        this.partial = '';
        this.exitStatus = { code, signal };
        resolveExit(this.exitStatus);
      });
    });
    activeHelpers.push(this);
  }

  get running(): boolean {
    return this.exitStatus === undefined;
  }

  send(frame: unknown): void {
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  /** Sends a request and returns its requestId, for `replyTo`. */
  request(method: RequestFrame['method'], params: unknown): string {
    this.nextId += 1;
    const requestId = `h${this.nextId}`;
    this.send({ kind: 'request', requestId, method, params });
    return requestId;
  }

  /** Waits until a parsed stdout frame matches, or fails after TIMEOUT_MS or when the helper has exited. */
  async until<T = Record<string, unknown>>(match: (frame: T) => boolean, what: string): Promise<T> {
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
      const found = this.frames.find((frame): frame is T => match(frame as T));
      if (found !== undefined) return found;
      if (!this.running) throw new Error(`The helper exited before ${what}. stderr: ${this.stderr}`);
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}. stderr: ${this.stderr}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  replyTo(requestId: string): Promise<Record<string, unknown>> {
    return this.until(
      (f) =>
        (f as { kind?: string; requestId?: string }).kind === 'reply' &&
        (f as { requestId?: string }).requestId === requestId,
      `a reply to ${requestId}`,
    );
  }

  private readStdout(chunk: string): void {
    const parts = (this.partial + chunk).split('\n');
    this.partial = parts.pop() ?? '';
    for (const line of parts) {
      this.stdoutLines.push(line);
      try {
        this.frames.push(JSON.parse(line));
      } catch {
        // Kept in stdoutLines; expectProtocolOnly reports it.
      }
    }
  }
}

const activeHelpers: Helper[] = [];

beforeAll(async () => {
  await build({
    entryPoints: [join(repo, 'src', 'engine', 'main.ts')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    logLevel: 'error',
  });
  await fake.start();
}, 60_000);

afterAll(() => {
  rmSync(bundle, { force: true });
  fake.close();
});

beforeEach(() => {
  fake.reset();
});

afterEach(async () => {
  for (const helper of activeHelpers.splice(0)) {
    if (helper.running) helper.child.kill('SIGKILL');
    await helper.exited;
  }
  closeDb();
  vi.unstubAllEnvs();
});

/** A fresh HOME with quail's config and data directories, and a config that sends every mode to the fake's model. */
function home(): { home: string; env: Record<string, string>; dataDir: string; configDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'quail-helper-home-'));
  const configDir = join(dir, '.config', 'quail');
  const dataDir = join(dir, '.local', 'share', 'quail');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(configDir, 'config.toml'),
    '[models]\nask = "small"\nchat = "small"\ncode = "small"\nheavy = "small"\nfast = "small"\n',
  );
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, '.config'),
    XDG_DATA_HOME: join(dir, '.local', 'share'),
    QUAIL_CONFIG_DIR: configDir,
    QUAIL_DATA_DIR: dataDir,
    OLLAMA_HOST: fake.host,
    QUAIL_OLLAMA_BIN: join(dir, 'no-ollama'),
    NODE_ENV: 'test',
  };
  return { home: dir, env, dataDir, configDir };
}

function projectDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'quail-helper-proj-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const hello = (major = 1) => ({
  kind: 'hello',
  protocol: { major, minor: 0 },
  client: { name: 'test', version: '0' },
  requires: [],
});

/** Spawns a helper in a fresh home and completes the handshake. */
async function started(cwd: string, env: Record<string, string>): Promise<Helper> {
  const helper = new Helper(env, cwd);
  helper.send(hello());
  await helper.until((f) => (f as { kind?: string }).kind === 'ready', 'ready');
  return helper;
}

/** Every stdout line must be one protocol frame: a stray console.log would fail here. */
function expectProtocolOnly(helper: Helper): void {
  expect(helper.stdoutLines.length).toBeGreaterThan(0);
  for (const line of helper.stdoutLines) {
    expect(decodeFrame(line), `stdout line: ${line}`).toMatchObject({ ok: true });
  }
}

const isEvent = (controller: string) => (f: unknown) =>
  (f as { kind?: string }).kind === 'event' &&
  (f as { controller?: { kind?: string } }).controller?.kind === controller;

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

describe('desktop helper handshake', () => {
  it('answers a hello with ready, the protocol version and the frame limit', async () => {
    const { env } = home();
    const helper = await started(projectDir(), env);

    const ready = helper.frames.find((f) => (f as { kind?: string }).kind === 'ready') as Record<string, unknown>;
    expect(ready).toMatchObject({
      kind: 'ready',
      protocol: { major: 1 },
      limits: { maxFrameBytes: 1048576 },
    });
    helper.child.stdin.end();
    await helper.exited;
    expectProtocolOnly(helper);
  }, 60_000);

  it('rejects a hello from another major with incompatible and exits 1', async () => {
    const { env } = home();
    const helper = new Helper(env, projectDir());
    helper.send(hello(2));

    const reject = await helper.until((f) => (f as { kind?: string }).kind === 'reject', 'reject');
    expect(reject).toMatchObject({ kind: 'reject', error: { code: 'incompatible' } });
    expect(await helper.exited).toMatchObject({ code: 1 });
    expectProtocolOnly(helper);
  }, 60_000);

  it('answers a request sent before hello with invalid', async () => {
    const { env } = home();
    const helper = new Helper(env, projectDir());
    const requestId = helper.request('command.list', {});

    const reply = await helper.replyTo(requestId);
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid' } });
    helper.child.stdin.end();
    expect(await helper.exited).toMatchObject({ code: 0 });
    expectProtocolOnly(helper);
  }, 60_000);
});

describe('desktop helper turns', () => {
  it('streams an assistant reply and ends the turn as done', async () => {
    const { env } = home();
    const cwd = projectDir();
    const helper = await started(cwd, env);
    fake.script = [{ content: 'Hello there.' }];

    const opened = await helper.replyTo(helper.request('session.open', { cwd, mode: 'chat' }));
    const sessionId = (opened.result as { sessionId: string }).sessionId;
    const submitted = await helper.replyTo(helper.request('turn.submit', { sessionId, text: 'hi' }));
    expect(submitted).toMatchObject({ ok: true });

    await helper.until(
      (f) =>
        (f as { kind?: string; event?: { type?: string } }).kind === 'event' &&
        (f as { event?: { type?: string } }).event?.type === 'assistant',
      'an assistant event',
    );
    const ended = await helper.until(isEvent('turn.ended'), 'turn.ended');
    expect(ended).toMatchObject({ controller: { outcome: 'done' } });
    helper.child.stdin.end();
    expect(await helper.exited).toMatchObject({ code: 0 });
    expectProtocolOnly(helper);
  }, 60_000);

  it('leaves a file unchanged when the human answers an edit approval no', async () => {
    const { env } = home();
    const cwd = projectDir({ 'a.txt': 'v1\n' });
    const helper = await started(cwd, env);
    fake.script = [
      call('read_file', { path: 'a.txt' }),
      call('edit_file', { path: 'a.txt', old_string: 'v1', new_string: 'v2' }),
      { content: 'done' },
    ];

    const { sessionId } = (await helper.replyTo(helper.request('session.open', { cwd, mode: 'code' }))).result as {
      sessionId: string;
    };
    await helper.replyTo(helper.request('turn.submit', { sessionId, text: 'change it' }));
    const approval = await helper.until<{ controller: { decisionId: string } }>(
      isEvent('approval.requested'),
      'an approval request',
    );
    const { decisionId } = approval.controller;

    const answered = await helper.replyTo(helper.request('decision.answer', { sessionId, decisionId, answer: 'no' }));
    expect(answered).toMatchObject({ ok: true });
    await helper.until(isEvent('turn.ended'), 'turn.ended');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v1\n');
    helper.child.stdin.end();
    await helper.exited;
    expectProtocolOnly(helper);
  }, 60_000);

  it('keeps stdout to protocol frames when the engine writes to the console', async () => {
    // The helper's stderr is free-form. Whatever it prints there, stdout stays protocol only.
    const { env } = home();
    const cwd = projectDir();
    const helper = await started(cwd, env);
    fake.script = [{ content: 'quiet' }];

    const { sessionId } = (await helper.replyTo(helper.request('session.open', { cwd, mode: 'chat' }))).result as {
      sessionId: string;
    };
    await helper.replyTo(helper.request('turn.submit', { sessionId, text: 'hi' }));
    await helper.until(isEvent('turn.ended'), 'turn.ended');
    helper.child.stdin.end();
    await helper.exited;

    expectProtocolOnly(helper);
    expect(typeof helper.stderr).toBe('string');
  }, 60_000);
});

describe('desktop helper exit', () => {
  it('exits 0 within 5 seconds when the app closes stdin', async () => {
    const { env } = home();
    const helper = await started(projectDir(), env);

    const started_at = Date.now();
    helper.child.stdin.end();
    const status = await Promise.race([
      helper.exited,
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 5000)),
    ]);

    expect(status).not.toBe('timeout');
    expect(status).toMatchObject({ code: 0 });
    expect(Date.now() - started_at).toBeLessThan(5000);
    expectProtocolOnly(helper);
  }, 60_000);

  it('leaves the saved database readable after SIGKILL mid-turn, and a new helper opens the same data', async () => {
    const { env, home: homeDir, dataDir } = home();
    const cwd = projectDir();
    const first = await started(cwd, env);
    // A reply that is still coming when the app is killed.
    fake.script = [{ content: 'never finished', delayMs: 60_000 }];
    const { sessionId } = (await first.replyTo(first.request('session.open', { cwd, mode: 'chat' }))).result as {
      sessionId: string;
    };
    await first.replyTo(first.request('turn.submit', { sessionId, text: 'hi' }));
    await first.until(isEvent('turn.started'), 'turn.started');

    first.child.kill('SIGKILL');
    await first.exited;

    // The app reads the same database as the helper did: it must still open without corruption.
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('QUAIL_DATA_DIR', dataDir);
    vi.stubEnv('QUAIL_CONFIG_DIR', env.QUAIL_CONFIG_DIR);
    closeDb();
    expect(() => loadSession(sessionId)).not.toThrow();
    closeDb();

    const second = await started(cwd, env);
    const reopened = await second.replyTo(second.request('session.open', { cwd, mode: 'chat' }));
    expect(reopened).toMatchObject({ ok: true });
    second.child.stdin.end();
    expect(await second.exited).toMatchObject({ code: 0 });
  }, 60_000);
});
