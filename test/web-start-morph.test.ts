import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendWaitingFor, setDraft, takeDraft } from '../web/src/draft';
import { endMorph, HOLD_MS, type MorphDocument, morphPage, pageTurn, STEADY_HOLD_MS, settled } from '../web/src/morph';
import { ASTRYX, CSS, declared, decls, rulesOf } from './css';
import { installFakeWindow } from './fake-dom';

/*
 * Going from one page to another: the page glides into the next (a view transition, morph.ts) rather than cutting, and
 * a conversation started from home does not flash its welcome card while the first message is on its way.
 */
const win = installFakeWindow();
vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);
vi.stubGlobal(
  'MutationObserver',
  class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  },
);
vi.mock('@astryxdesign/core/Chat', async (original) => ({
  ...(await original<object>()),
  ChatLayout: (p: { composer: unknown; children: unknown; emptyState: unknown }) =>
    createElement('div', null, (p.children || p.emptyState) as never, p.composer as never),
  useChatLayoutContext: () => null,
}));
vi.mock('../web/src/views/Bird', () => ({ ChatCorner: () => null }));
vi.mock('../web/src/views/Brand', () => ({
  EmptyConversation: () => createElement('p', { className: 'welcome' }, 'welcome'),
}));

let createRoot: typeof import('react-dom/client').createRoot;
let Conversation: typeof import('../web/src/views/Conversation').Conversation;
let emptyConversation: typeof import('../web/src/store').emptyConversation;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ emptyConversation } = await import('../web/src/store'));
});
afterAll(() => vi.unstubAllGlobals());

/** A document whose view transitions run their update at once and finish when the test says, each on its own. */
function morphDoc(o: { transitions?: boolean; reduce?: boolean } = {}) {
  const dataset: Record<string, string | undefined> = {};
  const runs: { during?: string; updated: unknown; finish: () => void; skipped: boolean }[] = [];
  const doc: MorphDocument = {
    documentElement: { dataset },
    defaultView: { matchMedia: () => ({ matches: o.reduce ?? false }) },
    ...(o.transitions === false
      ? {}
      : {
          startViewTransition: (update: () => unknown) => {
            const during = dataset.morph;
            let finish = () => {};
            const finished = new Promise<void>((resolve) => (finish = resolve));
            const run = { during, updated: update(), finish, skipped: false };
            runs.push(run);
            const skipTransition = () => {
              run.skipped = true;
              finish();
            };
            return { ready: Promise.resolve(), finished, skipTransition };
          },
        }),
  };
  return { doc, dataset, runs };
}

/** Lets promises that are already resolved run what waits on them. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A page's content that comes when the test says, telling whoever waits for it. */
function pageContent(there = false) {
  const listeners = new Set<() => void>();
  let has = there;
  return {
    listeners,
    here: () => has,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    comes: () => {
      has = true;
      for (const fn of [...listeners]) fn();
    },
  };
}

describe('morphPage', () => {
  it('changes the page inside a view transition marked on the root, and clears the mark when it ends', async () => {
    const m = morphDoc();
    const update = vi.fn();
    void morphPage('page', update, undefined, m.doc);
    expect(update).toHaveBeenCalledOnce();
    expect(m.runs[0].during).toBe('page');
    m.runs[0].finish();
    await tick();
    expect(m.dataset.morph).toBeUndefined();
  });

  it('keeps the mark for a second page change when the one it cut short ends', async () => {
    const m = morphDoc();
    void morphPage('page', () => {}, undefined, m.doc);
    void morphPage('page', () => {}, undefined, m.doc);
    m.runs[0].finish();
    await tick();
    expect(m.dataset.morph).toBeDefined();
    m.runs[1].finish();
    await tick();
    expect(m.dataset.morph).toBeUndefined();
  });

  it('holds the old page until the new one has its content', async () => {
    const m = morphDoc();
    const content = pageContent();
    // Looked for only once the page is drawn: drawing it is what attaches a conversation.
    void morphPage('page', () => expect(content.listeners.size).toBe(0), content, m.doc);
    expect(content.listeners.size).toBe(1);
    let held = true;
    void Promise.resolve(m.runs[0].updated).then(() => (held = false));
    await tick();
    expect(held).toBe(true);
    content.comes();
    await tick();
    expect(held).toBe(false);
  });

  it('resolves once the page has changed, not once it has stopped moving', async () => {
    const m = morphDoc();
    let change: () => unknown = () => {};
    m.doc.startViewTransition = (update) => {
      change = update;
      return { ready: Promise.resolve(), finished: new Promise(() => {}), skipTransition: () => {} };
    };
    let changed = false;
    void morphPage('page', () => {}, pageContent(), m.doc).then(() => (changed = true));
    await tick();
    expect(changed).toBe(false);
    change();
    await tick();
    expect(changed).toBe(true);
  });

  it('says nothing of a transition the browser skipped', async () => {
    const m = morphDoc();
    const skipped = Promise.reject(new Error('skipped'));
    const caught = vi.spyOn(skipped, 'catch');
    m.doc.startViewTransition = (update) => {
      update();
      return { ready: skipped, finished: Promise.resolve(), skipTransition: () => {} };
    };
    void morphPage('page', () => {}, undefined, m.doc);
    expect(caught).toHaveBeenCalledOnce();
    await tick();
    expect(m.dataset.morph).toBeUndefined();
  });

  it.each([
    ['where there are no view transitions', { transitions: false }],
    ['under Reduce Motion', { reduce: true }],
  ])('just changes the page %s', (_where, o) => {
    const m = morphDoc(o);
    const update = vi.fn();
    void morphPage('page', update, undefined, m.doc);
    expect(update).toHaveBeenCalledOnce();
    expect(m.runs).toEqual([]);
    expect(m.dataset.morph).toBeUndefined();
  });
});

describe('morphPage from one conversation to another', () => {
  it('changes the page at once, with no transition, when the conversation is in memory', () => {
    const m = morphDoc();
    const update = vi.fn();
    void morphPage('conversation', update, pageContent(true), m.doc);
    expect(update).toHaveBeenCalledOnce();
    expect(m.runs).toEqual([]);
    expect(m.dataset.morph).toBeUndefined();
  });

  it('still glides from home into a conversation in memory', () => {
    const m = morphDoc();
    void morphPage('composer', () => {}, pageContent(true), m.doc);
    expect(m.runs[0].during).toBe('composer');
  });

  it('holds the old page for one on its way, for less long than the other pages do', async () => {
    vi.useFakeTimers();
    try {
      const m = morphDoc();
      const content = pageContent();
      void morphPage('conversation', () => {}, content, m.doc);
      expect(m.runs[0].during).toBe('conversation');
      const released = vi.fn();
      void Promise.resolve(m.runs[0].updated).then(released);
      await vi.advanceTimersByTimeAsync(HOLD_MS.conversation - 1);
      expect(released).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(released).toHaveBeenCalledOnce();
      expect(HOLD_MS.conversation).toBe(150);
      expect(HOLD_MS.composer).toBe(250);
      expect(HOLD_MS.page).toBe(250);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends the transition a move without one overtakes, and clears its mark at once', async () => {
    const m = morphDoc();
    const shown: string[] = [];
    void morphPage('conversation', () => shown.push('b'), pageContent(), m.doc);
    void morphPage('conversation', () => shown.push('c'), pageContent(true), m.doc);
    expect(m.runs[0].skipped).toBe(true);
    expect(m.dataset.morph).toBeUndefined();
    await tick();
    expect(shown).toEqual(['b', 'c']);
    expect(m.dataset.morph).toBeUndefined();
  });

  it.each([
    ['in memory', true],
    ['on its way', false],
  ])('ends on the last one pressed, %s, when the browser gets to an earlier change late', async (_where, there) => {
    const m = morphDoc();
    const late: (() => unknown)[] = [];
    m.doc.startViewTransition = (update) => {
      late.push(update);
      return { ready: Promise.resolve(), finished: Promise.resolve(), skipTransition: () => {} };
    };
    const shown: string[] = [];
    const moves = [
      morphPage('conversation', () => shown.push('b'), pageContent(), m.doc),
      morphPage('conversation', () => shown.push('c'), pageContent(), m.doc),
      morphPage('conversation', () => shown.push('d'), pageContent(there), m.doc),
    ];
    for (const update of late) void update();
    // The overtaken pages are still drawn, before the last one: drawing one sends the message home may have handed it.
    await Promise.all(moves);
    expect(shown).toEqual(['b', 'c', 'd']);
    expect(m.dataset.morph).toBeUndefined();
  });
});

describe('a press on another conversation while the page is still held for the last one', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** Moves to `name`, whose content comes when the test says, noting it in `shown` as it is drawn. */
  function press(m: ReturnType<typeof morphDoc>, shown: string[], name: string) {
    const content = pageContent();
    void morphPage('conversation', () => shown.push(name), content, m.doc);
    return content;
  }

  /** Whether the browser still shows its picture of the old page in transition `run`. */
  function holding(m: ReturnType<typeof morphDoc>, run = 0) {
    const state = { held: true };
    void Promise.resolve(m.runs[run].updated).then(() => (state.held = false));
    return state;
  }

  it('is drawn behind the same picture, so the empty page it overtakes never shows', async () => {
    const m = morphDoc();
    const shown: string[] = [];
    press(m, shown, 'c');
    const hold = holding(m);
    await vi.advanceTimersByTimeAsync(40);
    const d = press(m, shown, 'd');
    expect(shown).toEqual(['c', 'd']);
    expect(m.runs).toHaveLength(1);
    expect(m.runs[0].skipped).toBe(false);
    // Its wait starts over: the first one would have ended by now.
    await vi.advanceTimersByTimeAsync(HOLD_MS.conversation - 10);
    expect(hold.held).toBe(true);
    d.comes();
    await vi.advanceTimersByTimeAsync(0);
    expect(hold.held).toBe(false);
    m.runs[0].finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(m.dataset.morph).toBeUndefined();
  });

  it('is not let go by the content of the one it overtook', async () => {
    const m = morphDoc();
    const c = press(m, [], 'c');
    const hold = holding(m);
    press(m, [], 'd');
    c.comes();
    await vi.advanceTimersByTimeAsync(0);
    expect(hold.held).toBe(true);
  });

  it('never holds the first page for longer than the limit, however steady the presses', async () => {
    const m = morphDoc();
    press(m, [], '0');
    const hold = holding(m);
    for (let at = 50; at < STEADY_HOLD_MS; at += 50) {
      await vi.advanceTimersByTimeAsync(50);
      press(m, [], String(at));
    }
    await vi.advanceTimersByTimeAsync(49);
    expect(hold.held).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(hold.held).toBe(false);
    expect(m.runs).toHaveLength(1);
    // The next one gets a transition of its own.
    press(m, [], 'next');
    expect(m.runs).toHaveLength(2);
  });

  it('waits for the browser to have its picture before it is drawn, and is drawn last', async () => {
    const m = morphDoc();
    let start: () => unknown = () => {};
    m.doc.startViewTransition = (update) => {
      start = update;
      return { ready: Promise.resolve(), finished: new Promise(() => {}), skipTransition: () => {} };
    };
    const shown: string[] = [];
    press(m, shown, 'c');
    press(m, shown, 'd');
    expect(shown).toEqual([]);
    void start();
    expect(shown).toEqual(['c', 'd']);
  });

  it('ends the hold at once when it is in memory, or when it goes to a page of another kind', () => {
    const m = morphDoc();
    const shown: string[] = [];
    press(m, shown, 'c');
    void morphPage('conversation', () => shown.push('b'), pageContent(true), m.doc);
    expect(shown).toEqual(['c', 'b']);
    expect(m.runs[0].skipped).toBe(true);
    press(m, shown, 'c');
    void morphPage('composer', () => shown.push('home'), undefined, m.doc);
    expect(m.runs.map((run) => run.during)).toEqual(['conversation', 'conversation', 'composer']);
    expect(shown.at(-1)).toBe('home');
  });
});

describe('endMorph', () => {
  it('draws a page the browser had not got to, then ends its transition', () => {
    const m = morphDoc();
    const skip = vi.fn();
    m.doc.startViewTransition = () => ({
      ready: Promise.resolve(),
      finished: new Promise(() => {}),
      skipTransition: skip,
    });
    const update = vi.fn();
    void morphPage('page', update, undefined, m.doc);
    endMorph(m.doc);
    expect(update).toHaveBeenCalledOnce();
    expect(skip).toHaveBeenCalledOnce();
    expect(m.dataset.morph).toBeUndefined();
  });

  it('does nothing when no page is turning', () => {
    const m = morphDoc();
    expect(() => endMorph(m.doc)).not.toThrow();
  });
});

describe('pageTurn', () => {
  const chat = { page: 'conversation', id: 'a' } as const;

  it('carries the composer between home and a conversation, either way', () => {
    expect(pageTurn({ page: 'home' }, chat)).toBe('composer');
    expect(pageTurn(chat, { page: 'home' })).toBe('composer');
  });

  it('has a move of its own from one conversation to another', () => {
    expect(pageTurn(chat, { page: 'conversation', id: 'b' })).toBe('conversation');
  });

  it('fades the whole page where only one of the two has a composer, or neither', () => {
    expect(pageTurn(chat, { page: 'settings' })).toBe('page');
    expect(pageTurn({ page: 'settings' }, { page: 'home' })).toBe('page');
    expect(pageTurn({ page: 'settings' }, { page: 'memory' })).toBe('page');
  });

  it('does not move on the same page, a search that changed included', () => {
    expect(pageTurn({ page: 'home' }, { page: 'home' })).toBeUndefined();
    expect(pageTurn({ page: 'sessions', q: 'a' }, { page: 'sessions', q: 'ab' })).toBeUndefined();
  });

  it('does not move when the browser already showed the move (a swipe back)', () => {
    expect(pageTurn(chat, { page: 'home' }, { hasUAVisualTransition: true })).toBeUndefined();
  });
});

describe('settled', () => {
  /** Something that changes, telling whoever listens. */
  function source() {
    const listeners = new Set<() => void>();
    return {
      listeners,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      tell: () => {
        for (const fn of [...listeners]) fn();
      },
    };
  }

  it('waits for the content, then stops listening', async () => {
    const s = source();
    let here = false;
    let done = false;
    void settled(() => here, s.subscribe, 10_000).then(() => (done = true));
    s.tell();
    await tick();
    expect(done).toBe(false);
    here = true;
    s.tell();
    await tick();
    expect(done).toBe(true);
    expect(s.listeners.size).toBe(0);
  });

  it('does not wait for what is already there', async () => {
    const s = source();
    await settled(() => true, s.subscribe, 10_000);
    expect(s.listeners.size).toBe(0);
  });

  it('gives up at the limit, so a slow engine never holds the page', async () => {
    const s = source();
    await settled(() => false, s.subscribe, 1);
    expect(s.listeners.size).toBe(0);
  });
});

describe('the page morph in the stylesheet', () => {
  /** What the sheet declares on one of the transition's pictures, outside Reduce Motion. */
  function picture(pseudo: string): Record<string, string> {
    const found = rulesOf(CSS).filter((r) => r.at.length === 0 && r.selectors.some((x) => x.endsWith(`::${pseudo}`)));
    return Object.assign({}, ...found.map((r) => Object.fromEntries(decls(r.body))));
  }

  it.each(['quail-page', 'quail-composer'])('cross-fades %s with no gap between the two pictures', (name) => {
    const [out, into] = [picture(`view-transition-old(${name})`), picture(`view-transition-new(${name})`)];
    // One fades by exactly what the other gains (same length, curve and start), and the two add up (plus-lighter), so
    // the page never dims or blinks empty between them.
    expect(into.animation).toBe(out.animation?.replace('quail-morph-out', 'quail-morph-in'));
    expect(out.animation).toContain('quail-morph-out');
    expect(out['mix-blend-mode']).toBe('plus-lighter');
    expect(into['mix-blend-mode']).toBe('plus-lighter');
  });

  it('fades one conversation into another in about 100 ms, the composer in its place within the page', () => {
    const root = ':root[data-morph="conversation"]';
    expect(declared(root, '--quail-morph-fade')).toBe('var(--quail-morph-quick)');
    // The page's group too: left at the browser's 250 ms it keeps the pictures, which take the page's clicks, that long.
    expect(declared(`${root}::view-transition-group(quail-page)`, 'animation-duration')).toBe(
      'var(--quail-morph-quick)',
    );
    expect(declared('[data-astryx-theme]', '--quail-morph-quick', ASTRYX)).toBe('100ms');
    expect(declared('[data-astryx-theme]', '--quail-morph-fade', ASTRYX)).toBe('280ms');
    expect(declared(`${root} .dock .composer`, 'view-transition-name')).toBeUndefined();
  });

  it('leaves the rest of the window out, so the sidebar takes clicks and the app paints its glass once', () => {
    expect(declared(':root[data-morph]', 'view-transition-name')).toBe('none');
  });

  it('backs the moving composer with the page, so what it passes over does not show through its glass', () => {
    expect(picture('view-transition-group(quail-composer)')['background-color']).toBe('var(--quail-chat-fill)');
    // Inside the pair it would add to the two pictures (plus-lighter), and the light theme's composer turned white.
    expect(picture('view-transition-image-pair(quail-composer)')['background-color']).toBeUndefined();
  });

  it('lets a click through to the sidebar while it plays', () => {
    expect(picture('view-transition')['pointer-events']).toBe('none');
  });
});

describe('sendWaitingFor', () => {
  it('is true only for the conversation home left a message to send, and does not take it', () => {
    setDraft('hello', 'a', { send: true });
    expect(sendWaitingFor('a')).toBe(true);
    expect(sendWaitingFor('b')).toBe(false);
    expect(sendWaitingFor('a')).toBe(true);
    takeDraft('a');
    expect(sendWaitingFor('a')).toBe(false);
    setDraft('fill me', 'a');
    expect(sendWaitingFor('a')).toBe(false);
    takeDraft('a');
  });
});

describe('a conversation opened from home', () => {
  async function open(sessionId: string, submit: () => Promise<unknown>) {
    const connection = {
      onEvent: () => () => {},
      onState: (fn: (s: string) => void) => {
        fn('ready');
        return () => {};
      },
      offers: () => false,
      capabilities: [],
      request: async (method: string) => (method === 'turn.submit' ? submit() : {}),
    } as never;
    const state = { ...emptyConversation(), caughtUp: true };
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as never;
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(Conversation, { connection, conversations, sessionId })));
    return { welcome: () => container.querySelector('.welcome'), unmount: () => act(async () => root.unmount()) };
  }

  it('does not show its welcome while its first message is on the way', async () => {
    setDraft('what is in this folder?', 'quiet', { send: true });
    const page = await open('quiet', () => new Promise(() => {}));
    expect(page.welcome()).toBeNull();
    await page.unmount();
  });

  it('shows its welcome again when the first message fails to send', async () => {
    setDraft('what is in this folder?', 'failed', { send: true });
    const page = await open('failed', async () => {
      throw new Error('The engine is not answering.');
    });
    expect(page.welcome()).not.toBeNull();
    await page.unmount();
  });

  it('shows its welcome when nothing was handed over', async () => {
    const page = await open('plain', async () => ({}));
    expect(page.welcome()).not.toBeNull();
    await page.unmount();
  });
});
