import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { editFeedback } from '../src/agent/feedback';
import type { AgentEvent } from '../src/agent/session';
import { DEFAULTS } from '../src/config';
import { killAllLsp } from '../src/lsp';
import { LspClient } from '../src/lsp/client';
import { createSession } from '../src/modes';
import { codeNavTool } from '../src/tools/code';
import { FakeOllama } from './fake-ollama';
import { realTempDir, toolCtx } from './helpers';

const fake = new FakeOllama();
beforeAll(async () => {
  const data = realTempDir('stop-lsp-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(async () => {
  killAllLsp();
  await fake.close();
  vi.unstubAllEnvs();
});

const server = fileURLToPath(new URL('./fixtures/fake-lsp-held.mjs', import.meta.url));

/** A project with a.ts, whose TypeScript server is a fake that finishes starting only when the test says so. */
function project() {
  const cwd = realTempDir('stop-lsp');
  const control = realTempDir('stop-lsp-control');
  writeFileSync(join(cwd, 'a.ts'), 'export function parseArgs() {}\n');
  const file = (name: string) => join(control, name);
  return {
    cwd,
    config: {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      local: { ...DEFAULTS.local, port: 1, start: false },
      grounding: 'off' as const,
      checkpoints: false,
      models: { ...DEFAULTS.models, code: 'small', fast: 'small', heavy: '' },
      lsp: { ts: `${process.execPath} ${server} ${control}` },
    },
    starts: () => (existsSync(file('starts')) ? readFileSync(file('starts'), 'utf8').trim().split('\n').length : 0),
    finishStarting: () => writeFileSync(file('go'), ''),
    failToStart: () => writeFileSync(file('fail'), ''),
    sayNothing: () => writeFileSync(file('mute'), ''),
  };
}

const problemsIn = { function: { name: 'code_nav', arguments: { action: 'diagnostics', path: 'a.ts' } } };

it('Stop ends a turn that waits for a language server to start, and the next message uses the same server', async () => {
  const p = project();
  const s = createSession({ config: p.config, mode: 'code', cwd: p.cwd, model: 'small', skills: false });
  const events: AgentEvent[] = [];
  const send = async (text: string, signal: AbortSignal) => {
    for await (const e of s.run(text, { signal, approve: async () => 'yes' })) events.push(e);
  };
  const results = () => s.conversation.view.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  fake.script = [{ tool_calls: [problemsIn] }];
  const stop = new AbortController();
  const turn = send('check a.ts', stop.signal).catch(() => {});
  await vi.waitFor(() => expect(p.starts()).toBe(1), 4000);
  stop.abort();
  await turn;
  expect(results()).toEqual(['Interrupted by the user.']);
  const ended = events.findLast((e) => e.type === 'tool_end');
  expect(ended).toMatchObject({ name: 'code_nav', result: { summary: 'interrupted' } });

  p.finishStarting();
  fake.script = [{ tool_calls: [problemsIn] }, { content: 'It is clean.' }];
  await send('go on', new AbortController().signal);
  expect(results().at(-1)).toBe('No errors or warnings in a.ts.');
  expect(p.starts()).toBe(1);
});

it('Stop ends the wait for what the language server says about a file', async () => {
  const p = project();
  p.finishStarting();
  p.sayNothing();
  const asked = vi.spyOn(LspClient.prototype, 'diagnostics');
  const stop = new AbortController();
  const answer = codeNavTool.run(
    { action: 'diagnostics', path: 'a.ts' },
    { ...toolCtx(p.cwd, p.config), signal: stop.signal },
  );
  const stopped = expect(answer).rejects.toThrow(/abort/i);
  await vi.waitFor(() => expect(asked).toHaveBeenCalled(), 4000);
  stop.abort();
  await stopped;
  asked.mockRestore();
});

it.each(['definition', 'references', 'hover'] as const)(
  'Stop during a %s lookup gives no approximate answer',
  async (action) => {
    const p = project();
    const stop = new AbortController();
    const answer = codeNavTool.run(
      { action, symbol: 'parseArgs', path: 'a.ts' },
      { ...toolCtx(p.cwd, p.config), signal: stop.signal },
    );
    const stopped = expect(answer).rejects.toThrow(/abort/i);
    await vi.waitFor(() => expect(p.starts()).toBe(1), 4000);
    stop.abort();
    await stopped;
  },
);

/** What a finished edit of a.ts becomes once its check is done, or stopped. */
const checkEdit = (p: ReturnType<typeof project>, signal: AbortSignal) =>
  editFeedback(
    { output: 'edited', summary: 'done' },
    {
      config: p.config,
      cwd: p.cwd,
      mode: 'code',
      checks: { ...DEFAULTS.checks, afterEdit: '', lspDiagnostics: true },
      path: 'a.ts',
      signal,
      sandbox: false,
    },
  );

it('Stop ends the check of an edited file, and the edit keeps its result', async () => {
  const p = project();
  const stop = new AbortController();
  const checked = checkEdit(p, stop.signal);
  await vi.waitFor(() => expect(p.starts()).toBe(1), 4000);
  stop.abort();
  expect(await checked).toEqual({ result: { output: 'edited', summary: 'done' } });

  // The server gives up after that. Nobody was told, so the next edit still says that checks are off.
  p.failToStart();
  expect((await checkEdit(p, new AbortController().signal)).notice).toMatch(/checks after edits are off/i);
});
