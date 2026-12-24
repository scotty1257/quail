import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { vi } from 'vitest';
import { FakeEvent, type FakeNode, type FakeWindow, installFakeWindow } from './fake-dom';

/*
 * A page running on the fake document, for tests that use it as someone at a keyboard does: press a control by its
 * name, press a key where the focus is, and read where the focus went. Call it before importing any component, and
 * vi.unstubAllGlobals() when the file is done.
 */

/** An observer that sees nothing: the fake document lays nothing out. */
class IdleObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

export interface MountedPage {
  win: FakeWindow;
  /** Draws `node` in the page, or draws it again when it is already there. */
  show: (node: ReactNode) => Promise<void>;
  close: () => Promise<void>;
  /** The controls with this name, in the page's order. */
  controls: (name: string) => FakeNode[];
  /** Focuses the control with this name (the `nth`, from 0) and presses it, as Enter on it does. */
  press: (name: string, nth?: number) => Promise<void>;
  /** Presses a key where the focus is; `repeat` for one the browser sends while it is held down. */
  key: (key: string, repeat?: boolean) => Promise<FakeEvent>;
  /** Submits the form the focus is in, as Enter in a field or a press of its button does. */
  submit: () => Promise<void>;
  /** The focused control's words or label, with its place when others share it ("Edit #2"), or 'nothing' when none has it. */
  focused: () => string;
  text: () => string;
}

/** An element's words, without what a screen reader skips (a key's hint inside a button). */
function words(node: FakeNode): string {
  if (node.getAttribute('aria-hidden') === 'true') return '';
  return node.nodeValue ?? node.childNodes.map(words).join('');
}

/** The names a control answers to: its label, the label tied to it, and the words on it. */
function namesOf(win: FakeWindow, node: FakeNode): string[] {
  const id = node.getAttribute('id');
  const label = id && win.document.querySelectorAll('label').find((l) => l.getAttribute('for') === id);
  return [words(node), label ? words(label) : '', node.getAttribute('aria-label') ?? ''].filter(Boolean);
}

/** Installs the fake page. */
export function fakePage(): MountedPage {
  const win = installFakeWindow();
  vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
  vi.stubGlobal('ResizeObserver', IdleObserver);
  vi.stubGlobal('MutationObserver', IdleObserver);
  vi.stubGlobal('IntersectionObserver', IdleObserver);
  let root: Root | undefined;
  let container: FakeNode | undefined;
  /** Runs `step`, then lets it settle: a request answered on a later tick, the reload after it, and their renders. */
  const settled = async (step: () => void) => {
    await act(async () => step());
    for (let tick = 0; tick < 4; tick++) {
      await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    }
  };
  const active = () => win.document.activeElement ?? win.document.body;
  const controls = (name: string) =>
    win.document.querySelectorAll('button, a, input, textarea').filter((n) => namesOf(win, n).includes(name));
  return {
    win,
    controls,
    async show(node) {
      if (!container) {
        const { createRoot } = await import('react-dom/client');
        container = win.document.createElement('div');
        win.document.body.appendChild(container);
        root = createRoot(container as unknown as Element);
      }
      await settled(() => root?.render(node));
    },
    async close() {
      await act(async () => root?.unmount());
      if (container) win.document.body.removeChild(container);
      root = undefined;
      container = undefined;
    },
    async press(name, nth = 0) {
      const control = controls(name)[nth];
      if (!control) throw new Error(`no control named ${name}`);
      const timeStamp = await win.read(); // a card takes no click from before it could be read
      await settled(() => {
        control.focus();
        control.dispatchEvent(new FakeEvent('click', { timeStamp }));
      });
    },
    async key(key, repeat = false) {
      const event = new FakeEvent('keydown', { key, repeat, timeStamp: await win.read() });
      await settled(() => void active().dispatchEvent(event));
      return event;
    },
    async submit() {
      const form = active().closest('form');
      if (!form) throw new Error('the focus is in no form');
      await settled(() => void form.dispatchEvent(new FakeEvent('submit')));
    },
    focused() {
      if (active() === win.document.body) return 'nothing';
      const name = namesOf(win, active())[0] ?? '';
      const same = controls(name);
      return same.length > 1 ? `${name} #${same.indexOf(active()) + 1}` : name;
    },
    text: () => container?.textContent ?? '',
  };
}
