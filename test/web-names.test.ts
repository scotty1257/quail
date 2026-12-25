import { List } from '@astryxdesign/core/List';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MockupSummary } from '../src/mockup/limits';
import { attachmentFrom } from '../web/src/attachment';
import type { MockupSource } from '../web/src/mockup/link';
import { extensionsList, pluginRow, serverRow, skillRow } from './fake-extensions';
import { fakePage } from './mounted-page';

/*
 * Names the page shows among its own words: of a file, a folder, a branch, a tool, a skill, a set of mockups. Someone
 * else chose them, so each reads in the order it is written, on one line.
 */

vi.mock('@astryxdesign/core/Dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => children,
  DialogHeader: ({ title }: { title: ReactNode }) => title,
}));

/** A name that would read as `aexe.gpj` and go on under it, and how the page writes it. */
const NAME = 'a\u202Egpj.exe\nb';
const SHOWN = 'a\\u202egpj.exe\\nb';

const page = fakePage();
let views: {
  attachments: typeof import('../web/src/views/Composer').Attachments;
  thumbnail: typeof import('../web/src/views/Composer').ThumbnailFace;
  viewer: typeof import('../web/src/views/ImageViewer').ImageViewer;
  extensions: typeof import('../web/src/views/Extensions').ExtensionsView;
  project: typeof import('../web/src/views/Projects').ProjectItem;
  folders: typeof import('../web/src/views/Projects').LocalProjectsView;
  pane: typeof import('../web/src/views/Mockups').MockupsPane;
  compare: typeof import('../web/src/views/MockupCompare').MockupCompare;
  output: typeof import('../web/src/views/Conversation').LastOutput;
  shots: typeof import('../web/src/views/ScreenshotPicker').ShotGrid;
};

beforeAll(async () => {
  const composer = await import('../web/src/views/Composer');
  const projects = await import('../web/src/views/Projects');
  views = {
    attachments: composer.Attachments,
    thumbnail: composer.ThumbnailFace,
    viewer: (await import('../web/src/views/ImageViewer')).ImageViewer,
    extensions: (await import('../web/src/views/Extensions')).ExtensionsView,
    project: projects.ProjectItem,
    folders: projects.LocalProjectsView,
    pane: (await import('../web/src/views/Mockups')).MockupsPane,
    compare: (await import('../web/src/views/MockupCompare')).MockupCompare,
    output: (await import('../web/src/views/Conversation')).LastOutput,
    shots: (await import('../web/src/views/ScreenshotPicker')).ShotGrid,
  };
});
afterEach(() => page.close());
afterAll(() => vi.unstubAllGlobals());

const html = (element: ReactElement) => renderToStaticMarkup(element);
const nothing = async () => {};
/** The markup shows the name as the page writes it `times` times, and never as it came. */
function expectShown(markup: string, times: number) {
  expect(markup.split(SHOWN).length - 1).toBe(times);
  expect(markup).not.toContain('\u202E');
  expect(markup).not.toContain('exe\nb');
}

describe('a name on the page reads as it is written, on one line', () => {
  it('a project’s branch', () => {
    const project = { name: 'alpha', path: '/p/alpha', branch: NAME, dirty: false };
    const row = createElement(views.project, { project, onOpen: nothing, onRemove: nothing });
    expectShown(html(createElement(List, null, row)), 1);
  });

  it('the last tool output, which keeps its lines', () => {
    const output = { name: 'read\u202E_file', label: 'a\u202E.md', text: 'one\u202E\ntwo' };
    const markup = html(createElement(views.output, { output }));
    expect(markup).not.toContain('\u202E');
    expect(markup).toContain('read_file');
    expect(markup).toContain('one\ntwo');
  });

  it('a picture in the message box and in the viewer', () => {
    const picture = attachmentFrom('iVBORw0KGgo=', 0, NAME);
    const face = { name: NAME, src: 'data:', failed: 'data:', onBroken: () => {} };
    expectShown(html(createElement(views.thumbnail, face)), 1);
    const list = { attachments: [picture], onOpen: () => {}, onRemove: () => {} };
    expectShown(html(createElement(views.attachments, list)), 2);
    // Its title and the canvas.
    expectShown(html(createElement(views.viewer, { image: picture, onClose: () => {} })), 2);
  });

  it('a picture and a folder with an emoji or macOS’s narrow space in the name, as they are', () => {
    const name = '❤️ Screenshot at 9.38\u202fPM.png';
    const face = { name, src: 'data:', failed: 'data:', onBroken: () => {} };
    expect(html(createElement(views.thumbnail, face))).toContain(`>${name}<`);
    const folders = [{ path: `/Users/me/${name}`, mode: 'code' as const, openedAt: 0 }];
    const o = { folders, onOpen: nothing, onReveal: () => {}, onForget: nothing, onChoose: nothing };
    expect(html(createElement(views.folders, o as never))).toContain(`~/${name}`);
  });

  it('a skill that was skipped or waits, a plugin and a skipped plugin', () => {
    const list = extensionsList({
      skills: [skillRow({ name: NAME, editable: false })],
      plugins: [pluginRow({ name: NAME, problems: [] })],
      skippedPlugins: [{ id: NAME, reason: 'no name' }],
    });
    const actions = new Proxy({}, { get: () => () => new Promise(() => {}) }) as never;
    const markup = html(createElement(views.extensions, { list, actions, changed: false }));
    expect(markup).toContain(`<span class="row-title">${SHOWN}</span>`);
    expect(markup).toContain(`Use the ${SHOWN} skill`);
    expect(markup).toContain(`View the ${SHOWN} skill`);
    expect(markup).toContain(`Use the ${SHOWN} plugin`);
    expect(markup).toContain(`${SHOWN}: no name`);
    expect(markup).not.toContain('\u202E');
  });

  it('an MCP server, in its row and on its buttons', () => {
    const list = extensionsList({ servers: [serverRow({ name: NAME, editable: true })] });
    const actions = new Proxy({}, { get: () => () => new Promise(() => {}) }) as never;
    const markup = html(createElement(views.extensions, { list, actions, changed: false }));
    expect(markup).toContain(`<span class="row-title">${SHOWN} `);
    expect(markup).toContain(`Edit the ${SHOWN} server`);
    expect(markup).toContain(`Use the ${SHOWN} server`);
    expect(markup).not.toContain('\u202E');
  });

  it('a window to take a screenshot of', () => {
    const sources = [{ id: 'w1', name: NAME, kind: 'window' as const, thumbnail: '' }];
    expectShown(html(createElement(views.shots, { sources, onPick: () => {} })), 1);
  });

  it('a recent folder', () => {
    const folders = [{ path: `/Users/me/${NAME}`, mode: 'code' as const, openedAt: 0 }];
    const o = { folders, onOpen: nothing, onReveal: () => {}, onForget: nothing, onChoose: nothing };
    const markup = html(createElement(views.folders, o as never));
    expect(markup).toContain(`~/${SHOWN}`);
    expect(markup).not.toContain('\u202E');
    expect(markup).not.toContain('exe\nb');
  });

  it('a set of mockups, in the pane, its Keep form and Compare', async () => {
    const version = (letter: 'A' | 'B') => ({ letter, width: 'phone', changedAt: 1 });
    const set = { name: NAME, versions: [version('A'), version('B')] };
    const summary = { sets: [set], open: null } as unknown as MockupSummary;
    const open = vi.fn();
    const source = {
      onMockups: (fn: (m: MockupSummary) => void) => {
        fn(summary);
        return () => {};
      },
      fetchHtml: () => new Promise(() => {}),
      onPictureRequest: () => () => {},
      open,
    } as unknown as MockupSource;
    const labels = () =>
      page.win.document
        .querySelectorAll('*')
        .flatMap((n) => [n.getAttribute('aria-label'), n.getAttribute('title')])
        .filter((label) => label?.includes('gpj'));
    await page.show(createElement(views.pane, { source, onCompare: () => {} }));
    expect(page.controls(SHOWN)).toHaveLength(1);
    await page.press('Keep…');
    expect(labels()).toContain(`Keep ${SHOWN} B`);
    expect(labels()).toContain(`Mockup ${SHOWN} B`);
    expect(labels().filter((label) => label?.includes('\u202E'))).toEqual([]);
    expect(page.text()).toContain(`Save ${SHOWN} B as`);
    expect(page.text()).not.toContain('\u202E');
    await page.show(createElement(views.compare, { source, set: NAME, onClose: () => {} }));
    expect(labels()).toContain(`Compare ${SHOWN}`);
    expect(page.text()).toContain(SHOWN);
    expect(labels().filter((label) => label?.includes('\u202E'))).toEqual([]);
  });
});
