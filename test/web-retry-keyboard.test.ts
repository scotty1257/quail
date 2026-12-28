import { createElement, Fragment, type ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { savedStore } from '../web/src/saved';
import { extensionsList, serverRow, skillRow } from './fake-extensions';
import { fakePage } from './mounted-page';

/*
 * Retry on a "Couldn't load…" line, pressed from the keyboard: the line goes when the load works, and the focus goes
 * to what was loaded, or to the page's search box.
 */

const page = fakePage();
vi.mock('@astryxdesign/core/DropdownMenu', () => ({ DropdownMenu: () => null }));
let views: typeof import('../web/src/views/Memory') &
  typeof import('../web/src/views/Projects') &
  typeof import('../web/src/views/Extensions') &
  typeof import('../web/src/views/ExtensionForms') &
  typeof import('../web/src/views/Document') &
  typeof import('../web/src/views/Health') &
  typeof import('../web/src/views/Settings');
beforeAll(async () => {
  views = {
    ...(await import('../web/src/views/Memory')),
    ...(await import('../web/src/views/Projects')),
    ...(await import('../web/src/views/Extensions')),
    ...(await import('../web/src/views/ExtensionForms')),
    ...(await import('../web/src/views/Document')),
    ...(await import('../web/src/views/Health')),
    ...(await import('../web/src/views/Settings')),
  };
  (await import('../web/src/focus')).keepHeldEnter(page.win as never);
});
afterEach(() => page.close());
afterAll(() => vi.unstubAllGlobals());

const project = (name: string) => ({ name, path: `/p/${name}`, branch: 'main', dirty: false, updated: 0 });
const folder = (path: string) => ({ path, mode: 'code', openedAt: 0 });

/** What the engine and the app answer once they answer. */
const ANSWERS: Record<string, unknown> = {
  'memory.list': { memories: [{ uid: 'a', kind: 'fact', text: 'Likes tea', source: 'user', created: 0 }] },
  'memory.profile': { profile: null },
  'memory.people': { people: [] },
  'episodes.list': { episodes: [] },
  'projects.list': { projects: [project('one'), project('two')] },
  'projects.glance': { projects: [] },
  'sessions.list': { sessions: [] },
  'extensions.list': extensionsList({ skills: [skillRow()], servers: [serverRow()] }),
  'config.fields': { fields: [] },
  'doctor.run': { markdown: 'No voice yet: get [the model](https://example.test/model.bin).' },
  'stats.get': { models: [] },
  recentFolders: [folder('/a/one')],
  keys: [{ name: 'TAVILY_API_KEY', source: 'none' }],
  getSkill: { description: 'Read PDFs', body: 'Do it.', file: '~/pdf/SKILL.md' },
  getServer: { name: 'one', command: 'npx', args: [], env: {}, enabled: true, trust: false },
};

/** An engine whose answer to `method` fails the first `times` it is asked. */
function engine(method: string, times = 1) {
  let left = times;
  const answer = async (asked: string) => {
    if (asked === method && left-- > 0) throw new Error('It is busy.');
    return ANSWERS[asked];
  };
  const bridge = new Proxy({}, { get: (_, name) => () => answer(String(name)) });
  const request = answer as never;
  return { request, bridge: bridge as never, saved: savedStore(request) };
}

type Engine = ReturnType<typeof engine>;
const nothing = () => {};
const PAGES: [string, string, string, (e: Engine) => ReactNode][] = [
  [
    'Memory',
    'memory.list',
    'Search memory',
    ({ request }) => createElement(views.MemoryPage, { request, query: '', onQuery: nothing }),
  ],
  [
    'Projects',
    'projects.list',
    'Search projects',
    ({ request, saved }) => createElement(views.ProjectsPage, { request, saved, onOpen: async () => {} }),
  ],
  ['the app’s keys', 'keys', 'Set', ({ bridge }) => createElement(views.KeysSection, { bridge })],
  [
    'Projects in the app',
    'recentFolders',
    'New conversation',
    ({ bridge, request, saved }) =>
      createElement(views.LocalProjectsPage, { desktop: bridge, request, saved, onOpen: async () => {} }),
  ],
  [
    'Extensions',
    'extensions.list',
    'Search extensions',
    ({ request }) => createElement(views.ExtensionsPage, { request }),
  ],
  [
    'a skill’s form',
    'getSkill',
    'Description',
    ({ bridge }) => createElement(views.SkillEditor, { skill: skillRow(), actions: bridge, onClose: nothing }),
  ],
  [
    'a skill that is only read',
    'getSkill',
    'Close',
    ({ bridge }) => createElement(views.SkillViewer, { skill: skillRow(), actions: bridge, onClose: nothing }),
  ],
  ['Health', 'doctor.run', 'Check again', ({ request }) => createElement(views.HealthPage, { request })],
  [
    'Settings',
    'config.fields',
    'Search settings',
    ({ request, bridge }) => createElement(views.SettingsPage, { request, desktop: bridge }),
  ],
];

describe('Retry, once the load works', () => {
  it.each(PAGES)('gives the focus to what was loaded or the search box: %s', async (_, method, next, view) => {
    await page.show(view(engine(method)));
    await page.press('Retry');
    expect(page.controls('Retry')).toHaveLength(0);
    expect(page.focused()).toBe(next);
  });

  it('gives it to the nearest control when nothing was loaded that can take it', async () => {
    const { request, saved } = engine('projects.list');
    const none = (async (method: string) => {
      await (request as (m: string) => Promise<unknown>)(method);
      return { projects: [] };
    }) as never;
    // A closed dialog of the page's, whose button is nearer but cannot be seen.
    const dialog = createElement('div', { hidden: true }, createElement('button', { type: 'button' }, 'Cancel'));
    const projects = createElement(views.ProjectsPage, { request: none, saved, onOpen: async () => {} });
    await page.show(createElement(Fragment, null, projects, dialog));
    await page.press('Retry');
    expect(page.win.document.activeElement?.className).toContain('nest-button');
  });

  it('gives it to Edit in a document’s window', async () => {
    vi.stubGlobal('innerWidth', 1280);
    vi.stubGlobal('addEventListener', nothing);
    vi.stubGlobal('removeEventListener', nothing);
    const reads = [
      { ok: false, error: 'It is busy.' },
      { ok: true, text: 'See [the site](https://example.test)', mtimeMs: 1 },
    ];
    const desktop = {
      readDocument: async () => reads.shift(),
      state: nothing,
      onCommand: () => nothing,
      documentEdited: nothing,
    };
    await page.show(createElement(views.DocumentPage, { path: '/a/notes.md', desktop: desktop as never }));
    await page.press('Retry');
    expect(page.controls('Retry')).toHaveLength(0);
    expect(page.focused()).toBe('Edit');
  });

  /** A document's window whose saves are answered with `answers`, in turn; it gives ⌘S. */
  async function documentWindow(answers: object[]) {
    let command: (c: { kind: string }) => void = nothing;
    const desktop = {
      readDocument: async () => ({ ok: true, text: '# Notes', mtimeMs: 1 }),
      saveDocument: async () => answers.shift(),
      state: nothing,
      onCommand: (fn: typeof command) => {
        command = fn;
        return nothing;
      },
      documentEdited: nothing,
    };
    await page.show(createElement(views.DocumentPage, { path: '/a/notes.md', desktop: desktop as never }));
    const { act } = await import('react');
    return () => act(async () => command({ kind: 'save' }));
  }

  it.each([
    ['the editor', true, 'Edit notes.md'],
    ['Edit, when the document is only read', false, 'Edit'],
  ])('goes to %s once a document that could not be saved is', async (_where, editing, next) => {
    const save = await documentWindow([
      { ok: false, error: 'The disk is full.' },
      { ok: false, error: 'The disk is still full.' },
      { ok: true, mtimeMs: 2 },
    ]);
    if (editing) await page.press('Edit');
    await save();
    expect(page.text()).toContain('The disk is full.');
    await page.press('Retry');
    expect(page.text()).toContain('The disk is still full.');
    expect(page.focused()).toBe('Retry');
    await page.press('Retry');
    expect(page.controls('Retry')).toHaveLength(0);
    expect(page.focused()).toBe(next);
  });

  it.each([
    ['readOnly', 'Cancel'],
    ['readOnly', 'Save anyway'],
    ['changed', 'Reload from disk'],
    ['changed', 'Save anyway'],
  ])('goes to the editor once the question about a %s document is answered with %s', async (kind, answer) => {
    const save = await documentWindow([
      { ok: false, ask: { kind, mtimeMs: 5 } },
      { ok: true, mtimeMs: 6 },
    ]);
    await page.press('Edit');
    await save();
    await page.press(answer);
    expect(page.controls(answer)).toHaveLength(0);
    expect(page.focused()).toBe('Edit notes.md');
  });

  it('adds no lines from the Enter that answered, still held down, and any from one pressed in the editor', async () => {
    const save = await documentWindow([
      { ok: false, ask: { kind: 'readOnly', mtimeMs: 5 } },
      { ok: true, mtimeMs: 6 },
    ]);
    const adds = async (repeat: boolean) => !(await page.key('Enter', repeat)).defaultPrevented;
    await page.press('Edit');
    // Held from the press on Edit, which opened the editor under the key.
    expect(await adds(true)).toBe(false);
    expect([await adds(false), await adds(true)]).toEqual([true, true]);
    await save();
    page.controls('Save anyway')[0].focus();
    await page.key('Enter');
    await page.press('Save anyway');
    expect(page.focused()).toBe('Edit notes.md');
    expect([await adds(true), await adds(true)]).toEqual([false, false]);
    expect((await page.key('x', true)).defaultPrevented).toBe(false);
    expect([await adds(false), await adds(true)]).toEqual([true, true]);
  });

  it('keeps the focus while the load goes on failing', async () => {
    await page.show(createElement(views.ProjectsPage, { ...engine('projects.list', 2), onOpen: async () => {} }));
    await page.press('Retry');
    expect(page.focused()).toBe('Retry');
    await page.press('Retry');
    expect(page.focused()).toBe('Search projects');
  });

  it('leaves the focus alone when it is elsewhere by then', async () => {
    let answered = nothing;
    const { request, saved } = engine('projects.list');
    const slow = (async (method: string) => {
      const reply = await (request as (m: string) => Promise<unknown>)(method);
      if (method === 'projects.list')
        await new Promise<void>((resolve) => {
          answered = resolve;
        });
      return reply;
    }) as never;
    await page.show(createElement(views.ProjectsPage, { request: slow, saved, onOpen: async () => {} }));
    await page.press('Retry');
    page.controls('Clone a repository')[0].focus();
    const { act } = await import('react');
    await act(async () => answered());
    expect(page.controls('Retry')).toHaveLength(0);
    expect(page.focused()).toBe('Clone a repository');
  });
});
