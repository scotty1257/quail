import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sendWaitingFor, setDraft, takeDraft } from '../web/src/draft';
import { type MorphDocument, morphPage, pageTurn, settled } from '../web/src/morph';
import { CSS, declared, decls, rulesOf } from './css';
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
  const runs: { during?: string; updated: unknown; finish: () => void }[] = [];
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
            runs.push({ during, updated: update(), finish });
            return { ready: Promise.resolve(), finished };
          },
        }),
  };
  return { doc, dataset, runs };
}

/** Lets promises that are already resolved run what waits on them. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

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
    let ready = () => {};
    const drawn: string[] = [];
    void morphPage(
      'page',
      () => drawn.push('page'),
      () => {
        drawn.push('asked');
        return new Promise<void>((resolve) => (ready = resolve));
      },
      m.doc,
    );
    // Asked only once the page is drawn: drawing it is what attaches a conversation.
    expect(drawn).toEqual(['page', 'asked']);
    let held = true;
    void Promise.resolve(m.runs[0].updated).then(() => (held = false));
    await tick();
    expect(held).toBe(true);
    ready();
    await tick();
    expect(held).toBe(false);
  });

  it('resolves once the page has changed, not once it has stopped moving', async () => {
    const m = morphDoc();
    let change: () => unknown = () => {};
    m.doc.startViewTransition = (update) => {
      change = update;
      return { ready: Promise.resolve(), finished: new Promise(() => {}) };
    };
    let changed = false;
    void morphPage(
      'page',
      () => {},
      () => new Promise(() => {}),
      m.doc,
    ).then(() => (changed = true));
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
      return { ready: skipped, finished: Promise.resolve() };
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

describe('pageTurn', () => {
  const chat = { page: 'conversation', id: 'a' } as const;

  it('carries the composer between home and a conversation, either way, and between two conversations', () => {
    expect(pageTurn({ page: 'home' }, chat)).toBe('composer');
    expect(pageTurn(chat, { page: 'home' })).toBe('composer');
    expect(pageTurn(chat, { page: 'conversation', id: 'b' })).toBe('composer');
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
