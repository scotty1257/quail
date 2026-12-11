import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BenchArgs, benchCommand, stoppedTasks } from '../src/bench/cli';
import { type Fixture, saveFixture } from '../src/bench/fixture';
import { TIMED_OUT } from '../src/bench/live';
import type { LiveTaskResult } from '../src/bench/result';
import { type Config, DEFAULTS } from '../src/config';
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
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void errors.push(a.join(' ')));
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

describe('stoppedTasks', () => {
  const task = (error?: string) => ({ task: 't', pass: false, error }) as LiveTaskResult;

  it('counts a task that stopped on an error, not one that timed out or simply failed', () => {
    const stopped = task('No API key for mlx.');
    expect(stoppedTasks([task(TIMED_OUT), task(), stopped])).toEqual([stopped]);
  });
});
