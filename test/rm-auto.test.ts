import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, ApprovalRequest } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();

beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-test-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
});
afterAll(() => fake.close());
beforeEach(() => fake.reset());

/** A code session in auto mode on a fresh project, with checkpoints as given and no sandbox (the test runs rm itself). */
async function autoSession(checkpoints: boolean) {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-proj-'));
  mkdirSync(join(cwd, 'src', 'types'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'types', 'a.ts'), 'export type A = 1;\n');
  writeFileSync(join(cwd, '.gitignore'), 'local/\n');
  mkdirSync(join(cwd, 'local'));
  writeFileSync(join(cwd, 'local', 'notes.txt'), 'mine\n');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    sandbox: false,
    checkpoints,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  const s = await createSession({ config, mode: 'code', cwd, model: 'small' });
  s.auto = true;
  return s;
}

/** Run one turn whose only tool call is `command`; returns the approval requests it made. */
async function runRm(s: Awaited<ReturnType<typeof autoSession>>, command: string) {
  const asked: ApprovalRequest[] = [];
  fake.script = [{ tool_calls: [{ function: { name: 'run_command', arguments: { command } } }] }, { content: 'ok' }];
  const events: AgentEvent[] = [];
  for await (const e of s.run('clean up', {
    signal: new AbortController().signal,
    approve: async (r) => {
      asked.push(r);
      return 'no';
    },
  }))
    events.push(e);
  return asked;
}

describe('rm -rf in auto mode', () => {
  it('runs unasked when /rewind can restore what it deletes', async () => {
    const s = await autoSession(true);
    const asked = await runRm(s, 'rm -rf src/types');
    expect(asked).toEqual([]);
    expect(existsSync(join(s.cwd, 'src', 'types'))).toBe(false);
  });

  it('still asks for a gitignored folder, which /rewind does not hold', async () => {
    const s = await autoSession(true);
    const asked = await runRm(s, 'rm -rf local');
    expect(asked.map((r) => r.reason)).toEqual(['recursive/forced delete']);
    expect(existsSync(join(s.cwd, 'local', 'notes.txt'))).toBe(true);
  });

  it('still asks when checkpoints are off', async () => {
    const s = await autoSession(false);
    const asked = await runRm(s, 'rm -rf src/types');
    expect(asked.map((r) => r.reason)).toEqual(['recursive/forced delete']);
    expect(existsSync(join(s.cwd, 'src', 'types', 'a.ts'))).toBe(true);
  });
});
