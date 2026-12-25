import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent, FakeNode, installFakeWindow } from './fake-dom';

/*
 * The composer's menu in a running page: React's client renderer on a fake document, with an engine whose answers the
 * test gives. The menu floats over the page, so it must close when the message box loses the focus, come back with
 * it, never open late over a page the owner has moved on to, and keep the box naming the row the arrows are on.
 */

const win = installFakeWindow();

/** What the composer watches while its menu is open: the boxes whose size it follows, and the visible window's events. */
const watched = { boxes: new Set<unknown>(), view: new Set<string>() };
vi.stubGlobal(
  'ResizeObserver',
  class {
    seen: unknown[] = [];
    observe(box: unknown) {
      this.seen.push(box);
      watched.boxes.add(box);
    }
    disconnect() {
      for (const box of this.seen) watched.boxes.delete(box);
    }
  },
);
Object.assign(win, {
  innerHeight: 800,
  visualViewport: {
    offsetTop: 0,
    height: 800,
    addEventListener: (type: string) => watched.view.add(type),
    removeEventListener: (type: string) => watched.view.delete(type),
  },
});

let createRoot: typeof import('react-dom/client').createRoot;
let Composer: typeof import('../web/src/views/Composer').Composer;
const mounted: { root: Root; nodes: FakeNode[] }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Composer } = await import('../web/src/views/Composer'));
});

afterEach(async () => {
  for (const { root, nodes } of mounted.splice(0)) {
    await act(async () => root.unmount());
    for (const node of nodes) node.parentNode?.removeChild(node);
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const COMMANDS = [
  { name: '/help', aliases: [], help: 'show commands and shortcuts' },
  { name: '/code', aliases: [], help: 'switch this conversation to code mode' },
  { name: '/model', aliases: [], help: 'switch model' },
];
/** Your own commands, one that is ready to run and one that needs words. */
const OWN = [
  { name: '/ship', help: 'Ship it.', source: 'command', needsWords: false },
  { name: '/fix', help: 'Fix an issue.', source: 'command', needsWords: true },
];
const RENAME = { name: '/rename', aliases: [], help: 'name this session: /rename <title>' };

/**
 * A conversation's composer on the page, beside a button the focus can go to. `files` answers each path search: by
 * default at once, or later when the test settles it.
 */
async function page({
  files,
  commands = COMMANDS,
  own = [],
}: {
  files?: () => Promise<Record<string, unknown>>;
  commands?: typeof COMMANDS;
  own?: typeof OWN;
} = {}) {
  const sent: string[] = [];
  const request = async (method: string, params?: { line?: string; text?: string }) => {
    if (method === 'command.invoke') sent.push(params?.line ?? '');
    if (method === 'turn.submit') sent.push(params?.text ?? '');
    if (method === 'command.list') return { commands, own };
    if (method === 'files.complete') return files ? files() : { paths: ['src/', 'README.md'] };
    return {};
  };
  const container = win.document.createElement('div');
  const elsewhere = win.document.createElement('button');
  win.document.body.appendChild(container);
  win.document.body.appendChild(elsewhere);
  const root = createRoot(container as unknown as Element);
  mounted.push({ root, nodes: [container, elsewhere] });
  await act(async () =>
    root.render(createElement(Composer, { connection: { request } as never, sessionId: 's1', onError: () => {} })),
  );
  const box = container.querySelector('textarea');
  if (!box) throw new Error('no message box');
  const fire = (node: FakeNode, type: string, init: ConstructorParameters<typeof FakeEvent>[1] = {}) =>
    act(async () => {
      node.dispatchEvent(new FakeEvent(type, init));
    });
  return {
    box,
    /** The commands and messages the composer sent. */
    sent,
    elsewhere,
    options: () => container.querySelectorAll('[role="option"]'),
    listbox: () => container.querySelector('[role="listbox"]'),
    focus: (node: FakeNode) => act(async () => node.focus()),
    /** Types `text` into the box with the caret at its end, as the owner would. */
    type: async (text: string) => {
      Object.assign(box, { value: text, selectionStart: text.length, selectionEnd: text.length });
      await fire(box, 'input');
    },
    key: (key: string) => fire(box, 'keydown', { key }),
    /** Presses a key in the box and says whether the page took it from the browser. */
    pressed: async (init: ConstructorParameters<typeof FakeEvent>[1]) => {
      const press = new FakeEvent('keydown', init);
      await act(async () => {
        box.dispatchEvent(press);
      });
      return press.defaultPrevented;
    },
  };
}

describe("the composer's menu in the page", () => {
  it('opens on / and names the highlighted row from the box, following the arrows', async () => {
    const p = await page();
    await p.focus(p.box);
    await p.type('/');
    const listbox = p.listbox();
    expect(listbox).not.toBeNull();
    expect(p.box.getAttribute('aria-controls')).toBe(listbox?.getAttribute('id'));
    const highlighted = () => p.options().find((o) => o.getAttribute('aria-selected') === 'true');
    expect(p.box.getAttribute('aria-activedescendant')).toBe(highlighted()?.getAttribute('id'));
    expect(highlighted()).toBe(p.options()[0]);
    await p.key('ArrowDown');
    expect(highlighted()).toBe(p.options()[1]);
    expect(p.box.getAttribute('aria-activedescendant')).toBe(p.options()[1].getAttribute('id'));
    await p.key('Escape');
    expect(p.listbox()).toBeNull();
    expect(p.box.hasAttribute('aria-activedescendant')).toBe(false);
    expect(p.box.hasAttribute('aria-controls')).toBe(false);
  });

  it('sends a command typed in full with one Enter', async () => {
    const p = await page();
    await p.focus(p.box);
    await p.type('/model');
    expect(p.listbox()).not.toBeNull();
    await p.key('Enter');
    expect(p.sent).toEqual(['/model']);
    expect(p.listbox()).toBeNull();
  });

  it('does not send it with the Enter that ends a composition in Safari, which has only the key code to tell it by', async () => {
    const p = await page();
    await p.focus(p.box);
    await p.type('/model');
    await p.pressed({ key: 'Enter', keyCode: 229 } as never);
    expect(p.sent).toEqual([]);
    expect(p.listbox()).not.toBeNull();
  });

  it('puts the highlighted command in the box when more has to be typed, or another row is highlighted', async () => {
    const p = await page({ commands: [...COMMANDS, RENAME] });
    await p.focus(p.box);
    await p.type('/mod');
    await p.key('Enter');
    expect((p.box as FakeNode & { value: string }).value).toBe('/model ');
    await p.type('/rename');
    await p.key('Enter');
    expect((p.box as FakeNode & { value: string }).value).toBe('/rename ');
    expect(p.sent).toEqual([]);
  });

  it('sends one of your own with one Enter when it needs no words, and waits for them when it does', async () => {
    const p = await page({ own: OWN });
    await p.focus(p.box);
    await p.type('/fix');
    await p.key('Enter');
    expect((p.box as FakeNode & { value: string }).value).toBe('/fix ');
    expect(p.sent).toEqual([]);
    await p.type('/ship');
    await p.key('Enter');
    expect(p.sent).toEqual(['/ship']);
  });

  it('runs no command on a held Enter, typed in full or completed from the list by the same press', async () => {
    const p = await page({ own: OWN });
    await p.focus(p.box);
    await p.type('/ship');
    expect(await p.pressed({ key: 'Enter', repeat: true })).toBe(true);
    await p.type('/sh');
    await p.key('Enter');
    expect((p.box as FakeNode & { value: string }).value).toBe('/ship ');
    expect(await p.pressed({ key: 'Enter', repeat: true })).toBe(true);
    expect(p.sent).toEqual([]);
  });

  it('sends a message that ends in a folder typed in full with one Enter, and completes one that is not', async () => {
    const p = await page({ files: async () => ({ paths: ['src/', 'src/a.ts'] }) });
    await p.focus(p.box);
    await p.type('Look at @sr');
    await p.key('Enter');
    expect((p.box as FakeNode & { value: string }).value).toBe('Look at @src/');
    expect(p.sent).toEqual([]);
    await p.type('What is in @src/');
    expect(p.listbox()).not.toBeNull();
    await p.key('Enter');
    expect(p.sent).toEqual(['What is in @src/']);
  });

  it('leaves the caret where typing put it when a key follows a picked path within a frame', async () => {
    const p = await page({ files: async () => ({ paths: ['src/', 'src/a.ts'] }) });
    await p.focus(p.box);
    await p.type('Look at @sr');
    await act(async () => {
      p.box.dispatchEvent(new FakeEvent('keydown', { key: 'Enter' }));
      const typed = 'Look at @src/a';
      Object.assign(p.box, { value: typed, selectionStart: typed.length, selectionEnd: typed.length });
      p.box.dispatchEvent(new FakeEvent('input'));
      await new Promise((drawn) => win.requestAnimationFrame(drawn));
    });
    expect((p.box as FakeNode & { selectionStart: number }).selectionStart).toBe('Look at @src/a'.length);
  });

  it('takes Enter in a blank box, which would add a line, and leaves Shift+Enter to the browser', async () => {
    const p = await page();
    await p.focus(p.box);
    await p.type(' ');
    expect(await p.pressed({ key: 'Enter' })).toBe(true);
    expect(await p.pressed({ key: 'Enter', shiftKey: true })).toBe(false);
    expect(await p.pressed({ key: 'Enter', isComposing: true })).toBe(false);
  });

  it('places the menu again when the composer changes height or a phone’s keyboard moves the window, while it is open', async () => {
    const p = await page();
    await p.focus(p.box);
    await p.type('/');
    expect([...watched.boxes]).toEqual([p.box.closest('.composer')]);
    expect([...watched.view].sort()).toEqual(['resize', 'scroll']);
    await p.key('Escape');
    expect(watched.boxes.size).toBe(0);
    expect(watched.view.size).toBe(0);
  });

  it('scrolls itself to the highlighted row, and to its heading with a group’s first row, never the page', async () => {
    const intoView = vi.fn();
    Object.assign(FakeNode.prototype, { scrollIntoView: intoView });
    const p = await page();
    await p.focus(p.box);
    await p.type('/');
    // Lay the menu out: 40px of it shows, from 100px down the window. Each group is 32px, a 12px heading then a row.
    const menu = p.box.ownerDocument?.querySelector('.menu');
    if (!menu) throw new Error('no menu');
    const scrolled = menu as unknown as { scrollTop: number; clientHeight: number };
    Object.assign(menu, { scrollTop: 0, clientHeight: 40 });
    const at = (node: FakeNode, y: number, height: number) => {
      Object.assign(node, {
        getBoundingClientRect: () => {
          const top = 100 + y - scrolled.scrollTop;
          return { top, bottom: top + height, height };
        },
      });
    };
    Object.assign(menu, { getBoundingClientRect: () => ({ top: 100, bottom: 140, height: 40 }) });
    for (const [i, group] of menu.querySelectorAll('[role="group"]').entries()) at(group, 32 * i, 32);
    for (const [i, row] of p.options().entries()) at(row, 32 * i + 12, 20);
    expect(p.options().map((o) => o.textContent?.slice(0, 5))).toEqual(['/code', '/mode', '/help']);
    await p.key('ArrowDown');
    // /model's group runs 32 to 64: its foot comes into view.
    expect(scrolled.scrollTop).toBe(24);
    await p.key('ArrowDown');
    expect(scrolled.scrollTop).toBe(56);
    await p.key('ArrowUp');
    // Back up to /model: the menu shows its heading too, not the row alone.
    expect(scrolled.scrollTop).toBe(32);
    expect(intoView).not.toHaveBeenCalled();
    Reflect.deleteProperty(FakeNode.prototype, 'scrollIntoView');
  });

  it('stays open when the focus goes to one of its rows, so the row can still be picked', async () => {
    const p = await page();
    await p.focus(p.box);
    await p.type('/');
    const model = p.options().find((o) => o.textContent?.startsWith('/model'));
    if (!model) throw new Error('no /model row');
    await p.focus(model);
    expect(p.listbox()).not.toBeNull();
    await act(async () => {
      model.dispatchEvent(new FakeEvent('click', {}));
    });
    expect(p.box.value).toBe('/model ');
    expect(p.listbox()).toBeNull();
  });
});
