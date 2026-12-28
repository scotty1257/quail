import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
// @ts-expect-error: a plain .mjs script with no type declarations.
import { firstBootConfig, writeFirstBootConfig } from '../scripts/cloud-entry.mjs';
import { DEFAULTS, loadConfig } from '../src/config';
import { cloudChecks } from '../src/doctor/system';
import { autoModeWarning } from '../src/startup';
import * as store from '../src/store/db';
import { savePasskey, startSession } from '../src/web/passkeys';
import { FakeOllama } from './fake-ollama';

const temp = (name: string) => mkdtempSync(join(tmpdir(), `quail-cloud-${name}-`));

beforeEach(() => {
  const data = temp('data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
});

describe('the first-boot config', () => {
  it('the first-boot config routes every mode to the cloud model and starts no local server', () => {
    const dir = temp('config');
    vi.stubEnv('QUAIL_CONFIG_DIR', dir);
    writeFileSync(
      join(dir, 'config.toml'),
      firstBootConfig({ model: 'anthropic/claude-sonnet-5.5', origin: 'https://quail.example' }),
    );
    const config = loadConfig();
    const { embed, assistant, ...chatModels } = config.models;
    for (const [mode, model] of Object.entries(chatModels))
      expect(model, mode).toBe('openrouter/anthropic/claude-sonnet-5.5');
    // Without a model of its own the assistant runs on the chat model, which is the cloud's.
    expect(assistant).toBe('');
    // No embedding model: semantic recall stays off and keyword recall works, as on a fresh Mac.
    expect(embed).toBe('');
    expect(config.local.start).toBe(false);
    expect(config.startOllama).toBe(false);
    expect(config.sandbox).toBe(false);
    expect(config.warmup).toBe(false);
    expect(config.memory.capture).toBe('auto');
    expect(config.web.origin).toBe('https://quail.example');
  });

  it('is written only on the first boot, so later edits on the volume survive a deploy', () => {
    const dir = temp('config');
    expect(writeFirstBootConfig(dir, { model: 'a/b', origin: 'https://q.example' })).toBe(true);
    writeFileSync(join(dir, 'config.toml'), '# edited\n');
    expect(writeFirstBootConfig(dir, { model: 'c/d', origin: 'https://q.example' })).toBe(false);
    expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toBe('# edited\n');
  });
});

describe('the image', () => {
  it('names the cloud as one device, so undo reaches its changes from before a deploy', () => {
    const dockerfile = readFileSync(join(__dirname, '..', 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/QUAIL_DEVICE=cloud\b/);
    expect(dockerfile).toMatch(/QUAIL_CLOUD=1\b/);
  });

  it('gives git the GitHub token for github.com only, never for another host a clone names', () => {
    const dockerfile = readFileSync(join(__dirname, '..', 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/credential\.https:\/\/github\.com\.helper/);
    expect(dockerfile).not.toMatch(/credential\.helper/);
    expect(dockerfile).toContain('GITHUB_TOKEN');
  });
});

describe('quail doctor in the cloud', () => {
  it('doctor reports a missing passkey and a missing origin', () => {
    const bare = cloudChecks({ ...structuredClone(DEFAULTS), web: { ...DEFAULTS.web, origin: '' } });
    expect(bare.find((c) => c.name === 'Origin')).toMatchObject({
      status: 'fail',
      fix: expect.stringMatching(/QUAIL_WEB_ORIGIN/),
    });
    expect(bare.find((c) => c.name === 'Passkeys')).toMatchObject({
      status: 'fail',
      fix: expect.stringMatching(/quail web enroll/),
    });
    expect(bare.find((c) => c.name === 'Volume')).toMatchObject({ status: 'ok' });

    savePasskey({ id: 'k1', publicKey: new Uint8Array([1]), counter: 0, transports: [], device: 'phone' } as never, 1);
    const ready = cloudChecks({
      ...structuredClone(DEFAULTS),
      web: { ...DEFAULTS.web, origin: 'https://quail.example' },
    });
    expect(ready.find((c) => c.name === 'Origin')).toMatchObject({ status: 'ok' });
    expect(ready.find((c) => c.name === 'Passkeys')).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('1'),
    });
  });
});

describe('auto mode in the cloud', () => {
  it('autoModeWarning names the container on linux', () => {
    const s = { auto: true, cwd: '/data/projects/site', config: { sandbox: false } };
    expect(autoModeWarning(s, false, 'linux')).toBe(
      'Auto mode runs commands without the macOS sandbox here: the container limits them to /data.',
    );
    expect(autoModeWarning({ ...s, auto: false }, false, 'linux')).toBeUndefined();
    expect(autoModeWarning(s, false, 'darwin')).toBeUndefined();
  });
});

describe('quail web as its own process', () => {
  const repo = join(__dirname, '..');
  const bundle = join(repo, 'dist', `web-sigterm-test-${process.pid}.mjs`);
  const webDir = join(repo, 'dist', 'web');
  const madeWebDir = !existsSync(join(webDir, 'index.html'));
  const fake = new FakeOllama();
  const servers: ChildProcess[] = [];

  beforeAll(async () => {
    await build({
      entryPoints: [join(repo, 'src', 'cli.tsx')],
      outfile: bundle,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      packages: 'external',
      jsx: 'automatic',
      logLevel: 'error',
    });
    // The server refuses to start without the browser bundle beside it; a test build has none unless npm run build ran.
    if (madeWebDir) {
      mkdirSync(webDir, { recursive: true });
      writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>quail</title>');
    }
    await fake.start();
  }, 60_000);

  afterAll(() => {
    for (const server of servers) server.kill('SIGKILL');
    rmSync(bundle, { force: true });
    if (madeWebDir) rmSync(webDir, { recursive: true, force: true });
    fake.close();
  });

  /** Starts `quail web` on a free port and waits until it says which. */
  async function serve() {
    const config = temp('config');
    const projects = temp('projects');
    writeFileSync(
      join(config, 'config.toml'),
      [
        `host = "${fake.host}"`,
        'grounding = "off"',
        'checkpoints = false',
        '[models]',
        ...Object.keys(DEFAULTS.models).map((m) => `${m} = "small"`),
        '[local]',
        'start = false',
        '[memory]',
        'capture = "off"',
      ].join('\n'),
    );
    const server = spawn(process.execPath, [bundle, 'web', '--port', '0', '--origin', 'https://quail.example'], {
      env: {
        PATH: process.env.PATH,
        HOME: temp('home'),
        QUAIL_CONFIG_DIR: config,
        QUAIL_DATA_DIR: process.env.QUAIL_DATA_DIR,
        QUAIL_DB: process.env.QUAIL_DB,
        QUAIL_PROJECTS_DIR: projects,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    servers.push(server);
    let output = '';
    server.stdout.on('data', (c) => (output += c));
    server.stderr.on('data', (c) => (output += c));
    const exited = new Promise<number | null>((resolve) => server.once('exit', (code) => resolve(code)));
    await until(
      () => output.includes('answering at'),
      () => `the server to start; it said: ${output}`,
    );
    return { server, projects, exited, port: Number(/quail web on 127\.0\.0\.1:(\d+),/.exec(output)?.[1]) };
  }

  it('prints the port the system picked for --port 0', async () => {
    const { server, exited, port } = await serve();
    expect(port).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.headers.has('content-security-policy')).toBe(true);
    server.kill('SIGTERM');
    expect(await exited).toBe(0);
  }, 30_000);

  it('SIGTERM saves a running conversation before exit', async () => {
    const session = startSession('test', Date.now());
    store.closeDb();
    fake.script = [{ content: 'never finishes', hang: true }];
    const { server, projects, exited, port } = await serve();

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { cookie: `__Host-quail=${session}`, origin: 'https://quail.example', host: 'quail.example' },
    });
    const frames: Record<string, unknown>[] = [];
    ws.on('message', (m) => frames.push(JSON.parse(String(m))));
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const send = (f: object) => ws.send(JSON.stringify(f));
    send({
      kind: 'hello',
      protocol: { major: 1, minor: 1 },
      client: { name: 'test', version: '1' },
      requires: ['hub'],
    });
    await until(
      () => frames.some((f) => f.kind === 'ready'),
      () => 'ready',
    );
    const realProjects = (await import('node:fs')).realpathSync(projects);
    send({ kind: 'request', requestId: 'o', method: 'session.open', params: { cwd: realProjects, mode: 'chat' } });
    await until(
      () => frames.some((f) => f.requestId === 'o'),
      () => `the open reply: ${JSON.stringify(frames)}`,
    );
    const sessionId = String(
      (frames.find((f) => f.requestId === 'o') as { result: { sessionId: string } }).result.sessionId,
    );
    send({
      kind: 'request',
      requestId: 't',
      method: 'turn.submit',
      params: { sessionId, text: 'remember this message' },
    });
    await until(
      () => fake.requests.length > 0,
      () => 'the model request',
    );

    server.kill('SIGTERM');
    expect(await exited).toBe(0);
    ws.terminate();
    store.closeDb();
    const saved = store.loadSession(sessionId);
    expect(saved?.messages.some((m) => m.role === 'user' && String(m.content).includes('remember this message'))).toBe(
      true,
    );
    // The turn was stopped and saved as interrupted, so the model knows it was cut off when the conversation resumes.
    // Without hub.closeAll() on SIGTERM the process exits mid-turn and this reply is never written.
    expect(saved?.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: expect.stringContaining('[Interrupted'),
    });
  }, 30_000);
});

async function until(ok: () => boolean, what: () => string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what()}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
