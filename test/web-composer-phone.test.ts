import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StatusLine } from '../web/src/store';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * A conversation's composer under a finger, in a running page: React's client renderer on a fake document. Astryx's
 * composer focuses its message box on a press anywhere in the box that is not a control, which on a phone raises the
 * keyboard; the status line's pictures and the context ring are not controls, and a tap on one opens its tooltip.
 */

const win = installFakeWindow();
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
/** The visual viewport trackViewport reads: a 390×844 phone at rest. */
const view = {
  height: 844,
  scale: 1,
  offsetTop: 0,
  listeners: new Set<() => void>(),
  addEventListener(_: string, fn: () => void) {
    this.listeners.add(fn);
  },
  removeEventListener(_: string, fn: () => void) {
    this.listeners.delete(fn);
  },
};
Object.assign(win, { innerHeight: 844, visualViewport: view });
// trackViewport marks the page; the fake's elements have no toggleAttribute of their own.
Object.assign(win.document.documentElement, {
  toggleAttribute(this: FakeNode, name: string, on: boolean) {
    if (on) this.setAttribute(name, '');
    else this.removeAttribute(name);
  },
});

let createRoot: typeof import('react-dom/client').createRoot;
let Composer: typeof import('../web/src/views/Composer').Composer;
let StatusBar: typeof import('../web/src/views/StatusBar').StatusBar;
let ContextMeter: typeof import('../web/src/views/ContextMeter').ContextMeter;
let trackViewport: typeof import('../web/src/viewport').trackViewport;
const mounted: { root: Root; node: FakeNode }[] = [];
const stops: (() => void)[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Composer } = await import('../web/src/views/Composer'));
  ({ StatusBar } = await import('../web/src/views/StatusBar'));
  ({ ContextMeter } = await import('../web/src/views/ContextMeter'));
  ({ trackViewport } = await import('../web/src/viewport'));
});

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  win.matching.clear();
  win.document.activeElement = win.document.body;
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const status: StatusLine = {
  mode: 'code',
  model: 'ornith-1.5-35b-a3b',
  auto: false,
  planMode: false,
  busy: false,
  think: 'low',
  thinkLevels: ['off', 'low', 'medium', 'high'],
};

/**
 * A conversation's composer with its status line and context ring, as Conversation docks it, or the box alone
 * (`bare`): Astryx's switches read a finger's styles from the page, which the fake has none of.
 */
async function composer(props: { busy?: boolean; approvalWaiting?: boolean; bare?: boolean } = {}) {
  const { bare, ...given } = props;
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  await act(async () =>
    root.render(
      createElement(Composer, {
        connection: { request: async () => ({}) } as never,
        sessionId: 's1',
        onError: () => {},
        ...given,
        ...(bare
          ? {}
          : {
              beforeSend: createElement(ContextMeter, { used: 46_000, limit: 131_072, compactAt: 95_846 }),
              footer: createElement(StatusBar, {
                status: { ...status, busy: given.busy ?? false },
                modelButton: { current: null },
                onPickThink: () => {},
                onToggleAuto: () => {},
                onTogglePlan: () => {},
              }),
            }),
      }),
    ),
  );
  const box = node.querySelector('textarea');
  const find = (selector: string) => {
    const found = node.querySelector(selector);
    if (!found) throw new Error(`no ${selector}`);
    return found;
  };
  if (!box) throw new Error('no message box');
  const tap = (target: FakeNode) =>
    act(async () => {
      target.dispatchEvent(new FakeEvent('click'));
    });
  return { node, box, find, tap };
}

describe('a tap on the composer', () => {
  it('on its empty room gives the message box the focus, as Astryx does', async () => {
    const c = await composer();
    await c.tap(c.find('.composer-row'));
    expect(win.document.activeElement).toBe(c.box);
  });

  it('on the mode icon leaves the box alone, so the phone keeps its keyboard down for the tooltip', async () => {
    const c = await composer();
    await c.tap(c.find('.mode-icon'));
    expect(win.document.activeElement).not.toBe(c.box);
    // On the picture inside it, too: the press is the icon's wherever on it the finger lands.
    await c.tap(c.find('.mode-icon').querySelector('svg') as FakeNode);
    expect(win.document.activeElement).not.toBe(c.box);
  });

  it('on the context ring leaves the box alone, so its tooltip shows the count over a page with no keyboard', async () => {
    const c = await composer();
    await c.tap(c.find('.context-meter'));
    expect(win.document.activeElement).not.toBe(c.box);
  });
});

describe('the folded composer', () => {
  /** The phone's keyboard comes up: the visual viewport is 420px of the layout's 844. */
  const keyboardUp = () =>
    act(async () => {
      view.height = 420;
      for (const fn of view.listeners) fn();
    });

  it('says one short sentence while the keyboard is up, and the whole hint again once it goes down', async () => {
    win.matching.add('(pointer: coarse)');
    view.height = 844;
    stops.push(trackViewport());
    const c = await composer({ busy: true, approvalWaiting: true, bare: true });
    expect(c.box.getAttribute('placeholder')).toBe('Answer the card above, or type to queue a message.');
    await keyboardUp();
    expect(win.document.documentElement.hasAttribute('data-keyboard-up')).toBe(true);
    expect(c.box.getAttribute('placeholder')).toBe('Answer the card.');
    await act(async () => {
      view.height = 844;
      for (const fn of view.listeners) fn();
    });
    expect(c.box.getAttribute('placeholder')).toBe('Answer the card above, or type to queue a message.');
  });

  it('says Quail is working, and no more, while a turn runs with the keyboard up', async () => {
    win.matching.add('(pointer: coarse)');
    view.height = 844;
    stops.push(trackViewport());
    const c = await composer({ busy: true, bare: true });
    await keyboardUp();
    expect(c.box.getAttribute('placeholder')).toBe('Quail is working.');
  });
});
