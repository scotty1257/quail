import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement, type ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PictureJobView, PictureView } from '../src/engine/protocol/frames';
import { RequestError } from '../web/src/connection';
import { PicturesStore } from '../web/src/pictures';
import type { Route } from '../web/src/router';
import { FakeEvent, FakeNode } from './fake-dom';
import { drawing, FakePictures, job, picture } from './fake-pictures';
import { fakePage } from './mounted-page';

/* The Pictures page and a drawing in a conversation, on a fake document, against an engine the test answers for. */

// The fake document has no dialog to open: these draw what a dialog holds while it is open.
vi.mock('@astryxdesign/core/Dialog', () => ({
  Dialog: ({ isOpen, children, onKeyDown }: { isOpen: boolean; children: ReactNode; onKeyDown: () => void }) =>
    isOpen ? createElement('div', { onKeyDown }, children) : null,
}));
vi.mock('@astryxdesign/core/AlertDialog', () => ({
  AlertDialog: (p: { isOpen: boolean; title: string; description: string; onAction: () => void }) =>
    p.isOpen
      ? createElement(
          'div',
          null,
          `${p.title} ${p.description}`,
          createElement('button', { type: 'button', 'aria-label': 'Yes, delete', onClick: p.onAction }),
        )
      : null,
}));

const page = fakePage();
/** The boxes whose words were selected. */
const selected: FakeNode[] = [];
Object.assign(FakeNode.prototype, {
  select(this: FakeNode) {
    selected.push(this);
  },
});
let Pictures: typeof import('../web/src/views/Pictures');
let Drawing: typeof import('../web/src/views/Drawing');
let Transcript: typeof import('../web/src/views/Transcript');
const FOLDER = '~/.local/share/quail/pictures';
let link: FakePictures;
let store: PicturesStore;
let library: PictureView[];
let jobs: PictureJobView[];
let missing: string[];
/** The observer the wall made, which a test tells that everything is near. */
let near: () => void;

beforeAll(async () => {
  Pictures = await import('../web/src/views/Pictures');
  Drawing = await import('../web/src/views/Drawing');
  Transcript = await import('../web/src/views/Transcript');
});

beforeEach(() => {
  vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'auto', getPropertyValue: () => '' }));
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 0));
  near = () => {};
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private readonly seen = new Set<unknown>();
      constructor(tell: (entries: unknown[]) => void) {
        near = () => tell([...this.seen].map((target) => ({ target, isIntersecting: true })));
      }
      observe = (el: unknown) => void this.seen.add(el);
      unobserve = (el: unknown) => void this.seen.delete(el);
      disconnect() {}
    },
  );
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:picture');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  link = new FakePictures();
  library = [picture(2), picture(1)];
  jobs = [];
  missing = [];
  link.answers = {
    'pictures.list': () => ({ pictures: library, jobs, missing, folder: FOLDER }),
    'pictures.draw': () => ({ jobId: 'a' }),
    'pictures.again': () => ({ jobId: 'b' }),
    'pictures.stop': () => ({ stopped: true }),
    'pictures.remove': () => ({ removed: true }),
  };
  store = new PicturesStore(link);
});
afterEach(async () => {
  await page.close();
  vi.restoreAllMocks();
});
afterAll(() => vi.unstubAllGlobals());

const open = (props: { show?: string; edit?: string } = {}) =>
  page.show(createElement(Pictures.PicturesPage, { store, ...props }));
const frame = async (...now: PictureJobView[]) => {
  jobs = now;
  await act(async () => link.frame(...now));
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
};
const allNear = async () => {
  await act(async () => near());
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
};
const all = (selector: string) => page.win.document.querySelectorAll(selector);
const box = () => all('textarea')[0];
const type = async (words: string) => {
  await act(async () => {
    box().focus();
    Object.assign(box(), { value: words });
    box().dispatchEvent(new FakeEvent('input'));
    box().dispatchEvent(new FakeEvent('change'));
  });
};
const submit = () => act(async () => void box().closest('form')?.dispatchEvent(new FakeEvent('submit')));
const asked = (method: string) => link.asked.filter((a) => a.method === method).map((a) => a.params);
const said = () => all('[role="status"]').map((n) => n.textContent);

describe('the Pictures page', () => {
  it('says so while nothing is drawn yet', async () => {
    library = [];
    await open();
    expect(page.text()).toContain(
      'Nothing drawn yet. Describe a picture above; it is drawn on this Mac and stays here.',
    );
    expect(page.controls('Describe a picture')).toHaveLength(1);
    for (const name of ['Add a picture to edit', 'Square', 'Portrait', 'Landscape', 'Draw'])
      expect(page.text(), name).toContain(name);
    for (const name of ['Quick', 'Best', 'Max', '1 MP', '2 MP', '4 MP', 'About 1 minute'])
      expect(page.text(), name).toContain(name);
  });

  it('names the missing files and the guide in the place of the box, and keeps the pictures', async () => {
    missing = ['/Users/me/models/pictures/vae.gguf'];
    await open();
    expect(page.text()).toContain('/Users/me/models/pictures/vae.gguf');
    expect(page.text()).toContain('docs/guide/pictures.md');
    expect(page.controls('Describe a picture')).toEqual([]);
    expect(page.controls('picture 2')).toHaveLength(1);
  });

  it('offers to draw nothing while files are missing, on a tile or in the opened picture', async () => {
    missing = ['/Users/me/models/pictures/vae.gguf'];
    await open();
    await frame(job('x', { state: 'failed', error: 'No.' }));
    await allNear();
    await page.press('picture 2');
    for (const name of ['Edit', 'Edit this picture', 'Draw again', 'Try again'])
      expect(page.controls(name), name).toEqual([]);
    for (const name of ['Copy', 'Save as…', 'Delete']) expect(page.controls(name), name).not.toEqual([]);
    missing = [];
    await act(async () => store.refresh());
    await frame(...jobs);
    for (const name of ['Edit', 'Edit this picture', 'Draw again', 'Try again'])
      expect(page.controls(name), name).not.toEqual([]);
  });

  it('sends the words as they were typed, and leaves them in the box with the keyboard', async () => {
    const words = '--wide "a barn owl"\n\n  in flight 🦉 ';
    await open();
    await type(words);
    await page.press('Landscape');
    await page.press('Best');
    await page.press('4 MP');
    expect(page.text()).toContain('About 1 hour');
    await page.press('Draw');
    await submit();
    expect(asked('pictures.draw')).toContainEqual({
      prompt: words,
      shape: 'landscape',
      quality: 'best',
      megapixels: 4,
    });
    expect(box().value).toBe(words);
    expect(page.focused()).toContain('Describe a picture');
    expect(selected.at(-1)).toBe(box());
  });

  it('draws on ⌘↵, and nothing from an empty box', async () => {
    await open();
    const send = () =>
      act(async () => void box().dispatchEvent(new FakeEvent('keydown', { key: 'Enter', metaKey: true })));
    await type('   ');
    await send();
    expect(asked('pictures.draw')).toEqual([]);
    await type('an owl');
    await send();
    expect(asked('pictures.draw')).toEqual([{ prompt: 'an owl', shape: 'square', quality: 'quick' }]);
  });

  it('says by how much the words are too long, and cuts nothing', async () => {
    await open();
    await type('x'.repeat(8003));
    expect(page.text()).toContain('The description is too long by 3 characters. Shorten it to draw.');
    expect(box().value).toHaveLength(8003);
  });

  it('shows the one being drawn with its step, and those that wait, each with a Stop', async () => {
    library = [];
    await open();
    await frame(drawing({ stage: 'drawing', step: 3, steps: 8, secondsLeft: 40, preview: 'UFJF' }), job('b'));
    expect(page.text()).toContain('Step 3 of 8, about 40 seconds left');
    expect(page.text()).toContain('Waiting for the one before it');
    expect(page.text()).not.toContain('Nothing drawn yet');
    expect(all('.picture-preview')[0].getAttribute('src')).toBe('data:image/png;base64,UFJF');
    expect(said()).toContain('Drawing the picture.');
    await page.press('Stop', 1);
    expect(asked('pictures.stop')).toEqual([{ jobId: 'b' }]);
    await frame(drawing({ stage: 'finishing' }));
    expect(page.text()).toContain('Finishing');
    expect(page.focused()).toContain('Describe a picture');
  });

  it('puts the picture on the wall as soon as it is drawn, and reads its small copy', async () => {
    await open();
    await frame(drawing({ stage: 'drawing', step: 8, steps: 8, preview: 'UFJF' }));
    library = [picture(3), ...library];
    await frame(job('a', { state: 'done', picture: picture(3) }));
    expect(all('.picture-open').map((n) => n.getAttribute('aria-label'))).toEqual([
      'picture 3',
      'picture 2',
      'picture 1',
    ]);
    expect(all('.picture-job')).toEqual([]);
    expect(link.reads).toEqual([]);
    await allNear();
    expect(link.reads.sort()).toEqual([1, 2, 3].map((n) => `thumb ${picture(n).id}`));
    expect(said()).toContain('The picture is drawn.');
  });

  it('says why a drawing failed and draws it again, and leaves out one that was stopped', async () => {
    await open();
    const failed = job('x', { state: 'failed', error: 'There was not enough memory. Try again.' });
    await frame(failed, job('s', { state: 'stopped', prompt: 'the stopped one' }));
    expect(page.text()).toContain('There was not enough memory. Try again.');
    expect(page.text()).not.toContain('the stopped one');
    await page.press('Try again');
    expect(asked('pictures.draw')).toEqual([{ prompt: 'words of x', shape: 'square', quality: 'quick' }]);
    expect(page.text()).not.toContain('There was not enough memory');
  });

  it('has no Try again for an edit that was asked for elsewhere, whose words alone draw something else', async () => {
    await open();
    await frame(job('x', { state: 'failed', error: 'No.', isEdit: true }));
    expect(page.controls('Try again')).toEqual([]);
    await page.press('Dismiss');
    expect(page.text()).not.toContain('No.');
  });

  it('puts a picture in the box to edit it, without the shapes, and takes it out again', async () => {
    await open();
    await allNear();
    await page.press('Edit');
    expect(page.text()).toContain('Editing this picture');
    expect(page.controls('Square')).toEqual([]);
    await type('at night');
    await submit();
    expect(asked('pictures.draw')).toEqual([
      { prompt: 'at night', shape: 'square', quality: 'quick', from: { picture: picture(2).id } },
    ]);
    await page.press('Remove the picture to edit');
    expect(page.text()).toContain('Square');
    expect(page.focused()).toBe('Add a picture to edit');
  });

  it('opens a picture with what it was made from, and goes to the next one by its arrow key', async () => {
    library = [picture(2, { from: picture(1).id, hasSource: true, quality: 'best', ms: 353_000 }), picture(1)];
    await open();
    await page.press('picture 2');
    const text = () => all('.open-picture-parts')[0]?.textContent ?? '';
    for (const words of ['picture 2', '1024 × 1024', 'Best, drawn in 5 min 53 s', 'Edit this picture', 'Save as…'])
      expect(text(), words).toContain(words);
    expect(all('.open-picture-from')[0].textContent).toBe('picture 1');
    page.controls('Copy')[0].focus();
    await page.key('ArrowRight');
    expect(all('.open-picture-words')[0].textContent).toBe('picture 1');
    await page.press('Close');
    expect(page.focused()).toBe('picture 1');
  });

  it('asks before it deletes, and drops the tile with the reply', async () => {
    await open();
    await page.press('picture 2');
    await page.press('Delete', 0);
    expect(asked('pictures.remove')).toEqual([]);
    expect(page.win.document.body.textContent).toContain('Delete this picture?');
    expect(page.win.document.body.textContent).toContain('It can’t be brought back.');
    await page.press('Yes, delete');
    expect(asked('pictures.remove')).toEqual([{ id: picture(2).id }]);
    expect(all('.picture-open').map((n) => n.getAttribute('aria-label'))).toEqual(['picture 1']);
    expect(all('.open-picture-words')[0].textContent).toBe('picture 1');
  });

  it('comes from a conversation with the picture to edit, or goes to the one to see', async () => {
    await open({ edit: picture(1).id });
    expect(page.text()).toContain('Editing this picture');
    await page.close();
    store.box = { words: '', shape: 'square', quality: 'quick' };
    await open({ show: picture(1).id });
    expect(page.focused()).toBe('picture 1');
  });

  it('selects the words at the press, and leaves those typed before a slow reply alone', async () => {
    let reply = (_: unknown) => {};
    link.answers['pictures.draw'] = () => new Promise((resolve) => (reply = resolve));
    await open();
    await type('an owl');
    selected.splice(0);
    await submit();
    expect(selected).toHaveLength(1);
    expect(selected[0]).toBe(box());
    await type('an owl at night');
    page.controls('Add a picture to edit')[0].focus();
    await act(async () => reply({ jobId: 'a' }));
    expect(selected).toHaveLength(1);
    expect(page.focused()).toBe('Add a picture to edit');
  });

  it('takes no more than one drawing from a key that is held on Draw again', async () => {
    await open();
    await allNear();
    page.controls('Draw again')[0].focus();
    expect((await page.key('Enter')).defaultPrevented).toBe(false);
    expect((await page.key('Enter', true)).defaultPrevented).toBe(true);
  });

  it('says in the opened picture what could not be done with it, and no longer once it is closed', async () => {
    await open();
    await page.press('picture 2');
    const said = () => all('.open-picture-parts')[0]?.textContent ?? '';
    const refused = () => {
      throw new RequestError('unavailable', 'The disk is asleep.');
    };
    link.requestBinary = refused as never;
    await page.press('Save as…');
    expect(said()).toContain('The disk is asleep.');
    await page.press('Copy');
    expect(said()).toContain('The picture could not be copied.');
    link.answers['pictures.remove'] = refused;
    await page.press('Delete');
    await page.press('Yes, delete');
    expect(said()).toContain('The disk is asleep.');
    expect(all('[role="alert"]')).toHaveLength(1);
    await page.press('Close');
    expect(page.text()).not.toContain('The disk is asleep.');
  });

  it('copies the picture as a PNG and saves it under its first words', async () => {
    const copied: { types: Record<string, Promise<Blob>> }[] = [];
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(readonly types: Record<string, Promise<Blob>>) {}
      },
    );
    vi.stubGlobal('navigator', { clipboard: { write: async (items: typeof copied) => void copied.push(...items) } });
    const saved: FakeNode[] = [];
    Object.assign(FakeNode.prototype, {
      click(this: FakeNode) {
        saved.push(this);
      },
    });
    library = [picture(1, { prompt: 'a small red fishing boat on a calm lake' })];
    await open();
    await page.press(library[0].prompt);
    link.reads.splice(0);
    await page.press('Copy');
    expect(link.reads).toEqual([`full ${library[0].id}`]);
    expect((await copied[0].types['image/png']).type).toBe('image/png');
    expect(page.controls('Copied')).toHaveLength(1);
    await page.press('Save as…');
    expect(saved).toMatchObject([{ href: 'blob:picture', download: 'a small red fishing boat on.png' }]);
    Reflect.deleteProperty(FakeNode.prototype, 'click');
  });

  it('says that a picture could not be read, and reads it when asked again', async () => {
    const read = link.requestBinary;
    link.requestBinary = (async () => {
      throw new RequestError('unavailable', 'No.');
    }) as never;
    await open();
    await allNear();
    expect(all('.picture-open')[0].textContent).toBe('This picture could not be read.');
    // Its small copy can be read again by now, and must not lie over what is said of the large one.
    link.requestBinary = (async (...asked: Parameters<typeof read>) => {
      if ((asked[1] as { which: string }).which === 'thumb') return read(...asked);
      throw new RequestError('unavailable', 'No.');
    }) as never;
    await page.press('picture 2');
    expect(all('.picture-open')[0].textContent).toBe('');
    const well = () => all('.open-picture-well')[0];
    expect(well().textContent).toContain('This picture could not be read.');
    expect(well().querySelectorAll('.picture-under')).toEqual([]);
    link.requestBinary = read;
    await page.press('Try again');
    expect(well().textContent).toBe('');
    expect(well().querySelectorAll('.picture-full')).toHaveLength(1);
    expect(page.focused()).toBe('Close');
  });

  it('keeps the words while another page is looked at', async () => {
    await open();
    await type('half a thought');
    await page.close();
    await open();
    await submit();
    expect(asked('pictures.draw')).toMatchObject([{ prompt: 'half a thought' }]);
  });

  it('says what the engine refused, where the older pictures are, and why the list did not come', async () => {
    link.answers['pictures.list'] = () => ({ pictures: library, jobs, missing, folder: FOLDER, more: true });
    link.answers['pictures.draw'] = () => {
      throw new RequestError('unavailable', 'Pictures are not drawn here now.');
    };
    await open();
    expect(page.text()).toContain('Older pictures are in ~/.local/share/quail/pictures.');
    await type('an owl');
    await submit();
    expect(page.text()).toContain('Pictures are not drawn here now.');
  });
});

describe('a picture of the owner’s own to edit', () => {
  const photo = () => new File([new Uint8Array([1])], 'photo.jpg', { type: 'image/jpeg' });
  const made = { mime: 'image/jpeg', data: 'c21hbGw=' };
  const read = vi.fn();
  /** The window's own drop handler, as main.tsx has it. */
  beforeAll(async () => {
    const { catchDroppedFiles } = await import('../web/src/filedrop');
    catchDroppedFiles(page.win as never, { app: true });
  });
  beforeEach(async () => {
    read.mockReset().mockResolvedValue(made);
    await page.show(createElement(Pictures.PicturesPage, { store, read, bridge: { clipboardImages } }));
    await type('at night');
  });
  const clipboardImages = vi.fn();
  const give = async (type: string, more: object) => {
    const event = Object.assign(new FakeEvent(type), more);
    await act(async () => void all('.picture-ask')[0].dispatchEvent(event));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    return event;
  };
  const drop = (files: File[]) =>
    give('drop', { dataTransfer: { files, items: [], types: ['Files'], getData: () => '' } });
  const isSent = async () => {
    expect(page.text()).toContain('Editing this picture');
    expect(page.controls('Square')).toEqual([]);
    await submit();
    expect(asked('pictures.draw')).toEqual([
      { prompt: 'at night', shape: 'square', quality: 'quick', from: { image: made.data } },
    ]);
  };

  it('is one that was chosen, made small enough first', async () => {
    const input = all('input')[0];
    const file = photo();
    Object.assign(input, { files: [file] });
    await act(async () => void input.dispatchEvent(new FakeEvent('change')));
    expect(read).toHaveBeenCalledWith(file);
    await isSent();
  });

  it('is one that was dropped on the page', async () => {
    const file = photo();
    expect((await drop([file])).defaultPrevented).toBe(true);
    expect(read).toHaveBeenCalledWith(file);
    await isSent();
  });

  it('is one that was pasted, or copied in Finder', async () => {
    const file = photo();
    await give('paste', { clipboardData: { files: [file], types: ['Files'] } });
    expect(read).toHaveBeenLastCalledWith(file);
    clipboardImages.mockResolvedValue([{ name: 'desk.png', type: 'image/png', bytes: new Uint8Array([2]) }]);
    await give('paste', { clipboardData: { files: [], types: ['Files'] } });
    expect(read.mock.lastCall?.[0]).toMatchObject({ name: 'desk.png', type: 'image/png' });
    await isSent();
  });

  it('leaves pasted words to the box', async () => {
    const paste = await give('paste', { clipboardData: { files: [], types: ['text/plain'] } });
    expect(paste.defaultPrevented).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('is none that is no picture or can’t be read, and the page says so', async () => {
    await drop([new File(['x'], 'notes.txt', { type: 'text/plain' })]);
    expect(page.text()).toContain('That is not a picture. Choose a PNG or JPEG file.');
    read.mockResolvedValue(undefined);
    await drop([photo()]);
    expect(page.text()).toContain('Quail can’t read photo.jpg. Open it in Preview, export it as a PNG, and add that.');
    expect(page.text()).not.toContain('Editing this picture');
  });
});

describe('the way to the page', () => {
  /** A connection as the page has it before the engine said what it offers, and after. */
  const connection = (offered?: boolean) => ({
    engineVersion: offered === undefined ? undefined : 'test',
    offers: () => offered === true,
    onState: () => () => {},
  });
  const visit = async (given: { store?: PicturesStore; offered?: boolean }) => {
    const { PicturesRoute } = await import('../web/src/views/PicturesRoute');
    await page.show(
      createElement(PicturesRoute, {
        store: given.store,
        connection: connection(given.offered),
        route: { page: 'pictures' },
      }),
    );
    return page.text();
  };

  it('is there in the app where pictures are drawn, and nowhere else', async () => {
    expect(await visit({ store, offered: true })).toContain('About 1 minute');
    expect(await visit({ store, offered: false })).toContain('There is no page here.');
    expect(await visit({ offered: true })).toContain('There is no page here.');
  });

  it('waits for the engine to say so when it is opened by its address', async () => {
    expect(await visit({ store })).toContain('Loading pictures…');
    expect(link.asked).toEqual([]);
  });

  it('is the one main.tsx takes', () => {
    const main = readFileSync(join(import.meta.dirname, '../web/src/main.tsx'), 'utf8');
    expect(main).toMatch(/case 'pictures':\s+return <PicturesRoute store=\{pictures\} connection=\{connection\}/);
    expect(main).toContain('const pictures = bridge && new PicturesStore(connection);');
    expect(main).not.toContain('<PicturesPage');
  });
});

describe('a drawing in a conversation', () => {
  const FALLBACK = 'The picture is on the Pictures page once it is drawn.';
  const went: Route[] = [];
  const show = (node?: ReactNode) =>
    page.show(
      node ??
        createElement(Drawing.DrawingView, {
          job: 'a',
          pictures: { store, go: (route: Route) => void went.push(route) },
          fallback: createElement('p', null, FALLBACK),
        }),
    );
  beforeEach(() => void went.splice(0));

  it('shows how far it is, then the picture, then that it was deleted', async () => {
    await show();
    expect(page.text()).toBe(FALLBACK);
    await frame(drawing({ stage: 'drawing', step: 4, steps: 8, preview: 'UFJF' }));
    expect(page.text()).toContain('Step 4 of 8');
    library = [picture(3), ...library];
    await frame(job('a', { state: 'done', picture: picture(3) }));
    expect(page.text()).toContain('Drawn on this Mac in 58 s');
    expect(page.text()).toContain('The chat model hasn’t seen this picture or its description.');
    expect(all('.picture-full')[0].getAttribute('src')).toBe('blob:picture');
    expect(all('.picture-preview')).toHaveLength(1);
    await act(async () => store.remove(picture(3).id));
    expect(page.text()).toContain('This picture was deleted.');
  });

  it('goes to the page to edit it or see it, and draws it again underneath', async () => {
    library = [picture(3), ...library];
    jobs = [job('a', { state: 'done', picture: picture(3) })];
    await show();
    await page.press('Edit');
    await page.press('Show in Pictures');
    expect(went).toEqual([
      { page: 'pictures', edit: picture(3).id },
      { page: 'pictures', show: picture(3).id },
    ]);
    await page.press('Draw again');
    expect(asked('pictures.again')).toEqual([{ id: picture(3).id }]);
    await frame(drawing({ stage: 'starting' }, 'b'), ...jobs);
    expect(page.text()).toContain('Drawn on this Mac in 58 s');
    expect(page.text()).toContain('Starting the image model');
  });

  it('says why it failed, with a way to try again that takes its place, and that it was stopped', async () => {
    await show();
    await frame(job('a', { state: 'failed', error: 'There was not enough memory.' }));
    expect(page.text()).toContain('There was not enough memory.');
    link.answers['pictures.draw'] = () => ({ jobId: 'b' });
    await page.press('Try again');
    await frame(job('b', { state: 'stopped' }), ...jobs);
    expect(page.text()).toBe('Stopped.');
  });

  it('stays while the window is open, with what was drawn again from it, though the engine forgot both', async () => {
    library = [picture(4), picture(3), ...library];
    await show();
    await frame(job('a', { state: 'done', picture: picture(3) }));
    await page.press('Draw again');
    await frame(job('b', { state: 'done', picture: picture(4) }), ...jobs);
    await frame();
    await act(async () => {
      link.state('offline');
      link.state('ready');
    });
    await frame();
    expect(page.controls('Open picture: picture 3')).toHaveLength(1);
    expect(page.controls('Open picture: picture 4')).toHaveLength(1);
  });

  it('is not called deleted for being older than the list goes back, or for a read that failed', async () => {
    link.answers['pictures.list'] = () => ({ pictures: library, jobs, missing, folder: FOLDER, more: true });
    const read = link.requestBinary;
    link.requestBinary = (async () => {
      throw new RequestError('unavailable', 'No.');
    }) as never;
    await show();
    await frame(job('a', { state: 'done', picture: picture(0) }));
    expect(page.text()).toContain('This picture could not be read.');
    expect(page.text()).not.toContain('deleted');
    link.requestBinary = read;
    await page.press('Try again');
    expect(all('.picture-full')).toHaveLength(1);
    link.requestBinary = (async () => {
      throw new RequestError('notFound', 'Gone.');
    }) as never;
    await page.close();
    await show();
    expect(page.text()).toBe('This picture was deleted.');
  });

  it('offers to draw nothing while files are missing', async () => {
    missing = ['/Users/me/models/pictures/vae.gguf'];
    library = [picture(3), ...library];
    jobs = [job('a', { state: 'done', picture: picture(3) })];
    await show();
    expect(page.controls('Edit')).toEqual([]);
    expect(page.controls('Draw again')).toEqual([]);
    expect(page.controls('Show in Pictures')).toHaveLength(1);
    await frame(job('a', { state: 'failed', error: 'No.' }));
    expect(page.controls('Try again')).toEqual([]);
  });

  it('is told to a screen reader through a line that was there before it, and only this conversation’s', async () => {
    const block = { id: 'o', kind: 'output', turnId: 't', markdown: FALLBACK, drawing: 'a' };
    const draw = (blocks: unknown[]) =>
      show(
        createElement(Transcript.Transcript, {
          blocks,
          onAnswer: () => {},
          pictures: { store, go: () => {} },
        } as never),
      );
    await draw([]);
    // A button has a status of its own inside.
    const lines = () => all('[role="status"]').filter((n) => n.parentNode?.nodeName !== 'BUTTON');
    const [line] = lines();
    expect(line.textContent).toBe('');
    await frame(drawing({ stage: 'starting' }, 'other'));
    expect(line.textContent).toBe('');
    await frame(drawing({ stage: 'starting' }));
    await draw([block]);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toBe(line);
    expect(line.textContent).toBe('Drawing the picture.');
    await frame(job('a', { state: 'done', picture: picture(2) }));
    expect(line.textContent).toBe('The picture is drawn.');
    await act(async () => store.again(picture(2).id, 'a'));
    await frame(drawing({ stage: 'starting' }, 'b'), ...jobs);
    expect(line.textContent).toBe('Drawing the picture.');
  });

  it('is in the transcript where the command stands, and its words are there without the pictures', async () => {
    const block = { id: 'o', kind: 'output', turnId: 't', markdown: 'It will be on the Pictures page.', drawing: 'a' };
    const transcript = (pictures?: unknown) =>
      show(createElement(Transcript.Transcript, { blocks: [block], onAnswer: () => {}, pictures } as never));
    jobs = [drawing({ stage: 'reading' })];
    await transcript({ store, go: () => {} });
    expect(page.text()).toContain('Reading your description');
    expect(page.text()).not.toContain('It will be on the Pictures page.');
    await transcript();
    expect(page.text()).toContain('It will be on the Pictures page.');
  });
});
