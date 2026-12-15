import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama } from './fake-ollama';
import { realTempDir } from './helpers';

/** A session is on disk before its first model call, and one saved mid-tool loads without a dangling call. */
const fake = new FakeOllama();

beforeAll(async () => {
  const data = realTempDir('save-early-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});

async function session(messages?: Message[]) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small', agent: 'small' },
  };
  return createSession({ config, mode: 'code', cwd: realTempDir('save-early-proj'), model: 'small', messages });
}

describe('saving a session', () => {
  it("saves the user's message before the first model call, so a killed turn keeps it", {
    timeout: 20_000,
  }, async () => {
    const s = await session();
    fake.script = [{ hang: true }];
    const ac = new AbortController();
    const run = s.run('please refactor the parser', { signal: ac.signal, approve: async () => 'yes' as const });
    const drained = (async () => {
      for await (const _ of run) {
      }
    })().catch(() => {}); // the abort below ends the turn with an AbortError
    await vi.waitFor(() => expect(fake.requests.length).toBeGreaterThan(0), { timeout: 8000 });
    const { loadSession } = await import('../src/store/db');
    const row = loadSession(s.id);
    expect(row?.messages.some((m) => m.role === 'user' && m.content.includes('please refactor the parser'))).toBe(true);
    ac.abort();
    await drained;
  });

  it('gives a tool call saved without its result an interrupted result when the session is loaded', async () => {
    const s = await session([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a' } } }] },
    ]);
    expect(s.conversation.view.messages).toHaveLength(3);
    expect(s.conversation.view.messages[2]).toMatchObject({ role: 'tool', tool_name: 'read_file' });
  });
});
