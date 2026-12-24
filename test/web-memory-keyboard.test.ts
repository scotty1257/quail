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
afterEach(() => {
  vi.restoreAllMocks();
  return page.close();
});
afterAll(() => vi.unstubAllGlobals());

/** Lets the owner read what the page says: a press from now on is not the second of a double press. */
function read() {
  const now = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => now() + 1000);
}

const fact = (uid: string, text: string, kind = 'fact', created = 0) =>
  ({ uid, kind, text, source: 'user', created, sensitive: false, status: 'active' }) as unknown as MemoryRecord;

/** A refusal as the engine sends it: a code beside its sentence. */
const refusal = (code: string, message: string) => Object.assign(new Error(message), { code });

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
  /** The facts no longer remembered, which the engine still knows. */
  const gone: MemoryRecord[] = [];
  /** What another device does to a fact while this page is open: nothing tells the page. */
  const elsewhere = {
    edit: (uid: string, text: string) => {
      state.facts = state.facts.map((f) => (f.uid === uid ? { ...f, text } : f));
    },
    forget: (uid: string, status = 'deleted') => {
      gone.push(...state.facts.filter((f) => f.uid === uid).map((f) => ({ ...f, status }) as MemoryRecord));
      state.facts = state.facts.filter((f) => f.uid !== uid);
    },
  };
  const matching = (query: unknown) =>
    state.facts.filter((f) => f.text.toLowerCase().includes(String(query ?? '').toLowerCase()));
  const answers: Record<string, (p: Record<string, unknown>) => unknown> = {
    'memory.list': (p) => ({ memories: matching(p.query) }),
    'memory.profile': () => ({ profile: null }),
    'memory.people': () => ({
      people: ['Ольга', 'Pepper', 'Zoë'.normalize('NFD')].map((name, id) => ({
        id,
        name,
        kind: 'person',
        memories: 1,
      })),
    }),
    'episodes.list': (p) => ({
      episodes: [
        { sessionId: 's1', title: 'Bleeding the radiators', summary: 'Heating.', at: 0 },
        { sessionId: 's2', title: 'A trip to Porto', summary: 'Trains.', at: 0 },
      ].filter((e) => !p.query || e.title.includes(String(p.query))),
    }),
    'memory.add': (p) => {
      const added = fact(`new-${calls.length}`, String(p.text), 'fact', calls.length);
      state.facts = [added, ...state.facts];
      return { memory: added };
    },
    'memory.edit': (p) => {
      if (state.refuseEdit) throw new Error(state.refuseEdit);
      const now = state.facts.find((f) => f.uid === p.uid);
      if (!now) throw refusal('notFound', 'This fact was forgotten.');
      if (p.was !== undefined && p.was !== now.text) throw refusal('stale', 'This fact changed.');
      const changed = fact(String(p.uid), String(p.text));
      state.facts = state.facts.map((f) => (f.uid === p.uid ? changed : f));
      events.push(event('edit', changed));
      return { memory: changed };
    },
    'memory.forget': (p) => {
      state.facts = state.facts.filter((f) => f.uid !== p.uid);
      return { forgotten: true };
    },
    'memory.history': (p) => ({
      memory: [...state.facts, ...gone].find((f) => f.uid === p.uid),
      events: events.filter((e) => e.record.uid === p.uid),
    }),
  };
  const request = (async (method: string, params: Record<string, unknown>) => {
    calls.push([method, params]);
    if (refusals[method]) throw new Error(refusals[method]);
    return answers[method](params);
  }) as never;
  return { request, state, calls, refusals, elsewhere };
}

const show = (request: never, query = '') =>
  page.show(createElement(MemoryPage, { request, query, onQuery: () => {} }));

/** Types `text` in the field with this name, over what it held. */
async function type(name: string, text: string) {
  const box = page.controls(name)[0];
  box.focus();
  Object.assign(box, { value: text });
  const { FakeEvent } = await import('./fake-dom');
  const { act } = await import('react');
  await act(async () => void box.dispatchEvent(new FakeEvent('input')));
}

/** Types a fact in Add a fact and presses Enter. */
async function add(text: string) {
  await type('Add a fact', text);
  await page.submit();
}

/** The words in the field with this name. */
const typed = (name: string) => (page.controls(name)[0] as unknown as { value: string } | undefined)?.value;

/** Newest first, as the engine lists them. */
const THREE = () => ['Likes tea', 'Lives in Porto', 'Rides a bike'].map((t, i) => fact('abc'[i], t, 'fact', -i));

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

describe('Edit on a fact that changes on another device meanwhile', () => {
  it('saves nothing over the other text, shows it beside what was typed, and replaces it on a second Save', async () => {
    const { request, state, elsewhere, calls } = engine(THREE());
    await show(request);
    await page.press('Edit', 0);
    elsewhere.edit('a', 'Likes coffee');
    await type('Fact', 'Likes green tea');
    page.controls('Save')[0].focus();
    await page.submit();
    expect(state.facts[0].text).toBe('Likes coffee');
    expect(typed('Fact')).toBe('Likes green tea');
    expect(page.text()).toContain('This fact changed after you opened it. Your text is not saved.');
    expect(page.text()).toContain('It now says “Likes coffee”. Save to replace it with yours, or cancel to keep it.');
    // The row itself says so too, and the focus has not moved.
    expect(page.win.document.querySelectorAll('.row-title')[0].textContent).toContain('Likes coffee');
    expect(page.focused()).toBe('Save');
    read();
    await page.submit();
    expect(state.facts[0].text).toBe('Likes green tea');
    expect(page.controls('Fact')).toHaveLength(0);
    expect(page.text()).not.toContain('This fact changed');
    const edits = calls.filter(([method]) => method === 'memory.edit').map(([, p]) => p.was);
    expect(edits).toEqual(['Likes tea', 'Likes coffee']);
  });

  it('asks again when it changed once more before the second Save', async () => {
    const { request, state, elsewhere } = engine(THREE());
    await show(request);
    await page.press('Edit', 0);
    elsewhere.edit('a', 'Likes coffee');
    await page.submit();
    elsewhere.edit('a', 'Likes cocoa');
    read();
    await page.submit();
    expect(state.facts[0].text).toBe('Likes cocoa');
    expect(page.text()).toContain('It now says “Likes cocoa”.');
  });

  it.each(['edit', 'forget'] as const)('does not take the second of two quick presses for it (%s)', async (what) => {
    const { request, state, elsewhere } = engine(THREE());
    await show(request);
    await page.press('Edit', 0);
    await type('Fact', 'Likes green tea');
    elsewhere[what]('a', what === 'edit' ? 'Likes coffee' : 'deleted');
    const left = state.facts;
    await page.submit();
    await page.submit();
    expect(state.facts).toEqual(left);
    expect(typed('Fact')).toBe('Likes green tea');
    read();
    await page.submit();
    expect(state.facts.map((f) => f.text)).toContain('Likes green tea');
  });

  it('does not take the rest of a double click, or of a held Enter, for the second Save', async () => {
    const { request, elsewhere } = engine(THREE());
    await show(request);
    await page.press('Edit', 0);
    elsewhere.edit('a', 'Likes coffee');
    await page.submit();
    const { FakeEvent } = await import('./fake-dom');
    const { act } = await import('react');
    const save = page.controls('Save')[0];
    const click = (detail: number) => Object.assign(new FakeEvent('click'), { detail });
    const presses = {
      twice: click(2),
      held: new FakeEvent('keydown', { key: 'Enter', repeat: true }),
      again: click(1),
    };
    await act(async () => {
      for (const press of Object.values(presses)) save.dispatchEvent(press);
    });
    expect(presses.twice.defaultPrevented).toBe(true);
    expect(presses.held.defaultPrevented).toBe(true);
    expect(presses.again.defaultPrevented).toBe(false);
  });

  it('keeps the form when a reload finds that the new text is not what is searched for', async () => {
    const { request, elsewhere } = engine(THREE());
    await show(request, 'tea');
    await page.press('Edit', 0);
    await type('Fact', 'Likes green tea');
    elsewhere.edit('a', 'Likes coffee');
    await add('Drinks tea at four');
    expect(typed('Fact')).toBe('Likes green tea');
    expect(page.text()).toContain('It now says “Likes coffee”.');
    // Cancel lets it go, and the row with it; the focus goes to the fact that is left.
    await page.press('Cancel');
    expect(page.text()).not.toContain('Likes coffee');
    expect(page.focused()).toBe('Edit');
  });

  it('keeps it in place when only its kind changed', async () => {
    const { request, state } = engine(THREE());
    await show(request);
    await page.press('Edit', 0);
    await type('Fact', 'Likes green tea');
    state.facts = state.facts.map((f) => (f.uid === 'a' ? { ...f, kind: 'preference' } : f));
    await add('Rows on Sundays');
    expect(typed('Fact')).toBe('Likes green tea');
    expect(page.text()).not.toContain('This fact');
    await page.press('Cancel');
    expect(page.text()).toMatch(/Preferences.*Likes tea.*Facts/);
  });
});

describe('Edit on a fact that is forgotten on another device meanwhile', () => {
  it.each([
    ['deleted', 'This fact was forgotten after you opened it. Your text is not saved.'],
    ['superseded', 'This fact was replaced by a newer one after you opened it. Your text is not saved.'],
  ])(
    'keeps the form and what was typed when the list reloads (%s), and saves it as a new fact',
    async (status, said) => {
      const { request, state, elsewhere } = engine(THREE());
      await show(request);
      await page.press('Edit', 1);
      await type('Fact', 'Lives in Lisbon');
      elsewhere.forget('b', status);
      await add('Rows on Sundays');
      expect(typed('Fact')).toBe('Lives in Lisbon');
      expect(page.text()).toContain(said);
      // The row stays where it was, between its neighbours.
      expect(page.text()).toMatch(/Likes tea.*Lives in Porto.*Rides a bike/);
      read();
      await page.press('Save as a new fact');
      page.controls('Fact')[0].focus();
      await page.submit();
      expect(state.facts.map((f) => f.text)).toEqual([
        'Lives in Lisbon',
        'Rows on Sundays',
        'Likes tea',
        'Rides a bike',
      ]);
      expect(page.controls('Fact')).toHaveLength(0);
      expect(page.text()).not.toContain('Lives in Porto');
      expect(page.text()).not.toContain('This fact was');
    },
  );

  it('says so when Save is what finds out, and Cancel takes the row away with the focus on the next one', async () => {
    const { request, state, elsewhere } = engine(THREE());
    await show(request);
    await page.press('Edit', 1);
    await type('Fact', 'Lives in Lisbon');
    elsewhere.forget('b');
    page.controls('Save')[0].focus();
    await page.submit();
    expect(typed('Fact')).toBe('Lives in Lisbon');
    expect(page.text()).toContain('This fact was forgotten after you opened it.');
    expect(page.focused()).toBe('Save as a new fact');
    await page.press('Cancel');
    expect(page.text()).not.toContain('Lives in Porto');
    expect(state.facts).toHaveLength(2);
    expect(page.focused()).toBe('Edit #2');
  });

  it('is an edit again once the fact is remembered again', async () => {
    const { request, state, elsewhere } = engine(THREE());
    await show(request);
    await page.press('Edit', 1);
    elsewhere.forget('b');
    await add('Rows on Sundays');
    expect(page.controls('Save as a new fact')).toHaveLength(1);
    state.facts = [...state.facts, fact('b', 'Lives in Porto', 'fact', -1)];
    await add('Sings');
    expect(page.controls('Save')).toHaveLength(1);
    expect(page.text()).not.toContain('This fact was');
  });

  it('says what the engine said when it can’t ask what became of the fact', async () => {
    const { request, refusals, elsewhere } = engine(THREE());
    refusals['memory.history'] = 'The connection dropped.';
    await show(request);
    await page.press('Edit', 1);
    elsewhere.edit('b', 'Lives in Faro');
    await page.submit();
    expect(page.text()).toContain('This fact changed.');
    expect(page.controls('Fact')).toHaveLength(1);
  });
});

it('takes no words that would be lost while a fact is saved or added', async () => {
  const { request } = engine(THREE());
  let answer = () => {};
  const slow = (async (method: string, params: Record<string, unknown>) => {
    if (method === 'memory.edit' || method === 'memory.add') await new Promise<void>((done) => (answer = done));
    return (request as (m: string, p: object) => Promise<unknown>)(method, params);
  }) as never;
  const readOnly = (name: string) => page.controls(name)[0].getAttribute('readonly') !== null;
  await show(slow);
  await page.press('Edit', 0);
  expect(readOnly('Fact')).toBe(false);
  await page.submit();
  expect(page.controls('Saving…')).toHaveLength(1);
  expect(readOnly('Fact')).toBe(true);
  answer();
  await show(slow);
  expect(page.controls('Fact')).toHaveLength(0);
  await add('Rows on Sundays');
  expect(readOnly('Add a fact')).toBe(true);
  answer();
  await show(slow);
  expect(readOnly('Add a fact')).toBe(false);
  expect(typed('Add a fact')).toBe('');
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

  it('finds a person whichever way an accented letter was stored or typed', async () => {
    const { request } = engine(THREE());
    for (const form of ['NFC', 'NFD']) {
      await show(request, 'ZOË'.normalize(form));
      expect(page.text()).toContain('Zoë'.normalize('NFD'));
      expect(page.text()).not.toContain('Pepper');
    }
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
