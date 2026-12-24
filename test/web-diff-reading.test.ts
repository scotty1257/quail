import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestError } from '../web/src/connection';
import type { DiffScope } from '../web/src/diffpane';
import { type DiffReply, type Loaded, readingCue } from '../web/src/views/Diff';
import { FakeEvent, installFakeWindow } from './fake-dom';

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
  /** The connection drops before the answer. */
  drop: () => Promise<void>;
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
          drop: () => act(async () => reject(new RequestError('offline', 'The connection dropped.'))),
        });
      }),
  };
  return { asked, connection };
}

type Reading = ReturnType<typeof useDiffReading>;

function Probe(p: {
  connection: unknown;
  scope: DiffScope;
  busy: boolean;
  everyMs: number;
  keep: (r: Reading) => void;
}) {
  p.keep(
    useDiffReading({
      connection: p.connection as never,
      sessionId: 's1',
      scope: p.scope,
      busy: p.busy,
      everyMs: p.everyMs,
    }),
  );
  return null;
}

/** The pane's hook on a page, with the way to change its scope and busy state and to read what it holds. */
async function mount(everyMs = 1e9) {
  const engine = fakeEngine();
  let reading: Reading | undefined;
  const keep = (r: Reading) => {
    reading = r;
  };
  const root = createRoot(win.document.createElement('div') as unknown as Element);
  const draw = (scope: DiffScope, busy: boolean) =>
    act(async () => root.render(createElement(Probe, { connection: engine.connection, scope, busy, everyMs, keep })));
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

  it('keeps the changes on screen when the connection drops, and reads them once it is back', async () => {
    const page = await mount();
    await page.asked[0].answer(reply('Changes this session'));
    await page.refresh();
    await page.asked[1].drop();
    expect(page.loaded()).toEqual({ reply: reply('Changes this session'), scope: 'session', reading: true });
    // Asked again: the connection holds the request until its next socket is ready.
    expect(page.asked).toHaveLength(3);
    await page.asked[2].answer({ heading: 'Changes this session', patch: 'diff --git a/x b/x\n' });
    expect(page.loaded()).toMatchObject({ reply: { patch: 'diff --git a/x b/x\n' }, reading: false });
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

describe('when the changes pane reads on its own', () => {
  const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const setHidden = (hidden: boolean) =>
    Object.defineProperty(win.document, 'visibilityState', {
      value: hidden ? 'hidden' : 'visible',
      configurable: true,
    });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    setHidden(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    setHidden(false);
  });

  it('reads again every few seconds, quietly, and keeps what it shows when nothing changed', async () => {
    const page = await mount(2000);
    await page.asked[0].answer(reply('Changes this session'));
    const shown = page.loaded();
    await tick(2000);
    expect(page.asked).toHaveLength(2);
    // No "Reading…" for a read the owner didn't ask for.
    expect(readingCue(page.loaded())).toBe('');
    await page.asked[1].answer(reply('Changes this session'));
    expect(page.loaded()).toBe(shown);
  });

  it('shows the new changes when a quiet read finds them', async () => {
    const page = await mount(2000);
    await page.asked[0].answer(reply('Changes this session'));
    await tick(2000);
    await page.asked[1].answer({ heading: 'Changes this session', patch: 'diff --git a/x b/x\n' });
    expect(page.loaded()).toEqual({
      reply: { heading: 'Changes this session', patch: 'diff --git a/x b/x\n' },
      scope: 'session',
      reading: false,
    });
  });

  it('waits for one quiet read to answer before it starts another', async () => {
    const page = await mount(2000);
    await page.asked[0].answer(reply('Changes this session'));
    await tick(2000);
    await tick(2000);
    expect(page.asked).toHaveLength(2);
    await page.asked[1].answer(reply('Changes this session'));
    await tick(2000);
    expect(page.asked).toHaveLength(3);
  });

  it('keeps what it shows when a quiet read fails', async () => {
    const page = await mount(2000);
    await page.asked[0].answer(reply('Changes this session'));
    const shown = page.loaded();
    await tick(2000);
    await page.asked[1].fail('git timed out');
    expect(page.loaded()).toBe(shown);
  });

  it('drops a quiet answer that a Refresh overtook', async () => {
    const page = await mount(2000);
    await page.asked[0].answer(reply('Changes this session'));
    await tick(2000);
    await page.refresh();
    await page.asked[2].answer(reply('Fresh'));
    await page.asked[1].answer(reply('Old'));
    expect(page.loaded().reply?.heading).toBe('Fresh');
  });

  it('does not read while the page is hidden, and reads as soon as it shows again', async () => {
    const page = await mount(2000);
    await page.asked[0].answer(reply('Changes this session'));
    setHidden(true);
    await tick(6000);
    expect(page.asked).toHaveLength(1);
    setHidden(false);
    await act(async () => void win.document.dispatchEvent(new FakeEvent('visibilitychange')));
    expect(page.asked).toHaveLength(2);
  });

  it('reads when the window takes the focus back', async () => {
    const page = await mount(2000);
    await page.asked[0].answer(reply('Changes this session'));
    await act(async () => void win.dispatchEvent(new FakeEvent('focus')));
    expect(page.asked).toHaveLength(2);
  });
});
