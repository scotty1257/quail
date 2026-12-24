import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { prepareRepoIndex } from '../src/repo/repomap';
import { FakeOllama } from './fake-ollama';
import { tempDir } from './helpers';

vi.mock('../src/repo/repomap', async (original) => {
  const repomap = await original<typeof import('../src/repo/repomap')>();
  return { ...repomap, prepareRepoIndex: vi.fn(repomap.prepareRepoIndex) };
});

const fake = new FakeOllama();
beforeAll(async () => {
  vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-opening-')));
  vi.stubEnv('QUAIL_DB', join(process.env.QUAIL_DATA_DIR!, 't.db'));
  await fake.start();
});
afterAll(async () => {
  await fake.close();
  vi.unstubAllEnvs();
});

const newSession = (cwd: string) =>
  createSession({
    config: {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      local: { ...DEFAULTS.local, start: false },
      grounding: 'off',
      checkpoints: false,
      models: { ...DEFAULTS.models, code: 'small', fast: 'small', heavy: '' },
    },
    mode: 'code',
    cwd,
    model: 'small',
    skills: false,
  });

it('a message sent as the session opens waits for the index being built, and does not list the project again', async () => {
  const cwd = tempDir('opening');
  writeFileSync(join(cwd, 'a.ts'), 'export function inA() {}\n');
  const send = async (s: ReturnType<typeof newSession>) => {
    for await (const _ of s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' })) {
      // The events don't matter here.
    }
    return fake.requests.at(-1)!.messages.findLast((m) => m.role === 'user')!.content;
  };
  expect(await send(newSession(cwd))).toContain('inA');
  expect(prepareRepoIndex).toHaveBeenCalledTimes(1);

  // Once it is built, a first message asks for the files as they are by then.
  const later = newSession(cwd);
  await vi.mocked(prepareRepoIndex).mock.results.at(-1)!.value;
  writeFileSync(join(cwd, 'b.ts'), 'export function inB() {}\n');
  expect(await send(later)).toContain('inB');
});
