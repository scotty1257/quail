import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MemoryView } from '../web/src/views/Memory';
import { NestAction, NothingYet } from '../web/src/views/Nest';
import { cloneProject, LocalProjectsView, ProjectsPage, ProjectsView } from '../web/src/views/Projects';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const CSS = readFileSync(join(__dirname, '..', 'web', 'src', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** The last declaration of `property` in rules whose selector list names `selector` as written. */
const declared = (selector: string, property: string): string | undefined =>
  [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => m[1].split(',').some((s) => s.trim() === selector))
    .flatMap((m) => [...m[2].matchAll(/(?:^|;)\s*([\w-]+):\s*([^;]+)/g)].filter((d) => d[1] === property))
    .map((d) => d[2].trim())
    .at(-1);

/** The nest's button in a page's markup: its opening tag and what it holds. */
const nestButton = (out: string) => /<button\b([^>]*\bclass="nest-button"[^>]*)>(.*?)<\/button>/s.exec(out);

/** The element tree's nodes that carry a prop named `prop`, depth first, without rendering any component. */
function withProp(node: unknown, prop: string): { props: Record<string, unknown> }[] {
  if (Array.isArray(node)) return node.flatMap((n) => withProp(n, prop));
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const el = node as { type: unknown; props: Record<string, unknown> };
  const here = prop in el.props ? [el] : [];
  return [...here, ...withProp(el.props.children, prop)];
}

const noop = async () => {};
const never = (() => new Promise(() => {})) as never;
const projects = [{ name: 'site', path: '/srv/site', branch: 'main', dirty: false }];
const folders = [{ path: '/Users/me/notes', mode: 'work' as const, openedAt: 2 }];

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

  it('is centred, the nest translucent behind an egg that is not, and the label clear of both', () => {
    expect(declared('.nest-action', 'display')).toBe('flex');
    expect(declared('.nest-action', 'justify-content')).toBe('center');
    expect(Number(declared('.nest-button .pixel-nest', 'opacity'))).toBeGreaterThan(0.3);
    expect(Number(declared('.nest-button .pixel-nest', 'opacity'))).toBeLessThan(0.8);
    // Solid under the pointer or the keyboard's focus only: an open form does not hold it lit.
    const lit = [...CSS.matchAll(/([^{}]+)\{[^{}]*opacity:\s*1\s*;[^{}]*\}/g)]
      .flatMap((m) => m[1].split(','))
      .map((s) => s.trim())
      .filter((s) => s.includes('.pixel-nest'));
    expect(lit.sort()).toEqual(['.nest-button:focus-visible .pixel-nest', '.nest-button:hover .pixel-nest']);
    expect(declared('.nest-egg', 'opacity')).toBeUndefined();
    // The label is under the drawing: no words lie over the nest.
    expect(declared('.nest-button', 'flex-direction')).toBe('column');
    // The words wear a primary button's own colours, which Astryx pairs for contrast.
    expect(declared('.nest-label', 'background-color')).toBe('var(--color-accent)');
    expect(declared('.nest-label', 'color')).toBe('var(--color-on-accent)');
    expect(declared('.nest-label', 'position')).toBeUndefined();
    // The near wall hides the egg's foot; cut the same rows off, or a see-through wall would show them.
    expect(declared('.nest-egg', 'clip-path')).toBe('inset(0 0 calc(var(--quail-pixel) * 2) 0)');
    // The egg stays seated: lifted, it showed the flat edge where its foot is cut.
    expect(CSS).not.toMatch(/\.nest-egg\s*\{[^}]*translate/);
    // The words answer the pointer as a primary button does: Astryx's own hover and pressed overlays. Hovering is
    // only for a device that can: a tap on a touch screen would leave the nest and the words lit.
    const hovering = CSS.match(/@media \(hover: hover\) \{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(hovering).toContain('.nest-button:hover .pixel-nest');
    expect(hovering).toContain('.nest-button:hover .nest-label');
    expect(CSS.replace(hovering, '')).not.toContain('.nest-button:hover');
    expect(declared('.nest-button:hover .nest-label', 'background-image')).toBe(
      'linear-gradient(var(--color-overlay-hover), var(--color-overlay-hover))',
    );
    expect(declared('.nest-button:active .nest-label', 'background-image')).toBe(
      'linear-gradient(var(--color-overlay-pressed), var(--color-overlay-pressed))',
    );
    expect(CSS).toMatch(/\.nest-button:focus-visible\s*\{[^}]*outline:\s*var\(--focus-outline-width\)/);
  });
});

describe('the Projects page', () => {
  it("in the app its egg opens a folder: the label says so and it runs the page's own handler", () => {
    const out = html(
      createElement(LocalProjectsView, { folders, onOpen: noop, onChoose: noop, onReveal: () => {}, onForget: noop }),
    );
    expect(nestButton(out)?.[2]).toContain('<span class="nest-label">Open a folder</span>');
    expect(out).not.toContain('Clone a repository');
    // The egg comes first, then the folders.
    expect(out.indexOf('nest-action')).toBeLessThan(out.indexOf('/Users/me/notes'));
    let chosen = 0;
    const view = LocalProjectsView({
      folders,
      onOpen: noop,
      onChoose: async () => void chosen++,
      onReveal: () => {},
      onForget: noop,
    });
    const [action] = withProp(view, 'onPress');
    expect(action.props.label).toBe('Open a folder');
    (action.props.onPress as () => void)();
    expect(chosen).toBe(1);
  });

  it('in the browser its egg opens the clone form, which is shut until then', () => {
    const view = (cloneOpen: boolean) =>
      html(
        createElement(ProjectsView, {
          projects,
          cloneOpen,
          onToggleClone: () => {},
          cloning: false,
          onClone: async () => {},
          onOpen: noop,
          onRemove: noop,
        }),
      );
    const shut = view(false);
    expect(nestButton(shut)?.[2]).toContain('<span class="nest-label">Clone a repository</span>');
    expect(nestButton(shut)?.[1]).toContain('aria-expanded="false"');
    expect(shut).not.toContain('Repository address');
    expect(shut).not.toContain('Open a folder');
    expect(shut.indexOf('nest-action')).toBeLessThan(shut.indexOf('>site<'));
    const open = view(true);
    expect(nestButton(open)?.[1]).toContain('aria-expanded="true"');
    const formId = /aria-controls="([^"]+)"/.exec(nestButton(open)?.[1] ?? '')?.[1];
    expect(open).toContain(`<form id="${formId}"`);
    expect(open).toMatch(/>Repository address<\/span><\/label>/);
    expect(open).toMatch(/>Folder name \(optional\)<\/span><\/label>/);
    expect(open).toMatch(/<button[^>]*data-variant="primary"[^>]*>(?:(?!<\/button>).)*>Clone</s);
    // The form sits between the egg and the list.
    expect(open.indexOf('nest-action')).toBeLessThan(open.indexOf('<form'));
    expect(open.indexOf('<form')).toBeLessThan(open.indexOf('>site<'));
  });

  it('while a clone runs the egg says so and holds the form open, typed address and all', () => {
    let toggled = 0;
    const props = {
      projects,
      cloneOpen: true,
      onToggleClone: () => void toggled++,
      cloning: true,
      onClone: async () => {},
      onOpen: noop,
      onRemove: noop,
    };
    const out = html(createElement(ProjectsView, props));
    expect(nestButton(out)?.[2]).toContain('<span class="nest-label">Cloning…</span>');
    expect(out).toContain('<form id="clone-form"');
    const [action] = withProp(ProjectsView(props), 'onPress');
    (action.props.onPress as () => void)();
    expect(toggled).toBe(0);
  });

  it('a clone that works shuts the form, hands the focus back to the egg and reloads; one that fails does neither', async () => {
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
          shut: () => void did.push('shut'),
          focusEgg: () => void did.push('focus the egg'),
          reload: () => void did.push('reload'),
          fail: (e: Error) => void did.push(`fail: ${e.message}`),
        },
      };
    };
    const worked = steps(async () => ({}));
    await cloneProject(worked.steps);
    // The form is gone before the focus moves, so the focus never falls to the page's body.
    expect(worked.did).toEqual(['busy', 'clone', 'shut', 'focus the egg', 'reload', 'idle']);
    const failed = steps(async () => {
      throw new Error('no such repository');
    });
    await cloneProject(failed.steps);
    expect(failed.did).toEqual(['busy', 'clone', 'fail: no such repository', 'idle']);
  });

  it("pressing the browser's egg toggles the form", () => {
    let toggled = 0;
    const view = ProjectsView({
      projects,
      cloneOpen: false,
      onToggleClone: () => void toggled++,
      cloning: false,
      onClone: async () => {},
      onOpen: noop,
      onRemove: noop,
    });
    const [action] = withProp(view, 'onPress');
    expect(action.props.label).toBe('Clone a repository');
    (action.props.onPress as () => void)();
    expect(toggled).toBe(1);
  });

  it('shows the egg while the list loads, and when there is nothing yet says why between the nest and its words', () => {
    const loading = html(createElement(ProjectsPage, { request: never, onOpen: noop }));
    expect(loading).toContain('nest-button');
    expect(loading).toContain('Loading projects…');
    expect(loading).not.toContain('nest-hint');
    const none = html(
      createElement(ProjectsView, {
        projects: [],
        cloneOpen: false,
        onToggleClone: () => {},
        cloning: false,
        onClone: async () => {},
        onOpen: noop,
        onRemove: noop,
      }),
    );
    const noFolders = html(
      createElement(LocalProjectsView, {
        folders: [],
        onOpen: noop,
        onChoose: noop,
        onReveal: () => {},
        onForget: noop,
      }),
    );
    // The reason comes before the action: the drawing, then the sentence, then the words to press.
    const cases: [string, string, string][] = [
      [none, 'No projects yet. Clone a repository to work on it.', 'Clone a repository'],
      [noFolders, 'No folders yet. Open a folder to work in it.', 'Open a folder'],
    ];
    for (const [out, hint, label] of cases) {
      const [, tag, inside] = nestButton(out) ?? [];
      expect(inside).toMatch(
        new RegExp(
          `^<span class="nest-with-egg" aria-hidden="true">.*</span><span id="[^"]+" class="nest-hint">${hint}</span><span id="[^"]+" class="nest-label">${label}</span>$`,
          's',
        ),
      );
      // Named by its words alone and described by the sentence, so a screen reader says each once.
      const id = (cls: string) => new RegExp(`<span id="([^"]+)" class="${cls}"`).exec(inside ?? '')?.[1];
      expect(tag).toContain(`aria-labelledby="${id('nest-label')}"`);
      expect(tag).toContain(`aria-describedby="${id('nest-hint')}"`);
      expect(out.match(new RegExp(hint, 'g'))).toHaveLength(1);
    }
    // The page already has its nest: the empty line does not draw a second one.
    expect(none.match(/pixel-nest/g)).toHaveLength(2);
    expect(declared('.nest-hint', 'text-align')).toBe('center');
    expect(declared('.nest-hint', 'color')).toBe('var(--color-text-secondary)');
  });

  it('says nothing between the nest and its words once there is something to list', () => {
    const some = html(
      createElement(ProjectsView, {
        projects,
        cloneOpen: false,
        onToggleClone: () => {},
        cloning: false,
        onClone: async () => {},
        onOpen: noop,
        onRemove: noop,
      }),
    );
    const folderList = html(
      createElement(LocalProjectsView, { folders, onOpen: noop, onChoose: noop, onReveal: () => {}, onForget: noop }),
    );
    for (const out of [some, folderList]) {
      expect(out).not.toContain('nest-hint');
      expect(nestButton(out)?.[1]).not.toContain('aria-labelledby');
      expect(nestButton(out)?.[1]).not.toContain('aria-describedby');
    }
  });
});

describe('an empty page', () => {
  it('NothingYet is a small empty nest over one sentence', () => {
    const out = html(createElement(NothingYet, { text: 'Nothing here yet.' }));
    expect(out).toMatch(
      /^<div class="empty-state"><svg class="pixel-art pixel-nest nest-sm".*<\/svg><p class="empty-state-text">Nothing here yet\.<\/p><\/div>$/,
    );
    expect(out).not.toContain('<canvas');
    expect(declared('.nest-sm', '--quail-pixel')).toBe('calc(var(--spacing-0-5) * 1.5)');
    expect(declared('.empty-state', 'align-items')).toBe('center');
    // Centred on the column the page's fields use, not on the whole of a wide page.
    expect(declared('.empty-state', 'max-width')).toBe('var(--quail-page-width)');
    expect(declared('.empty-state-text', 'color')).toBe('var(--color-text-secondary)');
  });

  it('Memory with nothing remembered shows the nest and says what to do; with a fact it does not', () => {
    const empty = html(createElement(MemoryView, { memories: [], actions: {} as never }));
    expect(empty).toContain('<div class="empty-state">');
    expect(empty).toContain('Nothing remembered yet. Add a fact, or just talk to Quail.');
    const fact = { uid: 'a', text: 'Prefers tea', kind: 'preference', source: 'user', createdAt: 1, uses: 0 };
    const some = html(createElement(MemoryView, { memories: [fact] as never, actions: {} as never }));
    expect(some).not.toContain('empty-state');
  });
});
