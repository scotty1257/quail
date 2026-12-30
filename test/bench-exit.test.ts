import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BenchArgs, benchCommand, stoppedTasks } from '../src/bench/cli';
import { fillerCorpus } from '../src/bench/context';
import { type Fixture, loadFixtures, repoBenchDir, saveFixture, userFixturesDir } from '../src/bench/fixture';
import { replayFixture, resumeProbe } from '../src/bench/forced';
import { TIMED_OUT } from '../src/bench/live';
import type { LiveTaskResult } from '../src/bench/result';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

// `quail bench` in scripts and CI: a run that couldn't measure must exit non-zero, and say why in one line.

const fake = new FakeOllama();
let tmp: string;
let errors: string[];

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  tmp = mkdtempSync(join(tmpdir(), 'quail-bench-exit-'));
  vi.stubEnv('QUAIL_DATA_DIR', tmp);
  vi.stubEnv('QUAIL_DB', join(tmp, 't.db'));
  errors = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => errors.push(String(s).trimEnd()) > 0);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

const config = (): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  models: { ...DEFAULTS.models, code: 'small', fast: 'small' },
});

const fixture: Fixture = {
  version: 1,
  id: 'unit',
  source: 'test',
  mode: 'code',
  system: 'You are a test.',
  holdsMoney: false,
  tools: [],
  messages: [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ],
};

function fixturesDir() {
  const dir = join(tmp, 'fixtures');
  saveFixture(dir, fixture);
  return dir;
}

const bench = (sub: string, a: BenchArgs) => benchCommand(config(), [sub], { out: join(tmp, 'out.json'), ...a });
const modelMissing = { error: { status: 404, message: 'model "small" not found, try pulling it first' } };

describe('quail bench exit code', () => {
  it('exits 1 and prints the message, not a stack, when the backend fails a forced replay', async () => {
    fake.responder = () => modelMissing;
    // Rejecting would hand the error to main().catch in src/cli.tsx, which prints its whole stack.
    await expect(bench('forced', { fixtures: fixturesDir() })).resolves.toBeUndefined();
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('not found');
  });

  it('exits 1 when a live task stopped on a backend error, and still saves the result', async () => {
    fake.responder = () => modelMissing;
    await bench('live', { tasks: 'fix-off-by-one' });
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('not found');
    expect(existsSync(join(tmp, 'out.json'))).toBe(true);
  });

  it('exits 0 when the live tasks ran and the model failed them: that is a measurement', async () => {
    fake.responder = () => ({ content: 'I could not do it.' });
    await bench('live', { tasks: 'fix-off-by-one' });
    expect(process.exitCode).toBeUndefined();
    expect(existsSync(join(tmp, 'out.json'))).toBe(true);
  });

  it('exits 0 after a forced replay that worked', async () => {
    await bench('forced', { fixtures: fixturesDir() });
    expect(process.exitCode).toBeUndefined();
  });
});

describe('a fixture with what the owner keeps on this Mac', () => {
  const HOSTED = 'openrouter/some/model';
  /** Two fixtures: one from a conversation that has read their mail, and one that hasn't. */
  function withMail(): string {
    const dir = fixturesDir();
    const label = JSON.stringify({ writers: ['unknown'], holds: { mail: [] } });
    saveFixture(dir, { ...fixture, id: 'mailbox', label, system: 'marker-mail' });
    return dir;
  }

  it.each(['forced', 'verify', 'resume'])('is left out of %s on a hosted model, which says so', async (sub) => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
    const sent: string[] = [];
    vi.stubGlobal('fetch', async (_: unknown, init?: RequestInit) => {
      sent.push(String(init?.body ?? ''));
      return new Response('{"error":{"message":"no"}}', { status: 400 });
    });
    await bench(sub, { fixtures: withMail(), model: HOSTED });
    vi.unstubAllGlobals();
    const said = vi.mocked(console.log).mock.calls.flat().map(String).map(stripVTControlCharacters);
    expect([...said, ...errors].join('\n')).toContain(
      "left out mailbox: this conversation has your mail in it, and you don't let mail go to some/model",
    );
    expect(sent.join('\n')).not.toContain('marker-mail');
  });

  it('is sent to a hosted model once the owner shares it', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
    const sent: string[] = [];
    vi.stubGlobal('fetch', async (_: unknown, init?: RequestInit) => {
      sent.push(String(init?.body ?? ''));
      return new Response('{"error":{"message":"no"}}', { status: 400 });
    });
    const shared = { ...config(), share: { calendar: true, mail: true, toolPictures: false } };
    const how = { out: join(tmp, 'out.json'), fixtures: withMail(), model: HOSTED };
    await benchCommand(shared, ['forced'], how);
    vi.unstubAllGlobals();
    expect(sent.join('\n')).toContain('marker-mail');
  });

  it('is run on a model on this Mac', async () => {
    await bench('forced', { fixtures: withMail() });
    expect(fake.requests.some((r) => JSON.stringify(r).includes('marker-mail'))).toBe(true);
  });
});

describe('quail bench export', () => {
  /** Runs the export with process.exit made to throw, as it ends the run: the code it exited with. */
  async function exportSessions(ids: string[]): Promise<number | undefined> {
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw Object.assign(new Error('exit'), { exitCode: code });
    }) as never);
    try {
      await benchCommand(config(), ['export', ...ids], {});
    } catch (e) {
      const { exitCode } = e as { exitCode?: number };
      if (exitCode === undefined) throw e;
      return exitCode;
    }
    return undefined;
  }
  const save = (id: string) =>
    store.saveSession({ id, mode: 'code', model: 'small', title: `Title ${id}`, cwd: tmp }, [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]);
  it('writes down what the conversation had read, so that no hosted model gets it later', async () => {
    save('bbbb1111-0000-4000-8000-000000000000');
    const label = JSON.stringify({ writers: ['unknown'], holds: { mail: [] } });
    store.getDb().prepare('UPDATE sessions SET label = ?').run(label);
    expect(await exportSessions(['bbbb1111'])).toBeUndefined();
    expect(loadFixtures(userFixturesDir())).toMatchObject([{ label }]);
  });
  const exported = () => (existsSync(userFixturesDir()) ? readdirSync(userFixturesDir()) : []);

  beforeEach(() => store.closeDb());
  afterEach(() => store.closeDb());

  it('says a conversation whose saved messages are damaged cannot be read, and exports no part of it', async () => {
    save('aaaa1111-0000-4000-8000-000000000000');
    store.getDb().prepare(`UPDATE sessions SET messages = '[{"role":"user","content":"cut of'`).run();
    expect(await exportSessions(['aaaa1111'])).toBe(1);
    expect(errors).toHaveLength(1);
    expect(stripVTControlCharacters(errors[0])).toBe(
      `quail bench: ${store.damagedSessionText('aaaa1111-0000-4000-8000-000000000000')}`,
    );
    expect(exported()).toEqual([]);
  });

  it('exports a conversation that loads', async () => {
    save('bbbb2222-0000-4000-8000-000000000000');
    expect(await exportSessions(['bbbb2222'])).toBeUndefined();
    expect(errors).toEqual([]);
    expect(exported()).toEqual(['session-bbbb2222.json']);
  });
});

describe('money records and the bench', () => {
  const hosted = 'https://hosted.example/v1';
  let sent: string[];
  beforeEach(() => {
    sent = [];
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      sent.push(String(url instanceof Request ? url.url : url));
      return new Response('{}', { status: 500 });
    });
    setProviders({
      ...DEFAULT_PROVIDERS,
      hosted: { baseUrl: hosted, apiKey: 'test-key' },
      faraway: { baseUrl: hosted, apiKey: 'test-key', kind: 'llama-server' },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setProviders(DEFAULT_PROVIDERS);
    store.closeDb();
  });
  const exits = async (args: string[], o: object = {}) => {
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw Object.assign(new Error(`exit ${code}`), { exitCode: code });
    }) as never);
    await benchCommand(config(), args, o).catch((e) => {
      if (e.exitCode === undefined) throw e;
    });
    return stripVTControlCharacters(errors.join('\n'));
  };

  it('exports no conversation that holds them', async () => {
    store.saveSession({ id: 'cccc', mode: 'chat', model: 'small', title: 'T', cwd: tmp }, [
      { role: 'user', content: 'what did I spend?' },
      { role: 'assistant', content: '42.50 EUR' },
    ]);
    store.getDb().exec("UPDATE sessions SET holds_money = '1'");
    expect(await exits(['export', 'cccc'])).toContain('has your money records in it');
    expect(existsSync(userFixturesDir())).toBe(false);
  });

  it('counts an export that says nothing of it as one that holds them', () => {
    const { holdsMoney: _, ...old } = fixture;
    const dir = join(tmp, 'old');
    saveFixture(dir, old as Fixture);
    expect(loadFixtures(dir)[0].holdsMoney).toBe(true);
    saveFixture(dir, fixture);
    expect(loadFixtures(dir)[0].holdsMoney).toBe(false);
  });

  it('has the fixtures of the repository say that they hold none', () => {
    const shipped = loadFixtures(join(repoBenchDir(), 'fixtures'));
    expect(shipped.length).toBeGreaterThan(0);
    expect(shipped.filter((f) => f.holdsMoney)).toEqual([]);
  });

  it.each(['hosted/m', 'faraway/m'])('sends %s no fixture that holds them, by any command', async (model) => {
    const dir = join(tmp, 'mine');
    saveFixture(dir, { ...fixture, holdsMoney: true });
    for (const sub of ['forced', 'verify', 'resume']) {
      const said = await exits([sub], { fixtures: dir, model });
      expect(said, sub).toContain('money records');
    }
    expect(sent.filter((url) => !url.endsWith('/models'))).toEqual([]);
  });

  it('refuses such a replay and such a filler where they are sent, too', async () => {
    const money = { ...fixture, holdsMoney: true };
    const o = { model: 'hosted/m', replayThinking: false };
    await expect(replayFixture(fake.host, money, o)).rejects.toThrow(/stays on this Mac/);
    await expect(resumeProbe(fake.host, money, o)).rejects.toThrow(/stays on this Mac/);
    saveFixture(userFixturesDir(), { ...money, messages: [{ role: 'user', content: 'SALARY '.repeat(50) }] });
    expect(fillerCorpus(false).text).not.toContain('SALARY');
    expect(fillerCorpus(true)).toMatchObject({ text: expect.stringContaining('SALARY'), holdsMoney: true });
    expect(sent).toEqual([]);
  });
});

describe('stoppedTasks', () => {
  const task = (error?: string) => ({ task: 't', pass: false, error }) as LiveTaskResult;

  it('counts a task that stopped on an error, not one that timed out or simply failed', () => {
    const stopped = task('No API key for mlx.');
    expect(stoppedTasks([task(TIMED_OUT), task(), stopped])).toEqual([stopped]);
  });
});
