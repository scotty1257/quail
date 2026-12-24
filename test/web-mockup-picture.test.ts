import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Letter, MockupSummary, WidthName } from '../src/mockup/limits';
import { pictureError, REFUSED, svgOf } from '../web/src/mockup/draw';
import type { MockupSource } from '../web/src/mockup/link';
import { MOCKUP_FRAME_PATH } from '../web/src/mockup/messages';
import { NOT_FINISHED, OFFSCREEN_CLASS, PICTURE_TAKER_TIMEOUT_MS, PictureTaker } from '../web/src/mockup/pictures';
import { startShell } from '../web/src/mockup/shell';
import { type FakeDocument, FakeEvent, type FakeNode, FakeWindow } from './fake-dom';

afterEach(() => {
  vi.useRealTimers();
});

type Answer = Parameters<MockupSource['answerPicture']>[0];

/** A mockup source with one set, whose picture requests the test sends by hand and whose answers it records. */
function fakeSource(
  page: Promise<{ html: string; width: WidthName }> = Promise.resolve({ html: '<p>x</p>', width: 'phone' }),
) {
  const summary: MockupSummary = {
    sets: [{ name: 'login form', versions: [{ letter: 'A', width: 'phone', changedAt: 7 }], pick: null }],
    open: { set: 'login form', letter: 'A' },
  };
  const answers: Answer[] = [];
  const fetched: unknown[][] = [];
  let request: ((r: { pictureId: string; set: string; letter: Letter }) => void) | undefined;
  const source: MockupSource = {
    onMockups: (fn) => {
      fn(summary);
      return () => {};
    },
    fetchHtml: (...args) => {
      fetched.push(args);
      return page;
    },
    onPictureRequest: (fn) => {
      request = fn;
      return () => {
        request = undefined;
      };
    },
    answerPicture: (a) => answers.push(a),
    open: () => {},
    pick: () => {},
    point: () => {},
    keep: async () => ({ kept: true, path: '' }),
  };
  const ask = (pictureId: string) => request?.({ pictureId, set: 'login form', letter: 'A' });
  return { source, answers, fetched, ask, listening: () => request !== undefined };
}

/** The page the taker runs in, its body as the host, and a way to stand in for a frame's window. */
function page() {
  const win = new FakeWindow();
  const host = win.document.body;
  const frames = () => host.childNodes.filter((n) => n.nodeName === 'IFRAME');
  /** Gives the newest frame a window that records what it is posted; returns it and a way to post as it. */
  const frameWindow = () => {
    const frame = frames().at(-1)!;
    const posted: unknown[] = [];
    const fw = { postMessage: (m: unknown) => posted.push(m) };
    Object.assign(frame, { contentWindow: fw });
    const say = (data: unknown, source: unknown = fw) =>
      win.dispatchEvent(Object.assign(new FakeEvent('message'), { source, data }));
    return { frame, posted, say };
  };
  return { win, host, frames, frameWindow };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('PictureTaker', () => {
  it('PictureTaker answers each pictureId once and removes its frame, also when the frame never finishes', async () => {
    vi.useFakeTimers();
    const s = fakeSource();
    const p = page();
    const stop = new PictureTaker(s.source, p.host as unknown as HTMLElement).start();

    s.ask('p1');
    await vi.advanceTimersByTimeAsync(0);
    expect(s.fetched).toEqual([['login form', 'A', 7]]);
    const [frame] = p.frames();
    expect(frame.getAttribute('src')).toBe(MOCKUP_FRAME_PATH);
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.className).toBe(OFFSCREEN_CLASS);
    expect(frame.style.width).toBe('390px');
    const f = p.frameWindow();

    f.say({ type: 'ready' });
    expect(f.posted).toEqual([{ type: 'show', html: '<p>x</p>', width: 390 }]);
    f.say({ type: 'shown', height: 5000 });
    expect(frame.style.height).toBe('2000px');
    expect(f.posted.slice(1)).toEqual([
      { type: 'outline', id: 'p1' },
      { type: 'picture', id: 'p1', maxSide: 1024, maxHeight: 2000, maxChars: 700_000 },
    ]);
    // Another frame's window, a point, and an answer under another id are not taken.
    f.say({ type: 'outline', id: 'p1', text: 'forged' }, {});
    f.say({ type: 'pointed', tag: 'b', text: '', path: '' });
    f.say({ type: 'outline', id: 'p2', text: 'other' });
    f.say({ type: 'outline', id: 'p1', text: 'Page 390 × 2400 px' });
    expect(s.answers).toEqual([]);
    f.say({ type: 'picture', id: 'p1', png: 'iVBORw0KGgo=', width: 200, height: 1024 });
    expect(s.answers).toEqual([
      { pictureId: 'p1', outline: 'Page 390 × 2400 px', png: 'iVBORw0KGgo=', contentHeight: 5000 },
    ]);
    expect(p.frames()).toEqual([]);
    // A second answer from the frame, now gone, changes nothing.
    f.say({ type: 'picture', id: 'p1', png: 'AAAA' });
    expect(s.answers).toHaveLength(1);

    // A frame that never finishes: answered with NOT_FINISHED after the timeout, and removed.
    s.ask('p2');
    await vi.advanceTimersByTimeAsync(0);
    const g = p.frameWindow();
    g.say({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(PICTURE_TAKER_TIMEOUT_MS);
    expect(s.answers[1]).toEqual({ pictureId: 'p2', outline: '', error: NOT_FINISHED });
    expect(p.frames()).toEqual([]);
    await vi.advanceTimersByTimeAsync(PICTURE_TAKER_TIMEOUT_MS);
    expect(s.answers).toHaveLength(2);
    stop();
  });

  it("passes on the shell's error with the outline", async () => {
    const s = fakeSource();
    const p = page();
    const stop = new PictureTaker(s.source, p.host as unknown as HTMLElement).start();
    s.ask('p1');
    await settle();
    const f = p.frameWindow();
    f.say({ type: 'ready' });
    f.say({ type: 'shown', height: 300 });
    f.say({ type: 'picture', id: 'p1', error: REFUSED });
    f.say({ type: 'outline', id: 'p1', text: 'Page 390 × 300 px' });
    expect(s.answers).toEqual([{ pictureId: 'p1', outline: 'Page 390 × 300 px', error: REFUSED }]);
    stop();
  });

  it('a page that cannot be fetched is answered with why, and no frame is made', async () => {
    const s = fakeSource(Promise.reject(new Error('There is no set called x.')));
    const p = page();
    const stop = new PictureTaker(s.source, p.host as unknown as HTMLElement).start();
    s.ask('p1');
    await settle();
    expect(s.answers).toEqual([
      { pictureId: 'p1', outline: '', error: 'the pane could not fetch the page: There is no set called x.' },
    ]);
    expect(p.frames()).toEqual([]);
    stop();
  });

  it('stopping answers nothing (another pane or the engine decides), removes its frames and listens no more', async () => {
    const s = fakeSource();
    const p = page();
    const stop = new PictureTaker(s.source, p.host as unknown as HTMLElement).start();
    s.ask('p1');
    await settle();
    expect(p.frames()).toHaveLength(1);
    const f = p.frameWindow();
    stop();
    expect(p.frames()).toEqual([]);
    expect(s.listening()).toBe(false);
    // The frame's late answers find nobody listening.
    f.say({ type: 'outline', id: 'p1', text: 'Page 390 × 1 px' });
    f.say({ type: 'picture', id: 'p1', error: REFUSED });
    expect(s.answers).toEqual([]);
  });

  it('stopping while the page is being fetched makes no frame and answers nothing', async () => {
    let deliver: (page: { html: string; width: WidthName }) => void = () => {};
    const s = fakeSource(new Promise((r) => (deliver = r)));
    const p = page();
    const stop = new PictureTaker(s.source, p.host as unknown as HTMLElement).start();
    s.ask('p1');
    stop();
    deliver({ html: '<p>x</p>', width: 'phone' });
    await settle();
    expect(p.frames()).toEqual([]);
    expect(s.answers).toEqual([]);
  });
});

describe('draw helpers', () => {
  it('a SecurityError (Safari) is the plain "no picture" reason; others say what went wrong on one line', () => {
    expect(pictureError(Object.assign(new Error('The operation is insecure.'), { name: 'SecurityError' }))).toBe(
      'this browser does not let quail read the picture',
    );
    expect(pictureError(new Error('bad\nimage'))).toBe('the picture could not be drawn (bad image)');
    expect(pictureError(new Error('x'.repeat(1000))).length).toBeLessThanOrEqual(300);
  });

  it('svgOf puts the page in a foreignObject the size of the drawn part', () => {
    expect(svgOf('<html xmlns="http://www.w3.org/1999/xhtml"></html>', 390, 812)).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="812"><foreignObject width="100%" height="100%"><html xmlns="http://www.w3.org/1999/xhtml"></html></foreignObject></svg>',
    );
  });
});

describe('the shell answers outline and picture', () => {
  /** A shell whose parent records what it is sent, drawing with `draw`, and showing `fill`'s page, in `win`. */
  function shell(
    draw: Parameters<typeof startShell>[1],
    fill: (d: FakeDocument) => void,
    win: FakeWindow = new FakeWindow(),
  ) {
    const sent: unknown[] = [];
    const waiting: { match: (m: unknown) => boolean; resolve: () => void }[] = [];
    const parent = {
      postMessage: (m: unknown) => {
        sent.push(m);
        for (const w of waiting.filter((w) => w.match(m))) w.resolve();
      },
    };
    Object.assign(win, {
      parent,
      DOMParser: class {
        parseFromString() {
          const parsed = new FakeWindow().document;
          fill(parsed);
          return parsed;
        }
      },
      MutationObserver: class {
        observe() {}
      },
    });
    startShell(win as unknown as Window & typeof globalThis, draw);
    const from = (data: unknown) =>
      win.dispatchEvent(Object.assign(new FakeEvent('message'), { source: parent, data, isTrusted: true }));
    /**
     * Resolves once the shell has posted a message with these fields, at once if it has. Its answers come after
     * animation frames and a draw, so a test waits for the message, not for a time a loaded machine can overrun.
     */
    const posted = (fields: Record<string, unknown>) =>
      new Promise<void>((resolve) => {
        const match = (m: unknown) =>
          Object.entries(fields).every(([k, v]) => (m as Record<string, unknown> | null)?.[k] === v);
        if (sent.some(match)) resolve();
        else waiting.push({ match, resolve });
      });
    return { sent, from, posted, win, doc: win.document };
  }

  const button = (d: FakeDocument, text: string): FakeNode => {
    const b = d.createElement('button');
    b.appendChild(d.createTextNode(text));
    return b;
  };

  it('before show it answers neither; after, each under its id, the picture drawn at the shown width', async () => {
    const draws: unknown[][] = [];
    const draw = async (_doc: Document, width: number, height: number, maxChars: number) => {
      draws.push([width, height, maxChars]);
      return { png: 'iVBORw0KGgo=', width: 200, height: 100 };
    };
    const { sent, from, posted } = shell(draw, (d) => d.body.appendChild(button(d, 'Sign in')));
    from({ type: 'outline', id: 'early' });
    from({ type: 'picture', id: 'early', maxSide: 1024, maxHeight: 2000, maxChars: 700_000 });
    expect(sent).toEqual([{ type: 'ready' }]);

    from({ type: 'show', html: '<button>Sign in</button>', width: 390 });
    from({ type: 'outline', id: 'p1' });
    from({ type: 'picture', id: 'p1', maxSide: 1024, maxHeight: 2000, maxChars: 500_000 });
    await posted({ type: 'outline', id: 'p1' });
    await posted({ type: 'picture', id: 'p1' });
    // Answers to the early asks would have come first, on the same frames: there were none.
    expect(sent.filter((m) => (m as { id?: unknown }).id === 'early')).toEqual([]);
    expect(sent).toContainEqual({ type: 'outline', id: 'p1', text: 'Page 390 × 0 px\nbutton "Sign in"' });
    expect(sent).toContainEqual({ type: 'picture', id: 'p1', png: 'iVBORw0KGgo=', width: 200, height: 100 });
    expect(draws).toEqual([[390, 0, 500_000]]);
  });

  it('measures the page as it was shown, not after the pane sized the frame (whose viewport can be taller)', async () => {
    const draws: number[] = [];
    const draw = async (_doc: Document, _width: number, height: number) => {
      draws.push(height);
      return { error: REFUSED };
    };
    const { sent, from, posted, doc } = shell(draw, () => {});
    const root = doc.documentElement as unknown as { scrollHeight: number };
    Object.defineProperty(root, 'scrollHeight', { value: 300, writable: true, configurable: true });
    from({ type: 'show', html: '', width: 390 });
    await posted({ type: 'shown' });
    expect(sent).toContainEqual({ type: 'shown', height: 300 });
    // The pane gives the frame 300 px; Chromium has been seen to lay its viewport out at twice that.
    root.scrollHeight = 600;
    from({ type: 'outline', id: 'p1' });
    from({ type: 'picture', id: 'p1', maxSide: 1024, maxHeight: 2000, maxChars: 700_000 });
    await posted({ type: 'outline', id: 'p1' });
    await posted({ type: 'picture', id: 'p1' });
    expect(sent).toContainEqual({ type: 'outline', id: 'p1', text: 'Page 390 × 300 px' });
    expect(draws).toEqual([300]);
  });

  it('still measures and answers in a frame the browser is not drawing (a covered window), which gets no frames', async () => {
    const draw = async () => ({ png: 'iVBORw0KGgo=', width: 200, height: 100 });
    const win = new FakeWindow();
    win.requestAnimationFrame = () => 0;
    const { sent, from, posted } = shell(draw, (d) => d.body.appendChild(button(d, 'Sign in')), win);
    from({ type: 'show', html: '', width: 390 });
    await posted({ type: 'shown' });
    from({ type: 'outline', id: 'p1' });
    from({ type: 'picture', id: 'p1', maxSide: 1024, maxHeight: 2000, maxChars: 700_000 });
    await posted({ type: 'outline', id: 'p1' });
    await posted({ type: 'picture', id: 'p1' });
    expect(sent.filter((m) => (m as { type: string }).type === 'shown')).toHaveLength(1);
  });

  it('measures and answers for a page whose script replaces the timers and animation frames with its own', async () => {
    const draw = async () => ({ png: 'iVBORw0KGgo=', width: 200, height: 100 });
    const win = new FakeWindow();
    const broken = () => {
      throw new Error("the mockup's own");
    };
    // The page is parsed and put in place in one go, and its scripts run before anything else does.
    const { sent, from, posted } = shell(
      draw,
      (d) => {
        d.body.appendChild(button(d, 'Sign in'));
        Object.assign(win, { setTimeout: broken, clearTimeout: broken, requestAnimationFrame: broken });
      },
      win,
    );
    from({ type: 'show', html: '', width: 390 });
    await posted({ type: 'shown' });
    from({ type: 'outline', id: 'p1' });
    from({ type: 'picture', id: 'p1', maxSide: 1024, maxHeight: 2000, maxChars: 700_000 });
    await posted({ type: 'outline', id: 'p1' });
    await posted({ type: 'picture', id: 'p1' });
    expect(sent).toContainEqual(expect.objectContaining({ type: 'picture', id: 'p1', png: 'iVBORw0KGgo=' }));
  });

  it("a draw that fails is answered with the shell's error", async () => {
    const { sent, from, posted } = shell(
      async () => ({ error: REFUSED }),
      () => {},
    );
    from({ type: 'show', html: '', width: 1280 });
    from({ type: 'picture', id: 'p1', maxSide: 1024, maxHeight: 2000, maxChars: 700_000 });
    await posted({ type: 'picture', id: 'p1' });
    expect(sent).toContainEqual({ type: 'picture', id: 'p1', error: REFUSED });
  });
});
