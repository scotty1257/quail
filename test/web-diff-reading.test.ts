import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DiffScope } from '../web/src/diffpane';
import { type DiffReply, type Loaded, readingCue } from '../web/src/views/Diff';
import { installFakeWindow } from './fake-dom';

/*
 * When the Changes pane reads: the hook runs in React's client renderer on a fake document, so its effects run as in
 * the browser. The engine is a fake whose replies the test hands back, in any order, when it chooses.
 */

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let useDiffReading: typeof import('../web/src/views/Diff').useDiffReading;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ useDiffReading } = await import('../web/src/views/Diff'));
});
afterAll(() => vi.unstubAllGlobals());

/** One session.diff the fake engine was asked, with the way to answer it. */
interface Asked {
  scope: DiffScope;
  answer: (reply: DiffReply) => Promise<void>;
  fail: (message: string) => Promise<void>;
}

function fakeEngine() {
  const asked: Asked[] = [];
  const connection = {
    request: (_method: string, params: { scope: DiffScope }) =>
      new Promise((resolve, reject) => {
        asked.push({
          scope: params.scope,
          answer: (reply) => act(async () => resolve(reply)),
          fail: (message) => act(async () => reject(new Error(message))),
        });
      }),
  };
  return { asked, connection };
}

type Reading = ReturnType<typeof useDiffReading>;

function Probe(p: { connection: unknown; scope: DiffScope; busy: boolean; keep: (r: Reading) => void }) {
  p.keep(useDiffReading({ connection: p.connection as never, sessionId: 's1', scope: p.scope, busy: p.busy }));
  return null;
}

/** The pane's hook on a page, with the way to change its scope and busy state and to read what it holds. */
async function mount() {
  const engine = fakeEngine();
  let reading: Reading | undefined;
  const keep = (r: Reading) => {
    reading = r;
  };
  const root = createRoot(win.document.createElement('div') as unknown as Element);
  const draw = (scope: DiffScope, busy: boolean) =>
    act(async () => root.render(createElement(Probe, { connection: engine.connection, scope, busy, keep })));
  await draw('session', false);
  return {
    ...engine,
    draw,
    loaded: (): Loaded => reading?.loaded ?? { reading: true },
    refresh: () => act(async () => reading?.refresh()),
  };
}

const reply = (heading: string): DiffReply => ({ heading, patch: '' });

describe('when the changes pane reads', () => {
  it('reads once when it opens, and shows the reply', async () => {
    const page = await mount();
    expect(page.asked.map((a) => a.scope)).toEqual(['session']);
    expect(page.loaded()).toEqual({ reading: true });
    await page.asked[0].answer(reply('Changes this session'));
    expect(page.loaded()).toEqual({ reply: reply('Changes this session'), scope: 'session', reading: false });
  });

  it('reads again on Refresh, keeping what it shows until the answer comes', async () => {
    const page = await mount();
    await page.asked[0].answer(reply('Changes this session'));
    await page.refresh();
    expect(page.asked).toHaveLength(2);
    expect(page.loaded()).toMatchObject({ reply: reply('Changes this session'), reading: true });
  });

  it('reads again when a turn ends, not when one starts', async () => {
    const page = await mount();
    await page.draw('session', true);
    expect(page.asked).toHaveLength(1);
    await page.draw('session', false);
    expect(page.asked).toHaveLength(2);
  });

  it("drops the other scope's changes at once when the scope changes", async () => {
    const page = await mount();
    await page.asked[0].answer(reply('Changes this session'));
    await page.draw('turn', false);
    expect(page.asked.map((a) => a.scope)).toEqual(['session', 'turn']);
    expect(page.loaded()).toEqual({ reading: true });
  });

  it('ignores a slow answer to a request a newer one replaced', async () => {
    const page = await mount();
    await page.draw('turn', false);
    await page.asked[1].answer(reply('Changes since the start of “fix it”'));
    await page.asked[0].answer(reply('Changes this session'));
    expect(page.loaded().reply?.heading).toBe('Changes since the start of “fix it”');
  });

  it('says why when the engine refuses, and clears that on the next reading', async () => {
    const page = await mount();
    await page.asked[0].fail("Couldn't get the diff: git timed out");
    expect(page.loaded()).toEqual({ reading: false, error: "Couldn't get the diff: git timed out" });
    await page.refresh();
    expect(page.loaded().error).toBeUndefined();
  });

  it('says it is reading in the bar while it reads again over what it shows, and only then', async () => {
    const page = await mount();
    // The first reading has nothing on screen yet: the body says so itself.
    expect(readingCue(page.loaded())).toBe('');
    await page.asked[0].answer(reply('Changes this session'));
    expect(readingCue(page.loaded())).toBe('');
    await page.draw('session', true);
    await page.draw('session', false);
    expect(readingCue(page.loaded())).toBe('Reading…');
    await page.asked[1].answer(reply('Changes this session'));
    expect(readingCue(page.loaded())).toBe('');
  });
});
