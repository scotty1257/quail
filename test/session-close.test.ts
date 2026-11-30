import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLive } from '../src/bench/live';
import { type Config, DEFAULTS } from '../src/config';
import { runEval, type Task } from '../src/eval';
import { lspFor } from '../src/lsp';
import { createSession } from '../src/modes';
import { listJobs, startJob } from '../src/tools/shell';
import { FakeOllama } from './fake-ollama';

/**
 * Every eval and bench task gets its own code-mode session in a temp folder. Whatever the session started there (a
 * language server for diagnostics or code_nav, a background job) must stop when the task ends: otherwise one
 * pyright per task piles up and `quail eval` never exits.
 */

const ollama = new FakeOllama();
const fakeLsp = fileURLToPath(new URL('./fixtures/fake-lsp.mjs', import.meta.url));

beforeAll(() => ollama.start());
afterAll(() => ollama.close());
beforeEach(() => ollama.reset());
afterEach(() => vi.unstubAllEnvs());

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Wait up to a second for a SIGTERMed process to go. */
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
  return !alive(pid);
}

const pidsIn = (file: string) =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number) : [];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'quail-close-'));
  vi.stubEnv('QUAIL_DB', join(dir, 'eval.db'));
  const pids = join(dir, 'lsp-pids');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    grounding: 'off',
    lsp: { py: `${process.execPath} ${fakeLsp} - ${pids}` },
  };
  return { dir, pids, config };
}

const pyTask: Task = {
  id: 'fix-greet-py',
  suite: 'code',
  prompt: 'Make greet return hello.',
  files: { 'greet.py': "def greet():\n    return 'bye'\n" },
  check: ({ dir }) => readFileSync(join(dir, 'greet.py'), 'utf8').includes('hello'),
};

const editPy = {
  tool_calls: [
    { function: { name: 'edit_file', arguments: { path: 'greet.py', old_string: "'bye'", new_string: "'hello'" } } },
  ],
};

describe('quail eval', () => {
  it('stops the language server a task started once the task ends', async () => {
    const { pids, config } = setup();
    ollama.script = [editPy, { content: 'Done.' }];
    const [result] = await runEval(config, ['small'], [pyTask], () => {});
    expect(result.pass).toBe(true);
    const started = pidsIn(pids);
    expect(started).toHaveLength(1);
    expect(await gone(started[0])).toBe(true);
    // No child process is left holding the event loop open, so `quail eval` can exit once it has printed.
    await vi.waitFor(() => expect(process.getActiveResourcesInfo()).not.toContain('ProcessWrap'));
  });

  it('stops it when the turn fails too', async () => {
    const { pids, config } = setup();
    ollama.script = [editPy, ...Array.from({ length: 6 }, () => ({ error: { status: 400, message: 'bad request' } }))];
    const [result] = await runEval(config, ['small'], [pyTask], () => {});
    expect(result.pass).toBe(false);
    const started = pidsIn(pids);
    expect(started).toHaveLength(1);
    expect(await gone(started[0])).toBe(true);
  });
});

describe('quail bench live', () => {
  it('stops the language server code_nav started once the task ends', async () => {
    const { pids, config } = setup();
    ollama.script = [
      { tool_calls: [{ function: { name: 'code_nav', arguments: { action: 'diagnostics', path: 'greet.py' } } }] },
      editPy,
      { content: 'Done.' },
    ];
    const { results } = await runLive(config, [pyTask], {
      model: 'small',
      configure: (c) => ({ ...c, checks: { ...c.checks, auto: 'off' } }),
    });
    expect(results[0].pass).toBe(true);
    const started = pidsIn(pids);
    expect(started).toHaveLength(1);
    expect(await gone(started[0])).toBe(true);
  });
});

describe('Session.close', () => {
  it("stops the language servers and background jobs in the session's folder, and only those", async () => {
    const { dir, pids, config } = setup();
    const mine = mkdtempSync(join(dir, 'mine-'));
    const other = mkdtempSync(join(dir, 'other-'));
    for (const d of [mine, other]) writeFileSync(join(d, 'a.py'), 'x = 1\n');
    await lspFor(mine, join(mine, 'a.py'), config.lsp);
    await lspFor(other, join(other, 'a.py'), config.lsp);
    const [mineLsp, otherLsp] = pidsIn(pids);
    const job = startJob('sleep 30', mine, false);
    const otherJob = startJob('sleep 30', other, false);

    createSession({ config, mode: 'code', cwd: mine, model: 'small' }).close();

    expect(await gone(mineLsp)).toBe(true);
    expect(await gone(job.pid as number)).toBe(true);
    expect(listJobs()).not.toContain(job);
    expect(alive(otherLsp)).toBe(true);
    expect(alive(otherJob.pid as number)).toBe(true);
    createSession({ config, mode: 'code', cwd: other, model: 'small' }).close();
    expect(await gone(otherLsp)).toBe(true);
    expect(await gone(otherJob.pid as number)).toBe(true);
  });
});
