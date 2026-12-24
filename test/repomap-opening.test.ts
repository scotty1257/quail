import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { Viewer3d } from '../src/model3d/viewer';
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

const newSession = (cwd: string, viewer3d?: Viewer3d) =>
  createSession({
    viewer3d,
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

it('Stop ends the wait for the index: nothing is sent, and the next message carries the project', async () => {
  const cwd = tempDir('opening-stop');
  writeFileSync(join(cwd, 'a.ts'), 'export function inA() {}\n');
  let finish = () => {};
  const parse = new Promise<undefined>((resolve) => {
    finish = () => resolve(undefined);
  });
  const waited = vi.spyOn(parse, 'then');
  vi.mocked(prepareRepoIndex).mockReturnValueOnce(parse);
  const s = newSession(cwd);
  const send = async (text: string, signal: AbortSignal) => {
    for await (const _ of s.run(text, { signal, approve: async () => 'yes' })) {
      // The events don't matter here.
    }
  };
  const asked = fake.requests.length;
  const stop = new AbortController();
  const atOpening = waited.mock.calls.length;
  const turn = send('stopped', stop.signal).catch(() => {});
  await vi.waitFor(() => expect(waited.mock.calls.length).toBeGreaterThan(atOpening));
  // The parse is still running, so only Stop can end this turn before the 15 seconds it may wait.
  stop.abort();
  await turn;
  expect(fake.requests).toHaveLength(asked);
  expect(s.conversation.view.messages.map((m) => m.content).join('\n')).not.toContain('<project_files>');

  finish();
  await send('go on', new AbortController().signal);
  const sent = fake.requests.at(-1)!.messages.findLast((m) => m.role === 'user')!.content;
  expect(sent).toMatch(/^<project_files>[\s\S]*inA[\s\S]*go on$/);
});

it('Stop ends the wait for a saved 3D part to open again', async () => {
  const viewer = new Viewer3d(async () => {
    throw new Error('not read here');
  });
  const waited = vi.spyOn(viewer, 'settled').mockReturnValue(new Promise(() => {}));
  const s = newSession(tempDir('opening-part'), viewer);
  const stop = new AbortController();
  const asked = fake.requests.length;
  const turn = (async () => {
    for await (const _ of s.run('go', { signal: stop.signal, approve: async () => 'yes' })) {
      // The events don't matter here.
    }
  })().catch(() => {});
  await vi.waitFor(() => expect(waited).toHaveBeenCalled());
  stop.abort();
  await turn;
  expect(fake.requests).toHaveLength(asked);
});
