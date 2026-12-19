import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RepeatedCalls } from '../src/agent/repeats';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

/** A failure long enough to count, like the jest stack trace the glm-flash loop kept getting. */
const FAILURE = "TypeError: Cannot read properties of undefined (reading 'then') at src/App.js:10:15 in useEffect";

describe('the same-output guard', () => {
  it('stops a tool whose last three runs, each with different arguments, returned the same output', () => {
    const r = new RepeatedCalls();
    for (let n = 1; n <= 3; n++)
      r.ran('run_command', { command: `npm test | head -${n}` }, true, false, false, false, FAILURE);
    expect(r.sameOutput('run_command')).toBe(true);
  });

  it('lets the tool run again while its output keeps changing', () => {
    const r = new RepeatedCalls();
    for (const out of ['a', 'b', 'a']) r.ran('run_command', { command: out }, true, false, false, false, FAILURE + out);
    expect(r.sameOutput('run_command')).toBe(false);
  });

  it('starts counting again after another tool changes the project', () => {
    const r = new RepeatedCalls();
    r.ran('run_command', { command: '1' }, true, false, false, false, FAILURE);
    r.ran('run_command', { command: '2' }, true, false, false, false, FAILURE);
    r.ran('edit_file', { path: 'a.js' }, true, false, false, false, 'Edited a.js.');
    r.ran('run_command', { command: '3' }, true, false, false, false, FAILURE);
    expect(r.sameOutput('run_command')).toBe(false);
  });

  it('ignores whitespace-only differences', () => {
    const r = new RepeatedCalls();
    for (const out of [`${FAILURE}\n`, FAILURE, `  ${FAILURE}\n\n`])
      r.ran('grep', { pattern: out }, false, false, false, false, out);
    expect(r.sameOutput('grep')).toBe(true);
  });

  it('does not count short answers that normal work repeats', () => {
    const r = new RepeatedCalls();
    for (const c of ['mkdir -p a', 'touch a/b', 'chmod +x a/b'])
      r.ran('run_command', { command: c }, true, false, false, false, '(no output)\n[exit 0]');
    expect(r.sameOutput('run_command')).toBe(false);
  });

  it('stops one call, then lets the next try through and stops it again only if it still says the same', () => {
    const r = new RepeatedCalls();
    for (let n = 0; n < 3; n++) r.ran('run_command', { command: `${n}` }, true, false, false, false, FAILURE);
    expect(r.sameOutput('run_command')).toBe(true);
    r.excuse('run_command');
    // A shell-only agent, or a model that edits with sed, must not be locked out of the shell for the rest of the turn.
    expect(r.sameOutput('run_command')).toBe(false);
    r.ran('run_command', { command: 'again' }, true, false, false, false, FAILURE);
    expect(r.sameOutput('run_command')).toBe(true);
    r.excuse('run_command');
    r.ran('run_command', { command: "sed -i '' s/a/b/ x.js && npm test" }, true, false, false, false, `${FAILURE}!`);
    expect(r.sameOutput('run_command')).toBe(false);
  });

  it('leaves polls of a running job to the idle guard', () => {
    const r = new RepeatedCalls();
    for (let n = 0; n < 4; n++) r.ran('jobs', { id: n }, false, false, true, true, FAILURE);
    expect(r.sameOutput('jobs')).toBe(false);
  });
});

const llama = new FakeOpenAI('llama');
beforeAll(async () => {
  await llama.start();
});
afterAll(() => llama.close());
beforeEach(() => {
  llama.reset();
  setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${llama.base}/v1`, apiKey: 'k' } });
});

/** Runs a code-mode turn whose model makes `calls` in order, with log.txt holding FAILURE; returns its events. */
async function turn(calls: { name: string; arguments: Record<string, unknown> }[]) {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-same-output-'));
  writeFileSync(join(cwd, 'log.txt'), `${FAILURE}\n`);
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    models: { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' },
  };
  const s = createSession({ config, mode: 'code', cwd, model: 'fake/m' });
  s.auto = true;
  llama.script = [...calls.map((c) => ({ tool_calls: [{ function: c }] })), { content: 'done' }];
  const evs: AgentEvent[] = [];
  for await (const e of s.run('make the tests pass', {
    signal: new AbortController().signal,
    approve: async () => 'yes',
  }))
    evs.push(e);
  s.close();
  return evs;
}

const STOPPED = 'Stopped a run_command call that kept giving the same output';
const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const command = (c: string) => ({ name: 'run_command', arguments: { command: c } });

describe('a model varying a command that keeps printing the same thing', () => {
  it('is stopped on the fourth try, not left to loop until maxSteps', async () => {
    // The 2026-12-19 glm-flash loop: each command differs by a number, each prints the same failure. A read-only
    // command, so the guard can't be keyed on a command's risk.
    const evs = await turn([10, 20, 40, 80].map((n) => command(`cat log.txt | head -${n}`)));
    expect(notices(evs).filter((n) => n === STOPPED)).toHaveLength(1);
  }, 20_000);

  it('counts a command that fails the same way each time', async () => {
    const evs = await turn([1, 2, 3, 4].map((n) => command(`cat log.txt; : ${n}; exit 1`)));
    expect(notices(evs)).toContain(STOPPED);
  }, 20_000);

  it('runs the try after a stop, and stops the next only if that one said the same again', async () => {
    const evs = await turn([1, 2, 3, 4, 5, 6].map((n) => command(`cat log.txt | head -${n}`)));
    // Calls 4 and 6 are stopped; 5 runs and prints the same failure again.
    expect(notices(evs).filter((n) => n === STOPPED)).toHaveLength(2);
  }, 20_000);

  it('leaves searches alone: different greps finding the same lines is normal reading', async () => {
    const evs = await turn(
      ['TypeError', 'Cannot', 'useEffect', 'App'].map((p) => ({ name: 'grep', arguments: { pattern: p } })),
    );
    expect(notices(evs).some((n) => n.includes('kept giving the same output'))).toBe(false);
  }, 20_000);
});
