import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopBridge, DesktopCommand, DocumentRead, DocumentSaved } from '../web/src/desktop';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * A Markdown document's window as it runs: React's client renderer on a fake document, with a stand-in for the app's
 * bridge whose reads and saves the test answers. What the owner typed must survive everything but their own yes.
 */

const PATH = '/notes/a.md';
let win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let DocumentPage: typeof import('../web/src/views/Document').DocumentPage;
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ DocumentPage } = await import('../web/src/views/Document'));
});

beforeEach(() => {
  win = installFakeWindow();
  vi.stubGlobal('innerWidth', 1100);
  vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  vi.unstubAllGlobals();
});

type Save = Parameters<DesktopBridge['saveDocument']>[0];

/** The app's side: `read` and `save` answer each request, and every request to save is kept in order. */
function fakeApp(o: { read: () => Promise<DocumentRead>; save?: (s: Save) => DocumentSaved }) {
  const saves: Save[] = [];
  let command: (c: DesktopCommand) => void = () => {};
  const bridge = {
    readDocument: o.read,
    saveDocument: async (s: Save) => {
      saves.push(s);
      return o.save?.(s) ?? { ok: true, mtimeMs: 2 };
    },
    state() {},
    documentEdited() {},
    onCommand: (fn: typeof command) => {
      command = fn;
      return () => {};
    },
  } as unknown as DesktopBridge;
  return { bridge, saves, pressSave: () => act(async () => command({ kind: 'save' })) };
}

const onDisk = (text: string, mtimeMs = 1): DocumentRead => ({ ok: true, text, mtimeMs });

/** Opens the document's window and presses Edit, when there is a document to edit. */
async function openToEdit(bridge: DesktopBridge) {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  await act(async () => root.render(createElement(DocumentPage, { path: PATH, desktop: bridge })));
  const button = (name: string) => node.querySelectorAll('button').find((b) => b.textContent === name);
  const press = async (name: string) => {
    const found = button(name);
    if (!found) throw new Error(`no ${name} button in: ${node.textContent}`);
    await act(async () => void found.dispatchEvent(new FakeEvent('click')));
  };
  const editor = () => {
    const box = node.querySelector('textarea');
    if (!box) throw new Error(`no editor in: ${node.textContent}`);
    return box;
  };
  const type = (text: string) =>
    act(async () => {
      editor().value = text;
      editor().dispatchEvent(new FakeEvent('input'));
    });
  await press('Edit');
  return { node, button, press, type, preview: () => node.querySelector('.doc-page')?.textContent };
}

describe('a document that could not be saved', () => {
  it('says it could not be saved, keeps the text, and Retry saves it', async () => {
    let writable = false;
    const app = fakeApp({
      read: async () => onDisk('old'),
      save: () =>
        writable ? { ok: true, mtimeMs: 2 } : { ok: false, error: `Quail could not save ${PATH}: permission denied.` },
    });
    const page = await openToEdit(app.bridge);
    await page.type('old and mine');
    await app.pressSave();
    expect(page.node.textContent).toContain(`Quail could not save ${PATH}: permission denied.`);
    expect(page.node.textContent).not.toContain("Couldn't load");

    writable = true;
    await page.press('Retry');
    expect(app.saves.map((s) => s.text)).toEqual(['old and mine', 'old and mine']);
    expect(page.preview()).toBe('old and mine');
    expect(page.node.textContent).not.toContain('could not save');
    expect(page.button('Retry')).toBeUndefined();
  });

  it('asks about a file that changed on disk by the time Retry saves, instead of repeating the old reason', async () => {
    const answers: DocumentSaved[] = [
      { ok: false, error: 'Quail could not save it.' },
      { ok: false, changed: true, error: 'changed' },
    ];
    const app = fakeApp({ read: async () => onDisk('old'), save: () => answers.shift() as DocumentSaved });
    const page = await openToEdit(app.bridge);
    await page.type('mine');
    await app.pressSave();
    await page.press('Retry');
    expect(page.node.textContent).toContain('changed on disk since you opened it');
    expect(page.node.textContent).not.toContain('Quail could not save it.');
  });
});

describe('a document that could not be read', () => {
  it('still says so, and Retry reads it again', async () => {
    const reads: DocumentRead[] = [{ ok: false, error: 'it does not exist.' }, onDisk('back')];
    const app = fakeApp({ read: async () => reads.shift() as DocumentRead });
    const node = win.document.createElement('div');
    win.document.body.appendChild(node);
    const root = createRoot(node as unknown as Element);
    mounted.push({ root, node });
    await act(async () => root.render(createElement(DocumentPage, { path: PATH, desktop: app.bridge })));
    expect(node.textContent).toContain("Couldn't load this document: it does not exist.");
    const retry = node.querySelectorAll('button').find((b) => b.textContent === 'Retry');
    await act(async () => void retry?.dispatchEvent(new FakeEvent('click')));
    expect(node.querySelector('.doc-page')?.textContent).toBe('back');
    expect(app.saves).toEqual([]);
  });
});

describe('coming back to the window after another app saved the file', () => {
  /** A bridge whose second read (the one a returning window makes) waits until the test answers it. */
  function slowReread() {
    let answer: (r: DocumentRead) => void = () => {};
    let reads = 0;
    const app = fakeApp({
      read: () => (++reads === 1 ? Promise.resolve(onDisk('old')) : new Promise((resolve) => (answer = resolve))),
      save: () => ({ ok: false, changed: true, error: 'changed' }),
    });
    const comeBack = () => act(async () => void win.dispatchEvent(new FakeEvent('focus')));
    return { ...app, comeBack, answerWith: (r: DocumentRead) => act(async () => answer(r)) };
  }

  it('shows the new text when nothing was edited here', async () => {
    const app = slowReread();
    const page = await openToEdit(app.bridge);
    await app.comeBack();
    await app.answerWith(onDisk('theirs', 2));
    expect(page.preview()).toBe('theirs');
  });

  it('keeps what was typed while the file was being read, and Save asks about the change', async () => {
    const app = slowReread();
    const page = await openToEdit(app.bridge);
    await app.comeBack();
    await page.type('typed meanwhile');
    await app.answerWith(onDisk('theirs', 2));
    expect(page.preview()).toBe('typed meanwhile');
    await app.pressSave();
    expect(app.saves).toMatchObject([{ text: 'typed meanwhile', mtimeMs: 1 }]);
    expect(page.node.textContent).toContain('changed on disk since you opened it');
  });
});
