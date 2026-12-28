import { afterEach, describe, expect, it, vi } from 'vitest';
import { catchDroppedFiles, dropHint, takeDroppedFiles } from '../web/src/filedrop';

/**
 * A drag event as a browser sends one, as far as the page reads it: `files` are the types of the files it carries, and
 * a name that ends in / is a folder, which has no type and is known for one only once it is dropped.
 */
function dragged(type: 'dragover' | 'drop', types: string[], files: string[] = []): DragEvent {
  const e = new Event(type, { cancelable: true });
  const items = files.map((file) => ({
    kind: 'file',
    type: file.endsWith('/') ? '' : file,
    webkitGetAsEntry: () => (type === 'drop' ? { isDirectory: file.endsWith('/'), name: file.slice(0, -1) } : null),
  }));
  return Object.assign(e, { dataTransfer: { types, items, dropEffect: 'move' } }) as unknown as DragEvent;
}

/** A page that catches dropped files, with a dialog over it when `covered` says so. */
function page(o: { app?: boolean; holds?: () => boolean } = {}) {
  const target = new EventTarget();
  let covered = false;
  const marks = new Set<string>();
  const documentElement = {
    toggleAttribute: (name: string, on: boolean) => void (on ? marks.add(name) : marks.delete(name)),
  };
  const document = { querySelector: () => (covered ? {} : null), documentElement };
  catchDroppedFiles(Object.assign(target, { document }) as unknown as Window, o);
  return {
    cover: (on = true) => (covered = on),
    /** Whether a mockup's frame takes the pointer, as it does but for this mark on the page (app.css). */
    framesAreOpen: () => !marks.has('data-files-over'),
    /** The drag goes from what it was over to `to`: nothing when it leaves the window. */
    leave: (to: string | null = null) =>
      target.dispatchEvent(Object.assign(new Event('dragleave'), { relatedTarget: to && { nodeName: to } })),
    /** What became of a drag: whether the page took it from the browser, and the cursor it shows. */
    drag: (type: 'dragover' | 'drop', types: string[], files?: string[], over?: string) => {
      const e = dragged(type, types, files);
      if (over) Object.defineProperty(e, 'target', { value: { closest: (at: string) => (at === over ? {} : null) } });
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

describe('files dropped on a window of the app', () => {
  it('go to the composer, whatever they are and wherever they fall', () => {
    const p = page({ app: true });
    const taken = composer();
    for (const files of [['image/png'], ['text/csv'], [''], ['image/png', 'text/csv'], ['docs/', 'text/csv']]) {
      expect(p.drag('dragover', ['Files'], files)).toBe('copy');
      expect(p.drag('drop', ['Files'], files)).toBe('copy');
    }
    expect(taken).toHaveLength(5);
  });

  const left = 'left to the browser';

  it('are left to the main process when they are one folder, which opens a conversation in it', () => {
    const p = page({ app: true });
    const taken = composer();
    // Nobody knows that it is a folder before it is dropped.
    expect(p.drag('dragover', ['Files'], ['docs/'])).toBe('copy');
    expect(p.drag('drop', ['Files'], ['docs/'])).toBe(left);
    expect(taken).toEqual([]);
  });

  it('go to the composer when they are several folders or a package, which open no conversation', () => {
    const p = page({ app: true });
    const taken = composer();
    for (const files of [['docs/', 'src/'], ['Letter.rtfd/'], ['Notes.APP/'], ['docs/', 'app.xcodeproj/']])
      expect(p.drag('drop', ['Files'], files)).toBe('copy');
    expect(taken).toHaveLength(4);
  });

  it('go nowhere without a composer or on the terminal, and neither do several folders or a package there', () => {
    const p = page({ app: true });
    const goNowhere = (over?: string) => {
      for (const files of [['image/png'], ['text/csv'], ['docs/', 'src/'], ['Letter.rtfd/']])
        for (const type of ['dragover', 'drop'] as const) expect(p.drag(type, ['Files'], files, over)).not.toBe(left);
      // One folder still opens there, as it does from the Dock.
      expect(p.drag('drop', ['Files'], ['docs/'], over)).toBe(left);
      expect(dropHint.get()).toBeUndefined();
    };
    goNowhere();
    const taken = composer();
    goNowhere('.terminal-pane');
    // Over the search, which holds nothing.
    p.cover();
    goNowhere();
    expect(taken).toEqual([]);
  });

  it('are refused, a folder too, over what holds something of the owner’s, such as marks on an open picture', () => {
    let holds = true;
    const p = page({ app: true, holds: () => holds });
    const taken = composer();
    for (const files of [['image/png'], ['text/csv'], ['docs/'], ['docs/', 'src/']])
      for (const type of ['dragover', 'drop'] as const) expect(p.drag(type, ['Files'], files)).toBe('none');
    expect(dropHint.get()).toBeUndefined();
    expect(taken).toEqual([]);
    holds = false;
    expect(p.drag('drop', ['Files'], ['docs/'])).toBe(left);
    // A browser goes by its dialogs, as before.
    expect(page({ holds: () => true }).drag('drop', ['Files'], ['image/png'])).toBe('copy');
  });

  it('are over the page while a mockup’s frame is under them, since the page hears nothing of a drag over one', () => {
    vi.useFakeTimers();
    const p = page({ app: true });
    const over = () => p.drag('dragover', ['Files'], ['text/csv']);
    expect(p.framesAreOpen()).toBe(true);
    over();
    expect(p.framesAreOpen()).toBe(false);
    p.drag('drop', ['Files'], ['text/csv']);
    expect(p.framesAreOpen()).toBe(true);
    over();
    p.leave();
    expect(p.framesAreOpen()).toBe(true);
    // The last word of the drag never came.
    over();
    vi.advanceTimersByTime(5000);
    expect(p.framesAreOpen()).toBe(true);
    vi.useRealTimers();
    const browser = page();
    browser.drag('dragover', ['Files'], ['text/csv']);
    expect(browser.framesAreOpen()).toBe(true);
  });

  it('are told with where they fell, for the text that can come with them', () => {
    const p = page({ app: true });
    const at: unknown[] = [];
    taking.push(takeDroppedFiles((_, e) => at.push(e.type)));
    p.drag('drop', ['Files'], ['text/csv']);
    expect(at).toEqual(['drop']);
  });
});

describe('what the message box says while files are over the window', () => {
  const FILES = ['Files'];
  afterEach(() => vi.useRealTimers());

  it('is what the app will do with them', () => {
    const p = page({ app: true });
    composer();
    const said = (files: string[]) => {
      p.drag('dragover', FILES, files);
      const words = dropHint.get();
      p.leave();
      return words;
    };
    expect(said(['text/csv', 'application/pdf'])).toBe('Drop to mention');
    expect(said(['image/png', 'image/heic'])).toBe('Drop to attach');
    expect(said(['image/png', 'text/csv'])).toBe('Drop to mention or attach');
    // A type nobody knows (main.go, a folder), and a drag that lists nothing.
    expect(said([''])).toBe('Drop to mention or attach');
    expect(said([])).toBe('Drop to mention or attach');
  });

  it('is that of the drag over it now, when another came with no word that the first had gone', () => {
    const p = page({ app: true });
    composer();
    p.drag('dragover', FILES, ['text/csv']);
    p.drag('dragover', FILES, ['image/png']);
    expect(dropHint.get()).toBe('Drop to attach');
  });

  it('goes with the drop, and when the drag leaves the window or enters a mockup’s frame', () => {
    const p = page({ app: true });
    composer();
    const over = () => {
      p.drag('dragover', FILES, ['text/csv']);
      expect(dropHint.get()).toBe('Drop to mention');
    };
    over();
    p.leave('DIV');
    expect(dropHint.get()).toBe('Drop to mention');
    p.leave();
    expect(dropHint.get()).toBeUndefined();
    over();
    p.leave('IFRAME');
    expect(dropHint.get()).toBeUndefined();
    over();
    p.drag('drop', FILES, ['text/csv']);
    expect(dropHint.get()).toBeUndefined();
    over();
    p.drag('drop', FILES, ['docs/']);
    expect(dropHint.get()).toBeUndefined();
    over();
    p.drag('dragover', FILES, ['text/csv'], '.terminal-pane');
    expect(dropHint.get()).toBeUndefined();
  });

  it('goes when no more is heard of the drag, and not while it is held still', () => {
    vi.useFakeTimers();
    const p = page({ app: true });
    composer();
    for (let n = 0; n < 10; n++) {
      p.drag('dragover', FILES, ['text/csv']);
      vi.advanceTimersByTime(400);
    }
    expect(dropHint.get()).toBe('Drop to mention');
    vi.advanceTimersByTime(5000);
    expect(dropHint.get()).toBeUndefined();
  });

  it('is told once for a drag, however often the browser says where it is', () => {
    const p = page({ app: true });
    composer();
    let heard = 0;
    taking.push(dropHint.subscribe(() => heard++));
    for (let n = 0; n < 5; n++) p.drag('dragover', FILES, ['text/csv']);
    p.leave();
    p.leave();
    expect(heard).toBe(2);
  });

  it('goes when the composer does, or takes nothing any more', () => {
    const p = page({ app: true });
    composer();
    p.drag('dragover', FILES, ['text/csv']);
    for (const stop of taking.splice(0)) stop();
    expect(dropHint.get()).toBeUndefined();
  });

  it('is nothing for dragged text or a link, and nothing in a browser', () => {
    const app = page({ app: true });
    composer();
    app.drag('dragover', ['text/plain']);
    app.drag('dragover', ['text/uri-list', 'text/plain']);
    expect(dropHint.get()).toBeUndefined();
    page().drag('dragover', FILES, ['image/png']);
    expect(dropHint.get()).toBeUndefined();
  });
});
