import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { savedConversation } from '../src/interaction/lifecycle';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { App } from '../src/ui/app';

const saved = { QUAIL_DATA_DIR: process.env.QUAIL_DATA_DIR, QUAIL_DB: process.env.QUAIL_DB };
beforeAll(() => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-app-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** A stream Ink can draw to: not a TTY, so no title, alerts or resize handling. */
function fakeStdout() {
  const s = new PassThrough() as unknown as NodeJS.WriteStream & { frames: string[] };
  s.frames = [];
  s.columns = 100;
  s.rows = 30;
  const write = s.write.bind(s);
  s.write = ((chunk: string) => {
    s.frames.push(String(chunk));
    return write(chunk);
  }) as typeof s.write;
  return s;
}

/** Draws the app with `session` until its start-up is over, and answers what it printed. */
async function started(session: ReturnType<typeof createSession>): Promise<string[]> {
  const stdout = fakeStdout();
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  const app = render(createElement(App, { session, version: 'test', oneShot: true, showBanner: false }), {
    stdout,
    stdin,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  await new Promise((r) => setTimeout(r, 300));
  app.unmount();
  return stdout.frames;
}

describe('App start-up', () => {
  it('replays a resumed session and posts its notices once, not on every render', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-app-cwd-'));
    const config = structuredClone(DEFAULTS);
    const session = createSession({
      config,
      mode: 'chat',
      cwd,
      title: 'Earlier chat',
      messages: [
        { role: 'user', content: 'hello there' },
        { role: 'assistant', content: 'hi' },
      ],
    });
    const frames = await started(session);
    // In debug mode each frame Ink writes is the whole transcript so far followed by the live part.
    const printed = frames.findLast((f) => f.includes('hello there')) ?? '';
    expect(printed.match(/Resumed “Earlier chat”/g)).toHaveLength(1);
    expect(printed.match(/hello there/g)).toHaveLength(1);
  });

  it('takes the New reply mark off the conversation it goes on in, whose replies it shows', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-app-cwd-'));
    const said = [
      { role: 'user' as const, content: 'hello there' },
      { role: 'assistant' as const, content: 'hi' },
    ];
    for (const id of ['resumed', 'other']) {
      store.saveSession({ id, mode: 'chat', model: 'small', title: id, cwd }, said);
      store.markUnseen(store.loadSessionById(id)?.uid ?? '');
    }
    const row = store.loadSessionById('resumed');
    if (!row) throw new Error('not saved');
    await started(createSession({ config: structuredClone(DEFAULTS), mode: 'chat', cwd, ...savedConversation(row) }));
    expect(store.unseenSessions().map((s) => s.id)).toEqual(['other']);
  });
});
