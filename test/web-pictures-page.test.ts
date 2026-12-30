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
    'pictures.list': () => ({ pictures: library, jobs, missing }),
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
    for (const name of ['Quick, about 1 minute', 'Best, about 6 minutes']) expect(page.text(), name).toContain(name);
  });

  it('names the missing files and the guide in the place of the box, and keeps the pictures', async () => {
    missing = ['/Users/me/models/pictures/vae.gguf'];
    await open();
    expect(page.text()).toContain('/Users/me/models/pictures/vae.gguf');
    expect(page.text()).toContain('docs/guide/pictures.md');
    expect(page.controls('Describe a picture')).toEqual([]);
    expect(page.controls('picture 2')).toHaveLength(1);
  });

  it('sends the words as they were typed, and leaves them in the box with the keyboard', async () => {
    const words = '--wide "a barn owl"\n\n  in flight 🦉 ';
    await open();
    await type(words);
    await page.press('Landscape');
    await page.press('Best, about 6 minutes');
    await page.press('Draw');
    await submit();
    expect(asked('pictures.draw')).toContainEqual({ prompt: words, shape: 'landscape', quality: 'best' });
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

  it('keeps the words while another page is looked at', async () => {
    await open();
    await type('half a thought');
    await page.close();
    await open();
    await submit();
    expect(asked('pictures.draw')).toMatchObject([{ prompt: 'half a thought' }]);
  });

  it('says what the engine refused, where the older pictures are, and why the list did not come', async () => {
    link.answers['pictures.list'] = () => ({ pictures: library, jobs, missing, more: true });
    link.answers['pictures.draw'] = () => {
      throw new RequestError('unavailable', 'Pictures are not drawn here now.');
    };
    await open();
    expect(page.text()).toContain('Older pictures are in the pictures folder.');
    await type('an owl');
    await submit();
    expect(page.text()).toContain('Pictures are not drawn here now.');
  });
});

describe('a drawing in a conversation', () => {
  const went: Route[] = [];
  const show = (node?: ReactNode) =>
    page.show(
      node ??
        createElement(Drawing.DrawingView, {
          job: 'a',
          pictures: { store, go: (route: Route) => void went.push(route) },
          fallback: createElement('p', null, 'Your picture is being drawn.'),
        }),
    );
  beforeEach(() => void went.splice(0));

  it('shows how far it is, then the picture, then that it was deleted', async () => {
    await show();
    expect(page.text()).toBe('Your picture is being drawn.');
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
