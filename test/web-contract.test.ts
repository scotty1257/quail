import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHost } from '../src/engine/host';
import type { Frame } from '../src/engine/protocol/frames';
import { surfaceAction } from '../web/src/surface';
import { FakeOllama } from './fake-ollama';
import { NO_LOCAL_SERVER } from './helpers';
import { buildInventory, WEB_SEARCH_ENV } from './parity/inventory';

for (const key of WEB_SEARCH_ENV) vi.stubEnv(key, undefined);

describe('the browser contract', () => {
  it('every not-in-browser id appears in browser-contract.md exactly once', () => {
    const doc = readFileSync(join(__dirname, '..', 'docs', 'web', 'browser-contract.md'), 'utf8');
    const ids = buildInventory()
      .filter((e) => e.web.status === 'not-in-browser')
      .map((e) => e.id);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      const count = doc.split(`\`${id}\``).length - 1;
      expect(count, id).toBe(1);
    }
  });
});

describe('what a command asks the page to open', () => {
  it('goes to the settings page, home, or shows the last output', () => {
    expect(surfaceAction('settings')).toEqual({ go: { page: 'settings' } });
    expect(surfaceAction('home')).toEqual({ go: { page: 'home' } });
    expect(surfaceAction('output')).toEqual({ show: 'output' });
    expect(surfaceAction('context')).toEqual({ show: 'context' });
    expect(surfaceAction('changes')).toEqual({ show: 'changes' });
    expect(surfaceAction('tune')).toEqual({ show: 'tune' });
    expect(surfaceAction('elsewhere')).toEqual({ error: expect.stringMatching(/can't open/i) });
  });

  it('goes to the copy /fork made, by its id, and nowhere when that is not one', () => {
    expect(surfaceAction('conversation', false, 'a1b2-c3')).toEqual({ go: { page: 'conversation', id: 'a1b2-c3' } });
    for (const id of [undefined, '', '../settings', 'a/b'])
      expect(surfaceAction('conversation', false, id), id).toEqual({ error: expect.stringMatching(/can't open/i) });
  });

  it('goes to where keys are set for /connect in the app, the one page that takes a key', () => {
    expect(surfaceAction('connect', true)).toEqual({ go: { page: 'settings', section: 'Keys' } });
    expect(surfaceAction('connect')).toEqual({ error: expect.stringMatching(/can't open/i) });
    expect(surfaceAction('settings', true)).toEqual({ go: { page: 'settings' } });
  });
});

/** Slash commands the engine doesn't run for a page: it has a page of its own (sessions, resume, doctor), the page
 * carries it out itself (say), or it is not in the browser (connect). */
const NOT_IN_COMPOSER = new Set(['/sessions', '/resume', '/doctor', '/say', '/connect']);

describe('slash commands in the browser', () => {
  const fake = new FakeOllama();
  beforeAll(async () => {
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-contract-')));
    await fake.start();
  });
  afterAll(() => fake.close());

  const config = (): Config => ({
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    local: NO_LOCAL_SERVER,
    models: Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'],
    memory: { capture: 'off', remote: '' },
  });

  /** Runs one command line in a fresh chat over the protocol, answering any question it asks with cancel. */
  async function invoke(line: string): Promise<Extract<Frame, { kind: 'reply' }>> {
    const frames: Frame[] = [];
    let host!: SessionHost;
    host = new SessionHost({
      config: config(),
      send: (f) => {
        frames.push(f);
        if (f.kind === 'event' && f.controller?.kind === 'prompt.requested') {
          const { promptId } = f.controller;
          queueMicrotask(
            () =>
              void host.handle({
                kind: 'request',
                requestId: `p-${promptId}`,
                method: 'prompt.answer',
                params: { sessionId: f.sessionId, promptId, value: null },
              }),
          );
        }
      },
    });
    const cwd = mkdtempSync(join(tmpdir(), 'quail-contract-cwd-'));
    await host.handle({ kind: 'request', requestId: 'o', method: 'session.open', params: { cwd, mode: 'chat' } });
    const open = frames.find((f) => f.kind === 'reply' && f.requestId === 'o') as Extract<Frame, { kind: 'reply' }>;
    if (!open.ok) throw new Error(open.error.message);
    const sessionId = String(open.result.sessionId);
    await host.handle({ kind: 'request', requestId: 'c', method: 'command.invoke', params: { sessionId, line } });
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === 'c') as Extract<Frame, { kind: 'reply' }>;
    await host.closeAll();
    return reply;
  }

  const composerCommands = buildInventory()
    .filter((e) => (e.kind === 'slash' || e.kind === 'alias') && e.web.status === 'native')
    .map((e) => e.id.slice(e.id.indexOf(':') + 1))
    .filter((name) => !NOT_IN_COMPOSER.has(name));

  /** A fresh chat has nothing to copy, and /fork says so in its reply, to who asked alone. */
  const NOTHING_TO_FORK = {
    ok: false,
    error: { code: 'invalid', message: 'There is no message to fork yet. Send one first.' },
  };

  it.each(composerCommands)('%s runs over command.invoke', async (name) => {
    const reply = await invoke(name);
    expect(reply, name).toMatchObject(name === '/fork' ? NOTHING_TO_FORK : { ok: true });
  });
});
