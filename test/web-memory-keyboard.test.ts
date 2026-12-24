import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MemoryRecord } from '../src/engine/protocol/results';
import { fakePage } from './mounted-page';

/*
 * The Memory page used from the keyboard, on an engine that keeps its facts in this file: where the focus is after
 * each step, what History shows, and what a search and a refused edit say.
 */

const page = fakePage();
vi.mock('@astryxdesign/core/DropdownMenu', () => ({ DropdownMenu: () => null }));
let MemoryPage: typeof import('../web/src/views/Memory').MemoryPage;
beforeAll(async () => {
  ({ MemoryPage } = await import('../web/src/views/Memory'));
});
afterEach(() => page.close());
afterAll(() => vi.unstubAllGlobals());

const fact = (uid: string, text: string, kind = 'fact') =>
  ({ uid, kind, text, source: 'user', created: 0, sensitive: false }) as unknown as MemoryRecord;

/** An engine with these facts: a list a search filters, an edit that is journalled, and a past conversation. */
function engine(facts: MemoryRecord[]) {
  const event = (op: string, record: MemoryRecord) => ({
    uid: `${op}-${record.uid}`,
    op,
    at: 0,
    origin: 'mac',
    record,
  });
  const events = facts.map((f) => event('add', f));
  const calls: [string, Record<string, unknown>][] = [];
  const state = { facts, refuseEdit: undefined as string | undefined };
  /** What the engine says when it won't do these. */
  const refusals: Record<string, string> = {};
  const matching = (query: unknown) =>
    state.facts.filter((f) => f.text.toLowerCase().includes(String(query ?? '').toLowerCase()));
  const answers: Record<string, (p: Record<string, unknown>) => unknown> = {
    'memory.list': (p) => ({ memories: matching(p.query) }),
    'memory.profile': () => ({ profile: null }),
    'memory.people': () => ({
      people: ['Ольга', 'Pepper'].map((name, id) => ({ id, name, kind: 'person', memories: 1 })),
    }),
    'episodes.list': (p) => ({
      episodes: [
        { sessionId: 's1', title: 'Bleeding the radiators', summary: 'Heating.', at: 0 },
        { sessionId: 's2', title: 'A trip to Porto', summary: 'Trains.', at: 0 },
      ].filter((e) => !p.query || e.title.includes(String(p.query))),
    }),
    'memory.add': (p) => {
      const added = fact(`new-${state.facts.length}`, String(p.text));
      state.facts = [added, ...state.facts];
      return { memory: added };
    },
    'memory.edit': (p) => {
      if (state.refuseEdit) throw new Error(state.refuseEdit);
      const changed = fact(String(p.uid), String(p.text));
      state.facts = state.facts.map((f) => (f.uid === p.uid ? changed : f));
      events.push(event('edit', changed));
      return { memory: changed };
    },
    'memory.forget': (p) => {
      state.facts = state.facts.filter((f) => f.uid !== p.uid);
      return { forgotten: true };
    },
    'memory.history': (p) => ({ events: events.filter((e) => e.record.uid === p.uid) }),
  };
  const request = (async (method: string, params: Record<string, unknown>) => {
    calls.push([method, params]);
    if (refusals[method]) throw new Error(refusals[method]);
    return answers[method](params);
  }) as never;
  return { request, state, calls, refusals };
}

const show = (request: never, query = '') =>
  page.show(createElement(MemoryPage, { request, query, onQuery: () => {} }));

/** Types a fact in Add a fact and presses Enter. */
async function add(text: string) {
  const box = page.controls('Add a fact')[0];
  box.focus();
  Object.assign(box, { value: text });
  const { FakeEvent } = await import('./fake-dom');
  const { act } = await import('react');
  await act(async () => void box.dispatchEvent(new FakeEvent('input')));
  await page.submit();
}

const THREE = () => [fact('a', 'Likes tea'), fact('b', 'Lives in Porto'), fact('c', 'Rides a bike')];

describe('Edit on a fact', () => {
  it('puts the focus in the text, and Escape gives it back to the button that opened the form', async () => {
    const { request, calls } = engine(THREE());
    await show(request);
    await page.press('Edit', 1);
    expect(page.focused()).toBe('Fact');
    const pressed = await page.key('Escape');
    expect(pressed.defaultPrevented).toBe(true);
    expect(page.controls('Fact')).toHaveLength(0);
    expect(page.focused()).toBe('Edit #2');
    expect(calls.map(([method]) => method)).not.toContain('memory.edit');
  });

  it.each(['Cancel', 'Save'])('gives the focus back after %s', async (end) => {
    const { request, state } = engine(THREE());
    await show(request);
    await page.press('Edit', 1);
    if (end === 'Save') await page.submit();
    else await page.press('Cancel');
    expect(page.controls('Fact')).toHaveLength(0);
    expect(page.focused()).toBe('Edit #2');
    expect(state.facts).toHaveLength(3);
  });

  it('leaves the focus alone when it was elsewhere as the form closed', async () => {
    const { request } = engine(THREE());
    await show(request);
    await page.press('Edit', 1);
    const cancel = page.controls('Cancel')[0];
    page.controls('Search memory')[0].focus();
    const { FakeEvent } = await import('./fake-dom');
    const { act } = await import('react');
    await act(async () => void cancel.dispatchEvent(new FakeEvent('click')));
    expect(page.focused()).toBe('Search memory');
  });

  it('keeps what was typed when the engine refuses it', async () => {
    const { request, state } = engine(THREE());
    state.refuseEdit = 'This fact was forgotten.';
    await show(request);
    await page.press('Edit', 0);
    await page.submit();
    expect(page.text()).toContain('This fact was forgotten.');
    expect(page.focused()).toBe('Fact');
  });
});

describe('Forget', () => {
  it('moves the focus to the next fact, across the headings, then to the one before', async () => {
    const { request } = engine([fact('a', 'Is called Alex', 'identity'), fact('b', 'Likes tea'), fact('c', 'Bikes')]);
    await show(request);
    await page.press('Forget', 0);
    expect(page.focused()).toBe('Edit #1');
    expect(page.text()).not.toContain('Is called Alex');
    await page.press('Forget', 1);
    expect(page.focused()).toBe('Edit');
  });

  it('moves it to Add a fact when that was the last one, but not on a touch screen, where the keyboard would rise', async () => {
    const { request } = engine([fact('a', 'Likes tea')]);
    await show(request);
    await page.press('Forget');
    expect(page.focused()).toBe('Add a fact');
    await page.close();
    page.win.matching.add('(pointer: coarse)');
    await show(engine([fact('a', 'Likes tea')]).request);
    await page.press('Forget');
    page.win.matching.delete('(pointer: coarse)');
    expect(page.focused()).toBe('nothing');
  });
});

describe('History on a fact', () => {
  it('closes on a second press', async () => {
    const { request } = engine(THREE());
    await show(request);
    await page.press('History', 0);
    expect(page.text()).toContain('Saved');
    expect(page.controls('History')[0].getAttribute('aria-expanded')).toBe('true');
    await page.press('History', 0);
    expect(page.win.document.querySelectorAll('.history')).toHaveLength(0);
    expect(page.controls('History')[0].getAttribute('aria-expanded')).toBe('false');
  });

  it('shows an edit made while it is open', async () => {
    const { request } = engine(THREE());
    await show(request);
    await page.press('History', 0);
    await page.press('Edit', 0);
    await page.submit();
    expect(page.win.document.querySelectorAll('.history')[0].textContent).toContain('Edited');
  });
});

describe('Dismiss on an error', () => {
  it('goes to Add a fact from the page’s own error', async () => {
    const { request, refusals } = engine(THREE());
    refusals['memory.add'] = 'That fact is too long.';
    await show(request);
    await add('Likes tea and much more');
    await page.press('Dismiss');
    expect(page.text()).not.toContain('That fact is too long.');
    expect(page.focused()).toBe('Add a fact');
  });

  it('goes to the text that was refused, or to the fact’s Edit when its form is closed', async () => {
    const { request, refusals } = engine(THREE());
    refusals['memory.edit'] = 'That fact is too long.';
    refusals['memory.history'] = 'The history could not be read.';
    await show(request);
    await page.press('Edit', 1);
    await page.submit();
    await page.press('Dismiss');
    expect(page.focused()).toBe('Fact');
    await page.press('Cancel');
    await page.press('History', 2);
    expect(page.text()).toContain('The history could not be read.');
    await page.press('Dismiss');
    expect(page.focused()).toBe('Edit #3');
  });
});

describe('a search', () => {
  it('leaves only the people it matches, in any case, and everyone when it is cleared', async () => {
    const { request } = engine(THREE());
    await show(request, 'ОЛЬ');
    expect(page.text()).toContain('Ольга');
    expect(page.text()).not.toContain('Pepper');
    // Someone was found, so the line over them does not say nothing was.
    expect(page.text()).toContain('No fact matches that search.');
    await show(request, 'bike');
    expect(page.text()).toContain('Rides a bike');
    expect(page.text()).not.toContain('People');
    await show(request, 'nowhere');
    expect(page.text()).toContain('Nothing in memory matches that search.');
    await show(request);
    expect(page.text()).toMatch(/Ольга.*Pepper/);
  });

  it('goes through past conversations as well as facts', async () => {
    const { request } = engine(THREE());
    await show(request, 'radiators');
    expect(page.text()).toContain('Bleeding the radiators');
    expect(page.text()).not.toContain('A trip to Porto');
    expect(page.text()).toContain('No fact matches that search.');
    expect(page.text()).not.toContain('Nothing in memory');
  });

  it('says a fact was saved when the search does not show it, until the search changes', async () => {
    const { request } = engine(THREE());
    await show(request, 'tea');
    const status = () => page.win.document.querySelector('.memory-status')?.textContent;
    await add('Prefers trains');
    expect(status()).toBe('Saved. The fact is not in the list because it does not match your search.');
    await add('Prefers green tea');
    expect(status()).toBe('');
    await add('Prefers buses');
    await show(request, 'green');
    expect(status()).toBe('');
  });
});
