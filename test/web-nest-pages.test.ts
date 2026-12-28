import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MemoryView } from '../web/src/views/Memory';
import { NestAction, NothingYet } from '../web/src/views/Nest';
import { cloneProject } from '../web/src/views/Projects';
import { Page } from '../web/src/views/page';
import { fakePage } from './mounted-page';
import { folderAt, projectsWorld } from './projects-support';

vi.mock('@astryxdesign/core/DropdownMenu', () => import('./fake-menu'));

const page = fakePage();
let views: typeof import('../web/src/views/Projects');
beforeAll(async () => {
  views = await import('../web/src/views/Projects');
});
afterEach(() => page.close());
afterAll(() => vi.unstubAllGlobals());

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

/** The nest's button in a page's markup: its opening tag and what it holds. */
const nestButton = (out: string) => /<button\b([^>]*\bclass="nest-button"[^>]*)>(.*?)<\/button>/s.exec(out);

describe('the egg in the nest', () => {
  it('is one real button holding the nest, the egg and a label anyone can read', () => {
    const out = html(createElement(NestAction, { label: 'Open a folder', onPress: () => {} }));
    const button = nestButton(out);
    expect(out.match(/<button\b/g)).toHaveLength(1);
    expect(button?.[1]).toContain('type="button"');
    // Named by its visible words, not by an aria-label that could drift from them.
    expect(button?.[1]).not.toContain('aria-label');
    expect(button?.[2]).toMatch(/<span class="nest-label">Open a folder<\/span>$/);
    expect(button?.[2]).toMatch(/^<span class="nest-with-egg" aria-hidden="true">/);
    expect(button?.[2]).toContain('<canvas class="pixel-egg nest-egg"');
    expect(out).toMatch(/^<div class="nest-action">/);
  });

  it('says whether it has opened the form it controls, and only when it controls one', () => {
    const plain = nestButton(html(createElement(NestAction, { label: 'Open a folder', onPress: () => {} })));
    expect(plain?.[1]).not.toContain('aria-expanded');
    const closed = nestButton(
      html(
        createElement(NestAction, { label: 'Clone a repository', onPress: () => {}, controls: 'f', expanded: false }),
      ),
    );
    expect(closed?.[1]).toContain('aria-expanded="false"');
    // The form is not in the page while shut, so there is nothing for aria-controls to name yet.
    expect(closed?.[1]).not.toContain('aria-controls');
    const open = nestButton(
      html(
        createElement(NestAction, { label: 'Clone a repository', onPress: () => {}, controls: 'f', expanded: true }),
      ),
    );
    expect(open?.[1]).toContain('aria-expanded="true"');
    expect(open?.[1]).toContain('aria-controls="f"');
  });
});

describe("a page's own colour", () => {
  it('is named on its frame, and its icon stands on a tile before the title, hidden from a screen reader', () => {
    const icons = { sessions: 'multi-bubble', projects: 'folder', extensions: 'puzzle' } as const;
    for (const [page, icon] of Object.entries(icons)) {
      const out = html(createElement(Page, { title: 'T', page: page as keyof typeof icons } as never));
      expect(out).toMatch(new RegExp(`^<div class="page-frame page-frame-form" data-page="${page}">`));
      const tile = `<div class="page-title"><span class="page-tile" aria-hidden="true"><svg[^>]*iconoir-${icon}[^>]*>`;
      expect(out).toMatch(new RegExp(tile));
      expect(out.indexOf('page-tile')).toBeLessThan(out.indexOf('<h1'));
    }
    expect(html(projectsWorld().web(views))).toContain('data-page="projects"');
  });

  it('is left out of a page the sidebar does not list', () => {
    const out = html(createElement(Page, { title: 'Memory' } as never));
    expect(out).not.toContain('data-page');
    expect(out).not.toContain('page-tile');
  });
});

describe('the Projects page', () => {
  const nest = () => page.win.document.querySelector('.nest-button');
  const form = () => page.win.document.querySelector('form');
  const HINT = {
    'Clone a repository': 'No projects yet. Clone a repository to work on it.',
    'Open a folder': 'No folders yet. Open a folder to work in it.',
  };
  type Label = keyof typeof HINT;
  /** The page's main button has one place at a time: the egg in the nest, whose words follow the hint, or the title. */
  const nameOf = (label: Label) => (nest() ? HINT[label] + label : label);
  const main = (label: Label) => {
    const buttons = [...page.controls(label), ...page.controls(HINT[label] + label)];
    expect(buttons).toHaveLength(1);
    return buttons[0];
  };

  it('with nothing in it has the egg, under the sentence that says why, and no second button by the title', async () => {
    for (const [kind, label] of [
      ['web', 'Clone a repository'],
      ['app', 'Open a folder'],
    ] as const) {
      await page.show(projectsWorld()[kind](views));
      const button = main(label);
      expect(button.className).toContain('nest-button');
      // The reason comes before the action: the drawing, then the sentence, then the words to press.
      expect(button.childNodes.map((n) => n.className)).toEqual(['nest-with-egg', 'nest-hint', 'nest-label']);
      expect(page.text().split(HINT[label])).toHaveLength(2);
      // Named by its words alone and described by the sentence, so a screen reader says each once.
      const id = (cls: string) => page.win.document.querySelector(`.${cls}`)?.getAttribute('id');
      expect(button.getAttribute('aria-labelledby')).toBe(id('nest-label'));
      expect(button.getAttribute('aria-describedby')).toBe(id('nest-hint'));
      await page.close();
    }
  });

  it('with something in it has the button by its title instead, and no nest', async () => {
    const o = { clones: ['site'], folders: [folderAt('/Users/me/notes')] };
    for (const [kind, label] of [
      ['web', 'Clone a repository'],
      ['app', 'Open a folder'],
    ] as const) {
      await page.show(projectsWorld(o)[kind](views));
      expect(nest()).toBeNull();
      expect(main(label).closest('.page-actions')).not.toBeNull();
      await page.close();
    }
  });

  it('has the button by its title while the list loads, and says that it does', async () => {
    const never = () => new Promise(() => {});
    const before = { 'projects.list': never, recentFolders: never };
    for (const [kind, label, says] of [
      ['web', 'Clone a repository', 'Loading projects…'],
      ['app', 'Open a folder', 'Loading folders…'],
    ] as const) {
      await page.show(projectsWorld({ before })[kind](views));
      expect(nest()).toBeNull();
      main(label);
      expect(page.text()).toContain(says);
      await page.close();
    }
  });

  it('in the app opens the folder dialog, from either button', async () => {
    for (const folders of [[], [folderAt('/Users/me/notes')]]) {
      const o = projectsWorld({ folders });
      await page.show(o.app(views));
      expect(page.controls('Clone a repository')).toHaveLength(0);
      await page.press(nameOf('Open a folder'));
      expect(o.askedFor('chooseFolder')).toHaveLength(1);
      await page.close();
    }
  });

  it('in the browser opens the clone form, under the button, and shuts it', async () => {
    for (const clones of [[], ['site']]) {
      await page.show(projectsWorld({ clones }).web(views));
      expect(form()).toBeNull();
      expect(main('Clone a repository').getAttribute('aria-expanded')).toBe('false');
      // The form is not in the page while shut, so there is nothing for aria-controls to name yet.
      expect(main('Clone a repository').getAttribute('aria-controls')).toBeNull();
      await page.press(nameOf('Clone a repository'));
      expect(main('Clone a repository').getAttribute('aria-expanded')).toBe('true');
      expect(main('Clone a repository').getAttribute('aria-controls')).toBe(form()?.getAttribute('id'));
      expect(page.focused()).toBe('Repository address');
      for (const name of ['Folder name (optional)', 'Clone']) expect(page.controls(name), name).toHaveLength(1);
      // Between the button and the cards; centred under the nest only.
      expect(form()?.className.includes('nest-form')).toBe(clones.length === 0);
      const drawn = page.win.document.querySelectorAll('form, .nest-button, .project-card');
      expect(drawn.map((n) => n.className.split(' ')[0])).toEqual(
        clones.length === 0 ? ['nest-button', 'inline-form'] : ['inline-form', 'project-card'],
      );
      await page.press(nameOf('Clone a repository'));
      expect(form()).toBeNull();
      await page.close();
    }
  });

  it('while a clone runs says so on the button and holds the form open, typed address and all', async () => {
    let answer = () => {};
    const clone = () => new Promise<void>((done) => (answer = done));
    await page.show(projectsWorld({ before: { 'projects.clone': clone } }).web(views));
    await page.press(nameOf('Clone a repository'));
    const { FakeEvent } = await import('./fake-dom');
    const { act } = await import('react');
    const address = page.controls('Repository address')[0] as unknown as {
      value: string;
      dispatchEvent(e: unknown): void;
    };
    address.value = 'https://example.test/site.git';
    await act(async () => address.dispatchEvent(new FakeEvent('input')));
    await page.submit();
    expect(page.text()).toContain('Cloning…');
    await act(async () => void nest()?.dispatchEvent(new FakeEvent('click')));
    expect(form()).not.toBeNull();
    expect(address.value).toBe('https://example.test/site.git');
    // The first project takes the nest away; the focus goes to the button that took the egg's place.
    await act(async () => answer());
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    expect(form()).toBeNull();
    expect(nest()).toBeNull();
    expect(page.focused()).toBe('Clone a repository');
  });

  it('a clone that works shuts the form, hands the focus back to the button and reloads; one that fails does neither', async () => {
    const steps = (clone: () => Promise<unknown>) => {
      const did: string[] = [];
      return {
        did,
        steps: {
          clone: () => {
            did.push('clone');
            return clone();
          },
          setCloning: (on: boolean) => void did.push(on ? 'busy' : 'idle'),
          unlessTyped: (shut: () => void) => shut(),
          shut: () => void did.push('shut'),
          focusOpener: () => void did.push('focus the button'),
          reload: () => void did.push('reload'),
          fail: (e: Error) => void did.push(`fail: ${e.message}`),
        },
      };
    };
    const worked = steps(async () => ({}));
    await cloneProject(worked.steps);
    // The form is gone before the focus moves, so the focus never falls to the page's body.
    expect(worked.did).toEqual(['busy', 'clone', 'shut', 'focus the button', 'reload', 'idle']);
    const failed = steps(async () => {
      throw new Error('no such repository');
    });
    await cloneProject(failed.steps);
    expect(failed.did).toEqual(['busy', 'clone', 'fail: no such repository', 'idle']);
  });
});

describe('an empty page', () => {
  it('NothingYet is a small empty nest over one sentence', () => {
    const out = html(createElement(NothingYet, { text: 'Nothing here yet.' }));
    expect(out).toMatch(
      /^<div class="empty-state"><svg class="pixel-art pixel-nest nest-sm".*<\/svg><p class="empty-state-text">Nothing here yet\.<\/p><\/div>$/,
    );
    expect(out).not.toContain('<canvas');
  });

  it('Memory with nothing remembered shows the nest and says what to do; with a fact it does not', () => {
    const rebuild = { pending: false, onPress: () => {} };
    const empty = html(createElement(MemoryView, { memories: [], actions: {} as never, rebuild }));
    expect(empty).toContain('<div class="empty-state">');
    expect(empty).toContain('Nothing remembered yet. Add a fact, or just talk to Quail.');
    const fact = { uid: 'a', text: 'Prefers tea', kind: 'preference', source: 'user', createdAt: 1, uses: 0 };
    const some = html(createElement(MemoryView, { memories: [fact] as never, actions: {} as never, rebuild }));
    expect(some).not.toContain('empty-state');
  });
});
