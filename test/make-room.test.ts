import { join } from 'node:path';
import { Ollama } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { makeRoomFor } from '../src/llm/client';
import { noteOllamaModel } from '../src/llm/providers';
import { createSession } from '../src/modes';
import { FakeOllama } from './fake-ollama';
import { realTempDir } from './helpers';

/*
 * Freeing the GPU for the heavy model, on an Ollama that takes requests and doesn't answer them, as one does that is
 * stuck or still busy with the model it should let go.
 */

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  const data = realTempDir('make-room');
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  fake.reset();
  fake.ps = ['small'];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('makeRoomFor', () => {
  it.each(['/api/ps', '/api/generate'])('waits ten seconds at most when %s has no answer', async (path) => {
    fake.stuck = [path];
    // Only the ten seconds pass at once, and only when the server has the request: fake timers would stop fetch too.
    const { setTimeout: real } = globalThis;
    let pass = () => {};
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      if (ms !== 10_000) return real(run, ms);
      pass = run;
      return real(() => {}, 0);
    }) as typeof setTimeout);
    let done = false;
    const freed = makeRoomFor(fake.host, 'big').then(() => (done = true));
    await vi.waitFor(() => expect(fake.unanswered).toEqual([path]));
    expect(done).toBe(false);
    pass();
    await freed;
  });

  it('unloads what is loaded', async () => {
    fake.ps = ['small', 'big', 'other'];
    await makeRoomFor(fake.host, 'big');
    expect(fake.unloaded.toSorted()).toEqual(['other', 'small']);
  });

  it('unloads nothing once it is stopped, as the next message may use the model by then', async () => {
    const stop = new AbortController();
    const list = vi.spyOn(Ollama.prototype, 'ps').mockImplementation(async () => {
      stop.abort(); // Stop comes before Ollama has said what is loaded
      return { models: [{ name: 'small' }] } as Awaited<ReturnType<Ollama['ps']>>;
    });
    const unloading = vi.spyOn(Ollama.prototype, 'generate');
    await makeRoomFor(fake.host, 'big', stop.signal);
    await new Promise((r) => setTimeout(r, 50));
    expect(list).toHaveBeenCalled();
    expect(unloading).not.toHaveBeenCalled();
  });
});

describe('Stop while a stuck turn goes to the heavy model', () => {
  const missing = (n: number) => ({
    tool_calls: [{ function: { name: 'read_file', arguments: { path: `missing${n}.txt` } } }],
  });

  // Another name each time for the chat's model, since quail remembers where one runs. Ollama has said it of `known`.
  it.each([
    ['handover', '/api/tags', 'known', 2],
    ['handover', '/api/ps', 'known', 2],
    ['handover', '/api/generate', 'known', 2],
    ['consult', '/api/tags', 'known', 2],
    ['consult', '/api/generate', 'known', 2],
    ['handover', '/api/tags', 'never-asked', 1], // stuck before its first tool, which goes by where the model runs
  ] as const)('ends the turn at once (%s, %s has no answer, a model %s)', async (escalation, path, small, sent) => {
    noteOllamaModel(fake.host, fake.host, 'known', {});
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      local: { ...DEFAULTS.local, start: false },
      grounding: 'off',
      checkpoints: false,
      sandbox: false,
      escalateAfter: 2,
      escalation,
      memory: { capture: 'off', remote: '' },
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      models: { ...DEFAULTS.models, code: small, chat: small, heavy: 'big', fast: small, embed: '' },
    };
    const s = createSession({ config, mode: 'code', cwd: realTempDir('make-room-project'), model: small });
    fake.script = [missing(1), missing(2)];
    fake.stuck = [path];
    const stop = new AbortController();
    const turn = (async () => {
      for await (const _ of s.run('look around', { signal: stop.signal, approve: async () => 'yes' })) {
        // The events don't matter here.
      }
    })().catch((e: Error) => {
      if (e.name !== 'AbortError') throw e;
    });
    await vi.waitFor(() => expect(fake.unanswered).toEqual([path]), 5000);
    stop.abort();
    await turn;
    expect(fake.requests.map((r) => r.model)).toEqual(Array(sent).fill(small));
    expect(s.model).toBe(small);
    expect(s.conversation.view.messages.at(-1)?.content).toContain('Interrupted');
    s.close();
  });
});
