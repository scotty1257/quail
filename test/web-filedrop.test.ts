import { afterEach, describe, expect, it } from 'vitest';
import { catchDroppedFiles, takeDroppedFiles } from '../web/src/filedrop';

/** A drag event as a browser sends one, as far as the page reads it: `files` are the types of the files it carries. */
function dragged(type: 'dragover' | 'drop', types: string[], files: string[] = []): DragEvent {
  const e = new Event(type, { cancelable: true });
  const items = files.map((file) => ({ kind: 'file', type: file }));
  return Object.assign(e, { dataTransfer: { types, items, dropEffect: 'move' } }) as unknown as DragEvent;
}

/** A page that catches dropped files, with a dialog over it when `covered` says so. */
function page(o: { app?: boolean } = {}) {
  const target = new EventTarget();
  let covered = false;
  const document = { querySelector: () => (covered ? {} : null) };
  catchDroppedFiles(Object.assign(target, { document }) as unknown as Window, o);
  return {
    cover: () => (covered = true),
    /** What became of a drag: whether the page took it from the browser, and the cursor it shows. */
    drag: (type: 'dragover' | 'drop', types: string[], files?: string[]) => {
      const e = dragged(type, types, files);
      target.dispatchEvent(e);
      return e.defaultPrevented ? e.dataTransfer?.dropEffect : 'left to the browser';
    },
    target,
  };
}

const taking: (() => void)[] = [];
/** A composer on the page, and what it is given. */
function composer() {
  const taken: DataTransfer[] = [];
  taking.push(takeDroppedFiles((data) => taken.push(data)));
  return taken;
}
afterEach(() => {
  for (const stop of taking.splice(0)) stop();
});

describe('a file dropped on the page outside the message box', () => {
  it('goes to the composer when one is there', () => {
    const p = page();
    const taken = composer();
    expect(p.drag('dragover', ['Files'], ['image/png'])).toBe('copy');
    expect(taken).toEqual([]);
    expect(p.drag('drop', ['Files'], ['image/png'])).toBe('copy');
    // One that is no picture too: the composer says why it can't be attached.
    expect(p.drag('drop', ['Files'], ['text/csv'])).toBe('copy');
    expect(taken).toHaveLength(2);
  });

  it('is refused on a page without one, or under a dialog, so the browser does not open it in place of the page', () => {
    const p = page();
    for (const type of ['dragover', 'drop'] as const) expect(p.drag(type, ['Files'], ['image/png'])).toBe('none');
    const taken = composer();
    p.cover();
    for (const type of ['dragover', 'drop'] as const) expect(p.drag(type, ['Files'], ['image/png'])).toBe('none');
    expect(taken).toEqual([]);
  });

  it('is left to the app’s main process, which opens a folder, unless it is a picture for the composer', () => {
    const p = page({ app: true });
    expect(p.drag('drop', ['Files'], ['image/png'])).toBe('left to the browser');
    const taken = composer();
    expect(p.drag('drop', ['Files'], [''])).toBe('left to the browser');
    expect(p.drag('drop', ['Files'], ['image/png'])).toBe('copy');
    expect(taken).toHaveLength(1);
  });

  it('is left alone where the page takes it, and so is dragged text', () => {
    const p = page();
    const taken = composer();
    const own = dragged('drop', ['Files'], ['image/png']);
    own.preventDefault();
    p.target.dispatchEvent(own);
    expect(own.dataTransfer?.dropEffect).toBe('move');
    expect(p.drag('drop', ['text/plain'])).toBe('left to the browser');
    expect(taken).toEqual([]);
  });
});

describe('a link dropped on the page', () => {
  const LINK = ['text/uri-list', 'text/plain', 'text/html'];

  it('is refused, in the app too, so it does not open in place of the page', () => {
    const taken = composer();
    for (const app of [false, true]) {
      const p = page({ app });
      for (const type of ['dragover', 'drop'] as const) expect(p.drag(type, LINK)).toBe('none');
    }
    expect(taken).toEqual([]);
  });

  it('is left to a text field, which takes its address', () => {
    const p = page();
    const field = { closest: (selector: string) => (selector === ':read-write' ? field : null) };
    const e = Object.defineProperty(dragged('drop', LINK), 'target', { value: field });
    p.target.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  });
});
