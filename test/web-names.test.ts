import { List } from '@astryxdesign/core/List';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakePage } from './mounted-page';

/*
 * Names the page shows among its own words: of a branch, a tool. Someone
 * else chose them, so each reads in the order it is written, on one line.
 */

/** A name that would read as `aexe.gpj` and go on under it, and how the page writes it. */
const NAME = 'a\u202Egpj.exe\nb';
const SHOWN = 'a\\u202egpj.exe\\nb';

fakePage();
let views: {
  project: typeof import('../web/src/views/Projects').ProjectItem;
  output: typeof import('../web/src/views/Conversation').LastOutput;
};

beforeAll(async () => {
  const projects = await import('../web/src/views/Projects');
  views = {
    project: projects.ProjectItem,
    output: (await import('../web/src/views/Conversation')).LastOutput,
  };
});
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
});
