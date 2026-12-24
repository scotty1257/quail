import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama } from './fake-ollama';

// Every save fails, as a locked or unwritable database would make it.
vi.mock('../src/store/db', async (original) => ({
  ...(await original<typeof import('../src/store/db')>()),
  saveConversation: vi.fn(() => {
    throw new Error('database is locked');
  }),
}));

const fake = new FakeOllama();
beforeAll(async () => {
  vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-savefail-')));
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});

function config(): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    escalateAfter: 0,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
}

describe('a conversation that cannot be saved', () => {
  it('says so once, with the reason, instead of losing the turn silently', async () => {
    const { createSession } = await import('../src/modes');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-savefail-proj-'));
    const s = await createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    s.auto = true;
    fake.script = [
      { tool_calls: [{ function: { name: 'run_command', arguments: { command: 'echo hi' } } }] },
      { tool_calls: [{ function: { name: 'run_command', arguments: { command: 'echo again' } } }] },
      { content: 'done' },
    ];
    const evs: AgentEvent[] = [];
    for await (const e of s.run('say hi', { signal: new AbortController().signal, approve: async () => 'yes' }))
      evs.push(e);
    const told = evs.flatMap((e) => (e.type === 'notice' && /couldn't save/.test(e.text) ? [e.text] : []));
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/database is locked/);
  });
});
