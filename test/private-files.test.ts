import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Every path below is read either at import (config.ts, history.ts) or on first use (the database), so the
// environment is stubbed before anything from src is imported.
const base = mkdtempSync(join(tmpdir(), 'quail-private-'));
const data = join(base, 'share', 'quail');
const config = join(base, 'config', 'quail');
vi.stubEnv('QUAIL_DATA_DIR', data);
vi.stubEnv('QUAIL_CONFIG_DIR', config);
vi.stubEnv('XDG_CONFIG_HOME', join(base, 'config'));
vi.stubEnv('QUAIL_DB', join(data, 'quail.db'));
vi.stubEnv('QUAIL_TELEMETRY', '1');

const fs = await import('../src/privatefs');
const store = await import('../src/store/db');
const { appendHistory } = await import('../src/ui/history');
const { record } = await import('../src/telemetry');
const { saveKey, credentialsPath } = await import('../src/config/credentials');
const { openRouterModels } = await import('../src/llm/openrouter');
const { Checkpoints } = await import('../src/git/checkpoints');

const mode = (p: string) => lstatSync(p).mode & 0o777;

// A umask of 022 is the common default and leaves new files group- and world-readable unless quail says otherwise.
let umask: number;
beforeAll(() => {
  umask = process.umask(0o022);
});
afterAll(() => {
  process.umask(umask);
  vi.unstubAllEnvs();
});

describe('private files', () => {
  it('creates directories inside quail 0700 and leaves the ones above it alone', () => {
    fs.ensurePrivateDir(join(data, 'a', 'b'));
    expect(mode(join(base, 'share'))).toBe(0o755);
    for (const d of [data, join(data, 'a'), join(data, 'a', 'b')]) expect(mode(d)).toBe(0o700);
  });

  it('writes and appends files 0600 under a 022 umask', () => {
    fs.writePrivateFile(join(data, 'w', 'x.json'), '{}');
    fs.appendPrivateFile(join(data, 'w', 'y.jsonl'), '1\n');
    expect(mode(join(data, 'w'))).toBe(0o700);
    expect(mode(join(data, 'w', 'x.json'))).toBe(0o600);
    expect(mode(join(data, 'w', 'y.jsonl'))).toBe(0o600);
  });

  it('creates the database and its -wal and -shm files 0600', () => {
    store.addNote('private');
    const db = join(data, 'quail.db');
    for (const f of [db, `${db}-wal`, `${db}-shm`]) {
      expect(existsSync(f)).toBe(true);
      expect(mode(f)).toBe(0o600);
    }
  });

  it('keeps history, telemetry, caches and credentials private', async () => {
    const history = join(data, 'history.jsonl');
    appendHistory('hello', history);
    expect(mode(history)).toBe(0o600);

    record({ v: 1, ts: '2026-11-27T10:00:00Z', session: 's' } as never);
    expect(mode(join(data, 'telemetry'))).toBe(0o700);
    expect(mode(join(data, 'telemetry', '2026-11-27.jsonl'))).toBe(0o600);

    const catalog = {
      data: [{ id: 'a/b', name: 'B', context_length: 8192, pricing: { prompt: '0', completion: '0' } }],
    };
    const fetchImpl = (async () => new Response(JSON.stringify(catalog))) as typeof fetch;
    await openRouterModels({ refresh: true, fetchImpl });
    expect(mode(join(data, 'openrouter-models.json'))).toBe(0o600);

    const creds = credentialsPath();
    mkdirSync(config, { recursive: true });
    writeFileSync(creds, '{}', { mode: 0o644 });
    saveKey('openrouter', 'sk-test');
    expect(mode(creds)).toBe(0o600);
  });

  it("creates a checkpoint's shadow repository readable only by the user", async () => {
    const project = mkdtempSync(join(tmpdir(), 'quail-private-proj-'));
    writeFileSync(join(project, 'a.txt'), 'secret\n');
    expect(await new Checkpoints(project).snapshot('one', 0)).toBeDefined();
    const repos = join(data, 'checkpoints');
    expect(mode(repos)).toBe(0o700);
    const [repo] = readdirSync(repos);
    expect(mode(join(repos, repo))).toBe(0o700);
    const objects = join(repos, repo, 'objects');
    for (const d of readdirSync(objects).filter((n) => /^[0-9a-f]{2}$/.test(n))) {
      expect(mode(join(objects, d))).toBe(0o700);
      for (const o of readdirSync(join(objects, d))) expect(mode(join(objects, d, o)) & 0o077).toBe(0);
    }
  });
});

describe('tightening existing files', () => {
  it('tightens wide files and directories once, without following symlinks out of quail', () => {
    const root = mkdtempSync(join(tmpdir(), 'quail-tighten-'));
    const dataDir = join(root, 'data');
    const configDir = join(root, 'config');
    mkdirSync(join(dataDir, 'pastes'), { recursive: true, mode: 0o755 });
    mkdirSync(configDir, { mode: 0o755 });
    chmodSync(dataDir, 0o755);
    chmodSync(join(dataDir, 'pastes'), 0o755);
    writeFileSync(join(dataDir, 'quail.db'), '', { mode: 0o644 });
    writeFileSync(join(dataDir, 'pastes', 'p.png'), '', { mode: 0o666 });
    writeFileSync(join(dataDir, 'hook.sh'), '', { mode: 0o755 });
    writeFileSync(join(configDir, 'config.toml'), '', { mode: 0o644 });
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, '', { mode: 0o644 });
    symlinkSync(outside, join(dataDir, 'link'));

    expect(fs.tightenPermissions([dataDir, configDir])).toBe(7);
    expect(mode(dataDir)).toBe(0o700);
    expect(mode(join(dataDir, 'pastes'))).toBe(0o700);
    expect(mode(join(dataDir, 'quail.db'))).toBe(0o600);
    expect(mode(join(dataDir, 'pastes', 'p.png'))).toBe(0o600);
    expect(mode(join(dataDir, 'hook.sh'))).toBe(0o700);
    expect(mode(configDir)).toBe(0o700);
    expect(mode(join(configDir, 'config.toml'))).toBe(0o600);
    expect(statSync(outside).mode & 0o777).toBe(0o644);

    // After the first sweep only the roots are checked, so startup stays cheap.
    writeFileSync(join(dataDir, 'later.txt'), '', { mode: 0o644 });
    chmodSync(configDir, 0o755);
    expect(fs.tightenPermissions([dataDir, configDir])).toBe(1);
    expect(mode(configDir)).toBe(0o700);
    expect(mode(join(dataDir, 'later.txt'))).toBe(0o644);
  });

  it("never sweeps a root that isn't quail's own (QUAIL_DATA_DIR=~ or a project folder)", () => {
    const home = mkdtempSync(join(tmpdir(), 'quail-home-'));
    vi.stubEnv('HOME', home);
    writeFileSync(join(home, 'notes.txt'), '', { mode: 0o644 });
    const project = join(home, 'site');
    mkdirSync(project, { mode: 0o755 });
    chmodSync(project, 0o755);
    writeFileSync(join(project, 'index.html'), '', { mode: 0o644 });
    expect(fs.tightenPermissions([home, project])).toBe(0);
    expect(fs.tightenPermissions([tmpdir(), '/'])).toBe(0);
    expect(mode(join(home, 'notes.txt'))).toBe(0o644);
    expect(mode(project)).toBe(0o755);
    expect(mode(join(project, 'index.html'))).toBe(0o644);
    vi.unstubAllEnvs();
  });

  it('does nothing when the roots do not exist yet', () => {
    const root = mkdtempSync(join(tmpdir(), 'quail-tighten-'));
    expect(fs.tightenPermissions([join(root, 'data'), join(root, 'config')])).toBe(0);
    expect(existsSync(join(root, 'data'))).toBe(false);
  });
});
