import { act, type ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EggLook } from '../src/art/egglook';
import { FakeEvent } from './fake-dom';
import { fakePage } from './mounted-page';
import { folderAt, projectsWorld, refusal } from './projects-support';

/* Customize egg… on the Projects page, as its owner uses it: from the card's menu and its egg, on both pages. */

vi.mock('@astryxdesign/core/DropdownMenu', () => import('./fake-menu'));
// The fake document has no modal dialogs: web-projects-layout.test.ts has the real one, with its focus and Escape.
vi.mock('@astryxdesign/core/Dialog', () => ({
  Dialog: ({ isOpen, children }: { isOpen: boolean; children: ReactNode }) => (isOpen ? children : null),
  DialogHeader: ({ title }: { title: ReactNode }) => title,
}));

const page = fakePage();
let views: typeof import('../web/src/views/Projects');
beforeAll(async () => {
  views = await import('../web/src/views/Projects');
});
afterEach(() => page.close());
afterAll(() => vi.unstubAllGlobals());

const SITE = '/Users/me/src/site';
const EGG: EggLook = { shell: 'sky', marks: 'navy', pattern: 'bands', seed: 7 };

const form = () => page.win.document.querySelector('.egg-form');
/** The choices that are marked: a shell, a marking colour and a pattern. */
const chosen = () =>
  page.win.document
    .querySelectorAll('.egg-chosen')
    .map((node) => node.textContent)
    .join(' ');

/** Which of the three sets can't be chosen from. */
const disabledSets = () =>
  page.win.document.querySelectorAll('.egg-set').map((set) => set.getAttribute('disabled') !== null);

/** Presses Save, which submits the form. */
async function save() {
  page.controls('Save')[0].focus();
  await page.submit();
}

/** The app's page over one folder, with its dialog open. */
async function opened(egg?: EggLook, before = {}) {
  const o = projectsWorld({ folders: [folderAt(SITE, 1, egg ? { egg } : {})], before });
  await page.show(o.app(views));
  await page.press('Customize egg: site');
  return o;
}

describe('Customize egg…', () => {
  it("opens from the card's menu and from its egg, on the egg the project has", async () => {
    await opened(EGG);
    expect(page.text()).toContain('Egg for site');
    expect(chosen()).toBe('Sky Navy Bands');
    await page.press('Cancel');
    expect(form()).toBeNull();
    await page.press('More for site');
    await page.press('Customize egg…');
    expect(chosen()).toBe('Sky Navy Bands');
  });

  it('asks nothing until Save, which keeps the choices for the folder', async () => {
    const o = await opened(EGG);
    await page.press('Rose');
    await page.press('Zigzag');
    expect(chosen()).toBe('Rose Navy Zigzag');
    expect(o.askedFor('setFolderEgg')).toEqual([]);
    await save();
    expect(o.askedFor('setFolderEgg')).toEqual([[SITE, { ...EGG, shell: 'rose', pattern: 'zigzag' }]]);
    expect(form()).toBeNull();
    await page.press('Customize egg: site');
    expect(chosen()).toBe('Rose Navy Zigzag');
  });

  it('saves for a clone on the web, and goes back to the automatic egg', async () => {
    const o = projectsWorld({ clones: ['one'] });
    await page.show(o.web(views));
    await page.press('Customize egg: one');
    await page.press('Lilac');
    await save();
    const [first] = o.askedFor('projects.egg') as { name: string; egg: EggLook }[];
    expect(first).toMatchObject({ name: 'one', egg: { shell: 'lilac', pattern: 'speckles' } });
    await page.press('Customize egg: one');
    await page.press('Use automatic egg');
    await save();
    expect(o.askedFor('projects.egg')[1]).toEqual({ name: 'one', egg: null });
  });

  it('draws another egg by lot with each Surprise me', async () => {
    await opened(EGG);
    const eggs = [chosen()];
    for (let i = 0; i < 5; i++) {
      await page.press('Surprise me');
      eggs.push(chosen());
      expect(eggs[i + 1]).not.toBe(eggs[i]);
    }
  });

  it('sends nothing for an egg left as it was, or when it is cancelled', async () => {
    const o = await opened();
    await save();
    expect(form()).toBeNull();
    await page.press('Customize egg: site');
    await page.press('Clay');
    await page.press('Cancel');
    expect(form()).toBeNull();
    expect(o.askedFor('setFolderEgg')).toEqual([]);
    await page.press('Customize egg: site');
    expect(chosen()).not.toContain('Clay');
  });

  it('says why a save was refused and keeps the choices, for another try', async () => {
    let isFull = true;
    const setFolderEgg = () => {
      if (isFull) throw refusal('The disk is full.');
    };
    const o = await opened(EGG, { setFolderEgg });
    await page.press('Rose');
    await save();
    expect(form()?.textContent).toContain('The disk is full.');
    expect(chosen()).toBe('Rose Navy Bands');
    isFull = false;
    await save();
    expect(form()).toBeNull();
    expect(o.world.folders[0].egg?.shell).toBe('rose');
  });

  it('keeps the choices when the list changes under it, the project gone from it included', async () => {
    const o = await opened(EGG);
    await page.press('Rose');
    o.world.folders = [];
    Object.assign(page.win.document, { visibilityState: 'visible' });
    await act(async () => void page.win.document.dispatchEvent(new FakeEvent('visibilitychange')));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    expect(page.text()).toContain('No folders yet.');
    expect(chosen()).toBe('Rose Navy Bands');
    await save();
    expect(form()?.textContent).toContain('no longer in your projects');
  });

  it('lets nothing be chosen while a save is out, and its late answer closes no other project’s dialog', async () => {
    let answer = (_refused?: Error) => {};
    const setFolderEgg = () => new Promise<void>((resolve, reject) => (answer = (e) => (e ? reject(e) : resolve())));
    const folders = [folderAt(SITE, 2, { egg: EGG }), folderAt('/Users/me/notes', 1)];
    const o = projectsWorld({ folders, before: { setFolderEgg } });
    await page.show(o.app(views));
    const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    for (const refused of [undefined, refusal('No luck.')]) {
      await page.press('Customize egg: site');
      await page.press('Surprise me');
      await save();
      expect(disabledSets()).toEqual([true, true, true]);
      await page.press('Cancel');
      await page.press('Customize egg: notes');
      answer(refused);
      await settle();
      expect(form()).not.toBeNull();
      expect(form()?.textContent).not.toContain('No luck.');
      await page.press('Cancel');
    }
    expect(page.text()).toContain('No luck.');
  });

  it('has no marking colours to choose for a plain egg', async () => {
    await opened(EGG);
    const sets = () =>
      page.win.document.querySelectorAll('.egg-set').map((set) => set.getAttribute('disabled') !== null);
    expect(disabledSets()).toEqual([false, false, false]);
    await page.press('Plain');
    expect(disabledSets()).toEqual([false, true, false]);
  });
});
