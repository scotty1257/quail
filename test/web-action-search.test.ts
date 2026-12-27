import { describe, expect, it } from 'vitest';
import { STYLES } from './page-view';
import { inPage } from './terminal-harness';

/*
 * The action search, in a real page over the real conversation page: what is under test is where the focus and the
 * keys go as a modal dialog opens and closes, which the fake document has no dialog for.
 */

/**
 * `start(o)` puts a conversation (or `route`'s page) and the search on the page, fed by hand: `ask`, `approve` and
 * `busy` are the engine's frames, `requests` what it was sent. `commands` is its answer to command.list, or what to do
 * instead of one, and `titles(query)` its answer to a search of the conversations' titles: none, unless it is given.
 * `others` are the ids of more conversations that are open. `connected(is)` drops the connection, which fails what was
 * asked and not answered, or brings it back. With `app` the page has the desktop's bridge, and `menu(kind)` is a press
 * in its menu.
 */
const ENTRY = {
  stdin: {
    contents: `
      import { createElement as h, Fragment, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { allowHeld } from './web/src/approval';
      import { Conversations } from './web/src/store';
      import { keepHeldEnter } from './web/src/focus';
      import { RequestError } from './web/src/connection';
      import { savedStore } from './web/src/saved';
      import { ActionSearch } from './web/src/views/ActionSearch';
      import { Conversation } from './web/src/views/Conversation';
      import { FindBar } from './web/src/views/Find';
      export { allowHeld };
      export async function start(o = {}) {
        const listeners = new Set();
        const menuFns = new Set();
        const requests = [];
        const log = [];
        const stateFns = new Set();
        const dropped = new Set();
        let ready = true;
        const connection = {
          isReady: () => ready,
          onSaved: () => () => {},
          onEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
          onState: (fn) => { stateFns.add(fn); fn(ready ? 'ready' : 'offline'); return () => stateFns.delete(fn); },
          onUnsure: () => () => {},
          follow: () => {},
          offers: () => false,
          capabilities: [],
          request: async (method, params) => {
            requests.push([method, params]);
            if (method === 'command.list') return o.commands ? o.commands() : new Promise(() => {});
            if (method === 'command.invoke') return new Promise(() => {});
            if (method === 'sessions.list') {
              const drop = new Promise((_, fail) => dropped.add(() => fail(new RequestError('offline', 'Dropped.'))));
              return { sessions: (await Promise.race([o.titles?.(params.query), drop])) ?? [] };
            }
            if (method === 'session.live') return { sessions: [], roots: ['/home/me'] };
            return method === 'session.open' ? { sessionId: params.cwd ?? 's', mode: 'code', model: 'm', title: 'T' } : {};
          },
        };
        const conversations = new Conversations(connection);
        const saved = savedStore(connection.request);
        await conversations.open({});
        for (const cwd of o.others ?? []) await conversations.open({ cwd });
        let seq = 0;
        const frame = (controller) => {
          const f = { kind: 'event', sessionId: 's', seq: ++seq, controller };
          for (const fn of [...listeners]) fn(f);
        };
        const desktop = o.app
          ? {
              onCommand: (fn) => { menuFns.add(fn); return () => menuFns.delete(fn); },
              chooseFolder: async () => '/work/site',
              recentFolders: async () => [{ path: '/work/site', mode: 'work' }],
            }
          : undefined;
        keepHeldEnter(window);
        let show;
        function Page() {
          const [route, setRoute] = useState(o.route ?? { page: 'conversation', id: 's' });
          show = setRoute;
          return h(Fragment, null,
            route.page === 'conversation' ? h(Conversation, { connection, conversations, sessionId: route.id }) : h('p', null, 'Another page'),
            h(ActionSearch, {
              route, connection, conversations, saved, desktop,
              go: (to) => { log.push(['go', to]); setRoute(to); },
              menu: (c) => log.push(['menu', c]),
              fail: (m) => log.push(['fail', m]),
            }),
            desktop && h(FindBar, { desktop }),
          );
        }
        const at = document.createElement('div');
        document.body.append(at);
        createRoot(at).render(h(Page));
        return {
          requests, log,
          show: (route) => show(route),
          connected: (is) => {
            ready = is;
            if (!is) for (const drop of dropped) drop();
            dropped.clear();
            for (const fn of [...stateFns]) fn(is ? 'ready' : 'offline');
          },
          menu: (kind) => { for (const fn of [...menuFns]) fn({ kind }); },
          busy: (busy = true) => frame({ kind: 'status.changed', mode: 'code', model: 'm', auto: false, planMode: false, busy }),
          ask: (promptId, title, labels, type = 'pick') =>
            frame({ kind: 'prompt.requested', promptId, type, title, items: labels.map((label) => ({ label, value: label.toLowerCase() })) }),
          approve: (decisionId) =>
            frame({ kind: 'approval.requested', decisionId, tool: 'run_command', label: 'ls', command: 'ls', risk: 'exec', choices: ['yes', 'no'] }),
        };
      }`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  loader: { '.css': 'empty' as const },
};

/** Opens the search, types, presses keys and buttons as someone would, and reads what is on the page. */
const HELPERS = `
  document.documentElement.setAttribute('data-astryx-theme', 'neutral');
  const dialog = () => document.querySelector('dialog.action-search[open]');
  const field = () => dialog()?.querySelector('input');
  const rows = () => [...(dialog()?.querySelectorAll('[role="option"]') ?? [])].map((r) => r.querySelector('.menu-name').textContent);
  const marked = () => dialog()?.querySelector('[aria-selected="true"] .menu-name')?.textContent;
  const note = () => dialog()?.querySelector('[role="status"]').textContent;
  const box = () => document.querySelector('.composer-text');
  const card = () => document.querySelector('.prompt');
  /** What has the focus, by the names this file goes by. */
  const focused = () => {
    const at = document.activeElement;
    if (!at || at === document.body) return 'nothing';
    if (at === box()) return 'message box';
    if (at === field()) return 'search';
    return card()?.contains(at) ? 'question' : at.id || at.textContent;
  };
  const press = (key, o = {}) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...o });
    (document.activeElement ?? document.body).dispatchEvent(e);
    return e;
  };
  const write = (el, text) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const type = async (text) => { write(field(), text); await wait(); };
  const find = async () => { const e = press('p', { metaKey: true }); await wait(); return e; };
  /** A whole press of the primary button, as the browser reports one: \`count\` is its place in a double click. */
  const click = (el, count = 1) => {
    const o = { bubbles: true, cancelable: true, button: 0, detail: count };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...o, isPrimary: true }));
    if (el.dispatchEvent(new MouseEvent('mousedown', o))) el.focus?.();
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
  };
  const later = () => new Promise((r) => setTimeout(r, 500));
  const soon = () => new Promise((r) => setTimeout(r, 30));
  const headings = () => [...(dialog()?.querySelectorAll('.menu-heading') ?? [])].map((h) => h.textContent);
  /** Gives the engine's latest search of the titles its answer (HELD_TITLES). */
  const answer = (sessions) => window.answers.at(-1)(sessions);
`;

/** An engine that finds titles when the test says so: `answer(rows)`, or one of `window.answers` for an older search. */
const HELD_TITLES = '{ titles: () => new Promise((done) => (window.answers ??= []).push(done)) }';

// biome-ignore lint/suspicious/noExplicitAny: a page script returns any JSON value, as in test/terminal-harness.ts
const page = (script: string, o: { start?: string; size?: { width: number; height: number } } = {}): Promise<any> =>
  inPage({
    entry: ENTRY,
    body: '<button id="other">Other</button>',
    css: STYLES,
    size: o.size,
    focused: true,
    script: `${HELPERS}
      const p = await T.start(${o.start ?? '{}'});
      await wait();
      const sent = (method) => p.requests.filter(([m]) => m === method).map(([, params]) => params);
      const lines = () => sent('command.invoke').map((c) => c.line);
      ${script}`,
  });

describe.runIf(process.platform === 'darwin')('the action search', () => {
  it('opens on ⌘P with every page and built-in before the engine answers, narrows, moves round and closes', async () => {
    const got = await page(`
      box().focus();
      const key = await find();
      const opened = { taken: key.defaultPrevented, focus: focused(), rows: rows(), marked: marked(), headings: dialog().querySelectorAll('[role="group"]').length };
      const combobox = () => {
        const f = field();
        return [f.getAttribute('role'), f.getAttribute('aria-expanded'), document.getElementById(f.getAttribute('aria-activedescendant'))?.querySelector('.menu-name').textContent];
      };
      const atFirst = combobox();
      press('ArrowUp'); await wait();
      const last = [marked(), rows().at(-1)];
      press('ArrowDown'); await wait();
      const round = marked();
      await type('compact');
      const typed = { first: rows()[0], marked: marked(), headings: dialog().querySelectorAll('[role="group"]').length };
      await type('zzqx');
      const none = { rows: rows(), note: note(), combobox: combobox() };
      press('Enter'); await wait();
      const afterEnter = { open: !!dialog(), did: [p.log.length, lines().length] };
      press('Escape'); await wait();
      const closed = { open: !!dialog(), focus: focused() };
      await find(); await find();
      return { opened, atFirst, last, round, typed, none, afterEnter, closed, again: !!dialog() };
    `);
    expect(got.opened).toMatchObject({ taken: true, focus: 'search', marked: 'New conversation' });
    expect(got.opened.rows).toEqual(expect.arrayContaining(['Settings', 'Health', 'Changes', 'Change model']));
    expect(got.opened.headings).toBeGreaterThan(5);
    expect(got.atFirst).toEqual(['combobox', 'true', 'New conversation']);
    expect(got.last[0]).toBe(got.last[1]);
    expect(got.round).toBe('New conversation');
    expect(got.typed).toEqual({ first: 'Compact the conversation', marked: 'Compact the conversation', headings: 0 });
    expect(got.none).toEqual({
      rows: [],
      note: 'No action or conversation matches',
      combobox: ['combobox', 'false', null],
    });
    // Nothing matches, so Enter does nothing and the search stays.
    expect(got.afterEnter).toEqual({ open: true, did: [0, 0] });
    expect(got.closed).toEqual({ open: false, focus: 'message box' });
    expect(got.again).toBe(false);
  }, 60_000);

  it('adds your own commands when the engine answers, without moving what Enter would run', async () => {
    const got = await page(
      `
      await find();
      await type('perf');
      const before = rows();
      for (const answer of window.answers) answer();
      await wait();
      return { before, rows: rows(), marked: marked() };
    `,
      {
        start: `{ commands: () => new Promise((done) => {
          (window.answers ??= []).push(() => done({
            commands: [{ name: '/perf', aliases: [], help: 'Show cache reuse' }],
            own: [{ name: '/perf-report', help: 'Write it up', source: 'skill', needsWords: false }],
          }));
        }) }`,
      },
    );
    expect(got.before).toEqual(['Show speed and cache reuse']);
    // It is the better match, so it goes in above the row that Enter was about to take.
    expect(got.rows).toEqual(['/perf-report', 'Show speed and cache reuse']);
    expect(got.marked).toBe('Show speed and cache reuse');
  }, 60_000);

  it('keeps the pages and the built-ins when the engine refuses its list', async () => {
    const got = await page(`await find(); return rows();`, {
      start: `{ commands: () => { throw new Error('Not now.'); } }`,
    });
    expect(got).toEqual(expect.arrayContaining(['Conversations', 'Change model', 'Compact the conversation']));
  }, 60_000);

  it('runs a command past a message half written, and its question takes the keyboard', async () => {
    const got = await page(`
      write(box(), 'half a thought');
      box().focus();
      await find();
      await type('change model');
      press('Enter');
      // The same Enter, held down, and pressed twice.
      press('Enter', { repeat: true });
      press('Enter');
      press('Enter', { repeat: true });
      await wait();
      const ran = { open: !!dialog(), lines: lines(), turns: sent('turn.submit'), text: box().value, focus: focused() };
      p.ask('q', 'Model', ['One', 'Two']);
      await wait();
      const asked = { focus: focused(), answers: sent('prompt.answer') };
      await later();
      press('ArrowDown'); await wait();
      return { ran, asked };
    `);
    expect(got.ran).toEqual({
      open: false,
      lines: ['/model'],
      turns: [],
      text: 'half a thought',
      focus: 'message box',
    });
    expect(got.asked).toEqual({ focus: 'question', answers: [] });
  }, 60_000);

  it('leaves an approval that waits unanswered, whatever is pressed in it, and gives its keys back after', async () => {
    const got = await page(`
      p.approve('d1');
      await later();
      box().focus();
      await find();
      const held = T.allowHeld();
      const allow = press('Enter', { metaKey: true }); await wait();
      const allowed = { taken: allow.defaultPrevented, open: !!dialog(), answers: sent('decision.answer') };
      press('Escape'); press('Escape', { repeat: true }); await wait();
      const escaped = { open: !!dialog(), answers: sent('decision.answer') };
      // One that arrives while it is open takes no focus from it either.
      await find();
      p.approve('d2'); await wait();
      const arrived = focused();
      press('Escape'); await wait();
      const free = T.allowHeld();
      await later();
      press('Enter', { metaKey: true }); await wait();
      return { held, allowed, escaped, arrived, free, answers: sent('decision.answer') };
    `);
    expect(got.held).toBe(true);
    expect(got.allowed).toEqual({ taken: true, open: true, answers: [] });
    expect(got.escaped).toEqual({ open: false, answers: [] });
    expect(got.arrived).toBe('search');
    expect(got.free).toBe(false);
    // The key works again once the search has closed, so what held it back was the search.
    expect(got.answers).toHaveLength(1);
  }, 60_000);

  it('keeps a second press off the button it had the focus from, and off what lies under the row', async () => {
    const got = await page(`
      const other = document.getElementById('other');
      let pressed = 0;
      other.addEventListener('click', () => pressed++);
      let keys = 0;
      other.addEventListener('keydown', (e) => e.key === 'Enter' && keys++);
      other.focus();
      await find();
      await type('compact');
      press('Enter');
      const back = focused();
      const second = press('Enter');
      const byKey = { back, dropped: second.defaultPrevented, keys };
      await later();
      await find();
      await type('compact');
      click(dialog().querySelector('[role="option"]'));
      click(other, 2);
      const byMouse = pressed;
      other.click();
      const byPage = pressed;
      await later();
      click(other);
      return { byKey, byMouse, byPage, after: pressed, lines: lines() };
    `);
    expect(got.byKey).toEqual({ back: 'other', dropped: true, keys: 0 });
    expect(got.byMouse).toBe(0);
    // A click the page makes itself (a file being saved) still lands.
    expect(got.byPage).toBe(1);
    expect(got.after).toBe(2);
    expect(got.lines).toEqual(['/compact', '/compact']);
  }, 60_000);

  it('picks nothing with an input method’s Enter, and leaves it its Escape', async () => {
    const got = await page(`
      await find();
      await type('compact');
      press('Enter', { isComposing: true, keyCode: 229 });
      press('Escape', { isComposing: true, keyCode: 229 });
      await wait();
      return { open: !!dialog(), typed: field()?.value, lines: lines() };
    `);
    expect(got).toEqual({ open: true, typed: 'compact', lines: [] });
  }, 60_000);

  it('asks for a new title in the same box, goes back on Esc and runs it with the words', async () => {
    const got = await page(`
      await find();
      await type('rename');
      press('Enter'); press('Enter'); press('Enter', { repeat: true }); await wait();
      const label = dialog().querySelector('label')?.textContent;
      const asking = { label, focus: focused(), rows: rows(), note: note(), lines: lines(), role: field().getAttribute('role') };
      press('Escape'); await wait();
      const back = { open: !!dialog(), typed: field().value, marked: marked() };
      press('Enter'); await wait();
      await type('  Parser fixes ');
      press('Enter'); await wait();
      return { asking, back, open: !!dialog(), lines: lines() };
    `);
    expect(got.asking).toMatchObject({ focus: 'search', rows: [], lines: [], role: null });
    expect(got.asking.label).toContain('New title');
    expect(got.asking.note).toBe('Rename the conversation: press Enter to run it, or Esc to go back.');
    expect(got.back).toEqual({ open: true, typed: 'rename', marked: 'Rename the conversation' });
    expect(got.open).toBe(false);
    expect(got.lines).toEqual(['/rename Parser fixes']);
  }, 60_000);

  it('gives the keyboard to the message box when nothing had it, and leaves a question alone when pressed beside', async () => {
    const got = await page(`
      p.ask('q', 'Model', ['One', 'Two']);
      await wait();
      document.activeElement.blur();
      await find();
      const over = focused();
      click(dialog()); await wait();
      return { over, open: !!dialog(), focus: focused(), answers: sent('prompt.answer'), question: !!card() };
    `);
    expect(got).toEqual({ over: 'search', open: false, focus: 'message box', answers: [], question: true });
  }, 60_000);

  it('does nothing on Enter once the highlighted action has gone, until another is chosen', async () => {
    const got = await page(`
      p.busy(); await wait();
      await find();
      await type('sto');
      const before = marked();
      p.busy(false); await wait();
      const left = { rows: rows().length > 0, marked: marked() ?? 'none', active: field().getAttribute('aria-activedescendant') };
      press('Enter'); await wait();
      const entered = { open: !!dialog(), did: [p.log.length, lines().length] };
      press('ArrowDown'); await wait();
      const down = marked() === rows()[0];
      await type('compact');
      return { before, left, entered, down, typed: marked() };
    `);
    expect(got.before).toBe('Stop');
    expect(got.left).toEqual({ rows: true, marked: 'none', active: null });
    expect(got.entered).toEqual({ open: true, did: [0, 0] });
    expect(got.down).toBe(true);
    expect(got.typed).toBe('Compact the conversation');
  }, 60_000);

  it('keeps the second press of a double Escape, and of a double click beside it, from the page', async () => {
    const got = await page(`
      p.approve('d1'); await later();
      await find();
      press('Escape');
      const again = press('Escape').defaultPrevented; await wait();
      const escaped = { open: !!dialog(), again, answers: sent('decision.answer') };
      await later();
      const other = document.getElementById('other');
      let pressed = 0;
      other.addEventListener('click', () => pressed++);
      await find();
      click(dialog()); click(other, 2); await wait();
      const beside = { open: !!dialog(), pressed };
      await later();
      document.activeElement.blur();
      press('Escape'); await wait();
      return { escaped, beside, answers: sent('decision.answer').length };
    `);
    expect(got.escaped).toEqual({ open: false, again: true, answers: [] });
    expect(got.beside).toEqual({ open: false, pressed: 0 });
    // A later Escape is the approval's again.
    expect(got.answers).toBe(1);
  }, 60_000);

  it('stays open when the action that asks for words is double-clicked, and all of it holds the focus', async () => {
    const got = await page(`
      await find();
      const rename = [...dialog().querySelectorAll('[role="option"]')].find((r) => r.textContent.startsWith('Rename'));
      click(rename);
      await new Promise(requestAnimationFrame);
      // The list has gone from under the pointer, so the second press is beside the box.
      click(dialog(), 2); await wait();
      const asking = { open: !!dialog(), label: dialog()?.querySelector('label')?.textContent };
      const at = dialog().getBoundingClientRect();
      const edge = document.elementFromPoint(at.left + 4, at.top + at.height / 2);
      return { asking, edge: edge.className };
    `);
    expect(got.asking.open).toBe(true);
    expect(got.asking.label).toContain('New title');
    expect(got.edge).toBe('action-box');
  }, 60_000);

  it('goes to a page, stops through the menu, and closes when another page comes up under it', async () => {
    const got = await page(`
      p.busy(); await wait();
      await find();
      await type('stop');
      const stop = marked();
      press('Enter'); await wait();
      await later();
      await find();
      p.show({ page: 'health' }); await wait();
      const turned = !!dialog();
      p.show({ page: 'conversation', id: 's' }); await wait();
      const back = !!dialog();
      await find();
      await type('settings');
      press('Enter'); await wait();
      await later();
      await find();
      const elsewhere = rows();
      return { stop, turned, back, log: p.log, elsewhere };
    `);
    expect(got.stop).toBe('Stop');
    expect([got.turned, got.back]).toEqual([false, false]);
    expect(got.log).toEqual([
      ['menu', { kind: 'stop' }],
      ['go', { page: 'settings' }],
    ]);
    // No message box there, so no commands: only pages.
    expect(got.elsewhere).toContain('Conversations');
    expect(got.elsewhere).not.toContain('Change model');
  }, 60_000);

  it('does not open over another dialog, nor on a page for signing in, where ⌘P prints', async () => {
    const got = await page(`
      const over = document.createElement('dialog');
      document.body.append(over);
      over.showModal();
      await find();
      const covered = !!dialog();
      over.close();
      p.show({ page: 'approve' }); await wait();
      const key = await find();
      return { covered, open: !!dialog(), taken: key.defaultPrevented };
    `);
    expect(got).toEqual({ covered: false, open: false, taken: false });
  }, 60_000);

  it('is the menu’s in the app: the page takes no key, only its repeats, and has the app’s own actions', async () => {
    const got = await page(
      `
      box().focus();
      const key = await find();
      const byKey = { open: !!dialog(), taken: key.defaultPrevented, repeat: press('p', { metaKey: true, repeat: true }).defaultPrevented };
      p.menu('findAction'); await wait();
      const opened = { open: !!dialog(), keys: [...dialog().querySelectorAll('.menu-key')].slice(0, 3).map((k) => k.textContent) };
      p.menu('findAction'); await wait();
      const closed = !dialog();
      p.menu('findAction'); await wait();
      await type('find in');
      press('Enter'); await wait();
      const finding = document.activeElement === document.querySelector('.find-bar input');
      await later();
      p.menu('findAction'); await wait();
      await type('open folder');
      press('Enter'); await wait();
      return { byKey, opened, closed, finding, log: p.log };
    `,
      { start: '{ app: true }' },
    );
    expect(got.byKey).toEqual({ open: false, taken: false, repeat: true });
    expect(got.opened.open).toBe(true);
    expect(got.opened.keys).toContain('⌘N');
    expect(got.closed).toBe(true);
    expect(got.finding).toBe(true);
    expect(got.log).toEqual([['menu', { kind: 'openFolder', path: '/work/site', mode: 'work' }]]);
  }, 60_000);

  it('fits a narrow window, and scrolls inside itself to the highlighted row', async () => {
    const got = await page(
      `
      press('p', { metaKey: true });
      await new Promise(requestAnimationFrame);
      // Pressed while the dialog still grows to its size, and measured once it has come to rest.
      press('ArrowUp');
      await new Promise(requestAnimationFrame);
      await Promise.allSettled(document.getAnimations().map((a) => a.finished));
      const inside = (el, o) => { const a = el.getBoundingClientRect(); const b = o.getBoundingClientRect(); return a.top >= b.top - 1 && a.bottom <= b.bottom + 1 && a.left >= b.left - 1 && a.right <= b.right + 1; };
      const at = dialog().getBoundingClientRect();
      const fits = at.left >= 0 && at.right <= innerWidth && at.top >= 0 && at.bottom <= innerHeight;
      const list = dialog().querySelector('.action-list');
      const wide = list.scrollWidth <= list.clientWidth;
      const keys = [...list.querySelectorAll('.menu-option')].every((r) => [...r.children].every((c) => c.getBoundingClientRect().right <= r.getBoundingClientRect().right + 1));
      const shows = inside(list.querySelector('.menu-selected'), list);
      const before = at.top;
      await type('health');
      const moved = dialog().getBoundingClientRect().top - before;
      return { fits, wide, keys, shows, moved };
    `,
      { size: { width: 320, height: 480 } },
    );
    expect(got).toEqual({ fits: true, wide: true, keys: true, shows: true, moved: 0 });
  }, 60_000);

  it('lists the conversations a title finds over the actions, and goes to the one Enter is pressed on', async () => {
    const got = await page(
      `
      await find();
      await type('model');
      const named = { headings: headings(), marked: marked() };
      await type('mode');
      const list = dialog().querySelector('[role="listbox"]');
      const found = {
        headings: headings(), label: list.getAttribute('aria-label'), rows: rows().slice(0, 3), marked: marked(),
        meta: dialog().querySelector('.menu-key').textContent, markup: list.querySelectorAll('b').length,
      };
      const asked = sent('sessions.list');
      press('Enter');
      press('Enter'); press('Enter', { repeat: true });
      await wait();
      return { named, found, asked, log: p.log, open: !!dialog(), turns: sent('turn.submit'), lines: lines() };
    `,
      {
        start: `{ titles: () => [
          { id: 'c1', title: '<b>Mode</b>\\nl trains', cwd: '/work/site', updated: Date.now() - 86400000 },
          { id: 'c2', title: 'Which models', cwd: '/home/me', updated: 2 },
          { id: 'c3', title: 'Which models', cwd: '/home/me', updated: 1 },
        ] }`,
      },
    );
    // /model is what was typed, so its action keeps the first place, and Enter.
    expect(got.named).toEqual({ headings: ['Actions', 'Conversations'], marked: 'Change model' });
    expect(got.found).toMatchObject({
      headings: ['Conversations', 'Actions'],
      label: 'Conversations and actions',
      rows: ['<b>Mode</b> l trains', 'Which models', 'Which models'],
      marked: '<b>Mode</b> l trains',
      markup: 0,
    });
    expect(got.found.meta).toMatch(/^site, Yesterday, \d/);
    expect(got.asked[0]).toEqual({ query: 'model', titles: true, limit: 6 });
    // Once, though Enter was pressed twice and held.
    expect(got.log).toEqual([['go', { page: 'conversation', id: 'c1' }]]);
    expect([got.open, got.turns, got.lines]).toEqual([false, [], []]);
  }, 60_000);

  it.each([
    [0, 0],
    [90, 0],
    [90, 30],
    [90, 80],
    [150, 0],
  ])(
    'opens the first row once, however long the engine takes: it answers after %i ms, and Enter came at %i',
    async (answers, at) => {
      const got = await page(
        `
        const ms = (n) => new Promise((r) => setTimeout(r, n));
        await find();
        write(field(), 'comp');
        const early = { marked: marked() ?? 'none', rows: rows().includes('Compact the conversation'), note: note() };
        if (${at}) await ms(${at});
        press('Enter');
        // Held down until after the row has opened.
        for (let i = 0; i < 10; i++) { await ms(20); press('Enter', { repeat: true }); }
        const opened = p.log.length;
        // And once more, by someone who thought it was lost.
        press('Enter');
        await ms(200);
        return { early, opened, open: !!dialog(), log: p.log, lines: lines(), turns: sent('turn.submit') };
      `,
        {
          start: `{ others: ['c1'], titles: () => new Promise((done) =>
            setTimeout(() => done([{ id: 'c1', title: 'Compare ferries', cwd: '/w', updated: 1 }]), ${answers})) }`,
        },
      );
      // The actions show at once, and none is highlighted, because a conversation may still come above them.
      expect(got.early).toEqual({ marked: 'none', rows: true, note: '' });
      expect(got.opened).toBe(1);
      expect(got.log).toEqual([['go', { page: 'conversation', id: 'c1' }]]);
      expect([got.open, got.lines, got.turns]).toEqual([false, [], []]);
    },
    60_000,
  );

  it('runs the first action for a held Enter when no answer comes, and waits no more until one does', async () => {
    const got = await page(
      `
      await find();
      write(field(), 'comp');
      const start = performance.now();
      press('Enter');
      while (dialog() && performance.now() - start < 3000) await soon();
      const waited = performance.now() - start;
      await wait();
      const first = lines();
      await later();
      // Opened again, it does not wait for an engine that kept it waiting.
      await find();
      write(field(), 'comp'); await wait();
      const again = marked();
      press('Enter'); await wait();
      const second = { open: !!dialog(), lines: lines() };
      await later();
      await find();
      write(field(), 'comp'); await wait();
      answer([{ id: 'c1', title: 'Compare ferries', cwd: '/w', updated: 1 }]); await soon();
      // It has answered: the next words wait for it again.
      write(field(), 'compa');
      write(field(), 'the'); await wait();
      return { waited, first, again, second, then: marked() ?? 'none', log: p.log };
    `,
      { start: HELD_TITLES },
    );
    expect(got.waited).toBeGreaterThan(400);
    expect(got.waited).toBeLessThan(1500);
    expect(got.first).toEqual(['/compact']);
    expect(got.again).toBe('Compact the conversation');
    expect(got.second).toEqual({ open: false, lines: ['/compact', '/compact'] });
    expect([got.then, got.log]).toEqual(['none', []]);
  }, 60_000);

  it('does not wait with an action typed by its whole name, which is first whatever is found', async () => {
    const got = await page(
      `
      await find();
      write(field(), 'settings');
      const named = marked();
      press('Enter');
      return { named, open: !!dialog(), log: p.log };
    `,
      { start: HELD_TITLES },
    );
    expect(got).toEqual({ named: 'Settings', open: false, log: [['go', { page: 'settings' }]] });
  }, 60_000);

  it('drops a held Enter for whatever is done before the engine answers', async () => {
    const got = await page(
      `
      const found = [{ id: 'c1', title: 'Compare ferries', cwd: '/w', updated: 1 }];
      const point = (el, type) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
      const other = document.createElement('dialog');
      other.innerHTML = '<button>Reload</button>';
      document.body.append(other);
      const between = {
        nothing: () => {},
        edit: () => { write(field(), 'compa'); },
        'edit and back': () => { write(field(), 'compa'); write(field(), 'comp'); },
        'an arrow down': () => press('ArrowDown'),
        'an arrow in the words': () => press('ArrowLeft'),
        hover: () => point(dialog().querySelector('[role="option"]'), 'mousemove'),
        'a click in the box': () => point(field(), 'mousedown'),
        Escape: () => press('Escape'),
        'the key that opened it': () => press('p', { metaKey: true }),
        'another page': () => p.show({ page: 'health' }),
        'another dialog': () => other.showModal(),
      };
      const did = {};
      for (const [name, act] of Object.entries(between)) {
        p.show({ page: 'conversation', id: 's' }); await wait();
        await find();
        write(field(), 'comp');
        press('Enter');
        const before = p.log.length + lines().length;
        await act(); await wait();
        answer(found);
        await soon();
        did[name] = p.log.length + lines().length - before;
        other.close();
        await wait();
        if (dialog()) press('Escape');
        await later();
      }
      return did;
    `,
      { start: `{ others: ['c1'], ...${HELD_TITLES} }` },
    );
    const { nothing, ...others } = got;
    expect(nothing).toBe(1);
    expect(Object.keys(others)).toHaveLength(10);
    expect(Object.entries(others).filter(([, count]) => count !== 0)).toEqual([]);
  }, 60_000);

  it('asks for the words of a held Enter first when the first row needs some', async () => {
    const got = await page(
      `
      await find();
      write(field(), 'rena');
      press('Enter');
      answer([]);
      await soon();
      const asked = { note: note(), words: field().value };
      press('Enter'); await wait();
      return { asked, open: !!dialog(), lines: lines() };
    `,
      { start: HELD_TITLES },
    );
    expect(got.asked).toEqual({
      note: 'Rename the conversation: press Enter to run it, or Esc to go back.',
      words: '',
    });
    expect([got.open, got.lines]).toEqual([true, []]);
  }, 60_000);

  it('waits for nothing while the connection is down, and asks for the last words alone once it is back', async () => {
    const got = await page(
      `
      const queries = () => sent('sessions.list').map((q) => q.query);
      const folders = () => sent('session.live').length;
      await find();
      write(field(), 'comp');
      press('Enter');
      const held = lines().length;
      p.connected(false);
      await soon();
      const cut = { held, open: !!dialog(), lines: lines(), asked: queries() };
      await later();
      const folderAsks = folders();
      await find();
      for (const words of ['c', 'co', 'com', 'comp']) { write(field(), words); await wait(); }
      const down = { marked: marked(), asked: queries().length, folders: folders() - folderAsks };
      p.connected(true); await wait();
      const back = { asked: queries(), marked: marked() };
      answer([{ id: 'c1', title: 'Compare ferries', cwd: '/w', updated: 1 }]); await soon();
      const answered = { first: rows()[0], marked: marked() };
      // Closed over a dropped search, nothing is asked again.
      write(field(), 'zoo'); await wait();
      const count = queries().length;
      p.connected(false); await wait();
      press('Escape'); await wait();
      p.connected(true); await soon();
      return { cut, down, back, answered, closed: queries().length - count };
    `,
      { start: HELD_TITLES },
    );
    expect(got.cut).toEqual({ held: 0, open: false, lines: ['/compact'], asked: ['comp'] });
    expect(got.down).toEqual({ marked: 'Compact the conversation', asked: 1, folders: 0 });
    expect(got.back).toEqual({ asked: ['comp', 'comp'], marked: 'Compact the conversation' });
    expect(got.answered).toEqual({ first: 'Compare ferries', marked: 'Compact the conversation' });
    expect(got.closed).toBe(0);
  }, 60_000);

  it('gives the keyboard to the actions when the engine is slow, and what it then finds moves no highlight', async () => {
    const got = await page(
      `
      await find();
      write(field(), 'comp');
      await later(); await wait();
      const waited = marked();
      answer([{ id: 'c1', title: 'Compare ferries', cwd: '/w', updated: 1 }]);
      await soon();
      const late = { first: rows()[0], marked: marked() };
      press('Enter'); await wait();
      const entered = { log: p.log, lines: lines() };
      await later();
      // One chosen with an arrow before the answer stays chosen too.
      await find();
      write(field(), 'the');
      press('ArrowDown'); await soon(); press('ArrowDown'); await soon();
      const chosen = [marked(), rows()[1]];
      answer([{ id: 'c1', title: 'The ferries', cwd: '/w', updated: 1 }]);
      await soon();
      return { waited, late, entered, chosen, after: [rows()[0], marked()] };
    `,
      { start: HELD_TITLES },
    );
    expect(got.waited).toBe('Compact the conversation');
    expect(got.late).toEqual({ first: 'Compare ferries', marked: 'Compact the conversation' });
    expect(got.entered).toEqual({ log: [], lines: ['/compact'] });
    expect(got.chosen[0]).toBe(got.chosen[1]);
    expect(got.after).toEqual(['The ferries', got.chosen[0]]);
  }, 60_000);

  it('drops an answer for words typed over, and asks nothing for a command or for letters it knows about', async () => {
    const got = await page(
      `
      await find();
      write(field(), 'fer');
      const first = window.answers.at(-1);
      write(field(), 'zoo');
      first([{ id: 'c1', title: 'Ferry to the zoo', cwd: '/w', updated: 1 }]);
      await soon();
      const over = rows();
      answer([{ id: 'c2', title: 'Zoo trip', cwd: '/w', updated: 1 }, { id: 'c3', title: 'Zoology', cwd: '/w', updated: 2 }]);
      await soon();
      const both = rows();
      write(field(), 'zool');
      const narrowed = { rows: rows(), marked: marked() };
      write(field(), '/zoo');
      const command = { rows: rows(), note: note() };
      return { over, both, narrowed, command, asked: sent('sessions.list').map((q) => q.query) };
    `,
      { start: HELD_TITLES },
    );
    expect(got.over).toEqual([]);
    expect(got.both).toEqual(['Zoology', 'Zoo trip']);
    expect(got.narrowed).toEqual({ rows: ['Zoology'], marked: 'Zoology' });
    expect(got.command).toEqual({ rows: [], note: 'No action matches' });
    expect(got.asked).toEqual(['fer', 'zoo']);
  }, 60_000);

  it('only closes on the conversation already on screen, and keeps the second Enter from its message box', async () => {
    const got = await page(
      `
      write(box(), 'half a thought');
      box().focus();
      await find();
      await type('here');
      const at = marked();
      press('Enter');
      const back = focused();
      press('Enter'); await wait();
      return { at, back, open: !!dialog(), log: p.log, text: box().value, turns: sent('turn.submit') };
    `,
      { start: `{ titles: () => [{ id: 's', title: 'I am here', cwd: '/w', updated: 1 }] }` },
    );
    expect(got).toEqual({
      at: 'I am here',
      back: 'message box',
      open: false,
      log: [],
      text: 'half a thought',
      turns: [],
    });
  }, 60_000);

  it('hands the keyboard to the message box of the conversation it goes to, and to no other page’s', async () => {
    const got = await page(
      `
      box().focus();
      const before = box();
      await find();
      await type('trip');
      press('Enter'); await wait();
      const there = { focus: focused(), sameBox: box() === before, second: press('Enter').defaultPrevented };
      await later();
      await find();
      await type('settings');
      press('Enter'); await wait();
      const settings = focused();
      p.show({ page: 'conversation', id: 's' }); await wait();
      return { there, settings, later: focused() !== 'message box', turns: sent('turn.submit') };
    `,
      { start: `{ others: ['c2'], titles: () => [{ id: 'c2', title: 'Trip', cwd: '/w', updated: 1 }] }` },
    );
    expect(got.there.focus).toBe('message box');
    expect(got).toMatchObject({ settings: 'nothing', later: true, turns: [] });
  }, 60_000);

  it('cuts a long title in a narrow window, and leaves room for its folder and day', async () => {
    const got = await page(
      `
      await find();
      await type('long');
      const list = dialog().querySelector('.action-list');
      const [short, row] = list.querySelectorAll('.menu-option');
      const inside = [...row.children].every((c) => c.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1);
      const whole = [...row.children].map((c) => c.scrollWidth <= c.clientWidth);
      const { height } = row.getBoundingClientRect();
      const other = short.getBoundingClientRect().height;
      return { fits: list.scrollWidth <= list.clientWidth, inside, whole, oneLine: Math.abs(height - other) < 1, };
    `,
      {
        size: { width: 375, height: 600 },
        start: `{ titles: () => [{ id: 'c1', title: 'A long title '.repeat(12), cwd: '/work/site', updated: 1 }, { id: 'c2', title: 'Long', cwd: '/w', updated: 1 }] }`,
      },
    );
    // The title is cut, and what says where and when is not.
    expect(got).toEqual({ fits: true, inside: true, whole: [false, true], oneLine: true });
  }, 60_000);

  it('is on the app itself, whose window it stands over', async () => {
    const got = await inPage({
      entry: { entryPoints: ['web/src/main.tsx'], loader: { '.css': 'empty' } },
      body: '<div id="root"></div>',
      css: STYLES,
      focused: true,
      script: `${HELPERS}
        await wait();
        await find();
        const opened = { focus: focused(), rows: rows() };
        press('Escape'); await wait();
        return { opened, open: !!dialog() };
      `,
    });
    expect(got.opened.focus).toBe('search');
    expect(got.opened.rows).toEqual(expect.arrayContaining(['New conversation', 'Conversations', 'Settings']));
    expect(got.open).toBe(false);
  }, 60_000);
});
