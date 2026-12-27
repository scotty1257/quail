import { describe, expect, it } from 'vitest';
import type { TuneRow, TuneView } from '../src/engine/protocol/results';
import { STYLES } from './page-view';
import { inPage } from './terminal-harness';

/*
 * The /tune dialog, in a real page over the real conversation page: a modal dialog, where the focus goes and what a
 * number field commits as it is left are all the browser's, which the fake document has none of.
 */

const answering = (key: TuneRow['key'], label: string, now: string, over: Partial<TuneRow> = {}): TuneRow => ({
  ...{ key, group: 'Answering', label, help: `What ${label.toLowerCase()} does.`, now },
  ...{ min: 0, max: 2, integer: false },
  ...over,
});
const loading = (key: TuneRow['key'], label: string, now: string, over: Partial<TuneRow> = {}): TuneRow =>
  answering(key, label, now, { group: 'Loading', min: 8192, max: 262_144, integer: true, ...over });

/** What the engine answers for a model with a top-k of its own; `over` changes a row by its key. */
const view = (over: Partial<Record<TuneRow['key'], Partial<TuneRow>>> = {}, reload = false): TuneView => ({
  model: 'local/gemma-4-26b',
  name: 'gemma-4-26b',
  rows: [
    answering('temperature', 'Temperature', '0.2 in code mode', { maker: { text: '1', value: 1 } }),
    answering('topP', 'Top-p', '0.95 thinking, 0.8 direct', { maker: { text: '0.95 thinking, 0.8 direct' }, max: 1 }),
    answering('topK', 'Top-k', '40', { value: 40, max: 1000, integer: true, maker: { text: '64', value: 64 } }),
    loading('ctxSize', 'Context window', '131072'),
    loading('batchSize', 'Prompt batch size', '512', { min: 64, max: 2048 }),
  ].map((r) => ({ ...r, ...over[r.key] })),
  reload,
});
const IN_THE_APP = 'Change this in the Quail app or the terminal.';
/** The same, as a browser gets it. */
const locked = (reload = false) =>
  view({ ctxSize: { value: 65_536, locked: IN_THE_APP }, batchSize: { locked: IN_THE_APP } }, reload);

/**
 * `start()` puts a conversation on the page, fed by hand. `asked` is each tune request, with `ok(view, note)` and
 * `fail(message, code)` to answer it; `sent` is everything else the engine was asked.
 */
const ENTRY = {
  stdin: {
    contents: `
      import { createElement as h } from 'react';
      import { createRoot } from 'react-dom/client';
      import { allowHeld } from './web/src/approval';
      import { keepHeldEnter } from './web/src/focus';
      import { Conversations } from './web/src/store';
      import { Conversation } from './web/src/views/Conversation';
      export { allowHeld };
      export async function start() {
        const listeners = new Set();
        const states = new Set();
        const asked = [];
        const sent = [];
        const connection = {
          onSaved: () => () => {},
          onEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
          onState: (fn) => { states.add(fn); fn('ready'); return () => states.delete(fn); },
          onUnsure: () => () => {},
          follow: () => {},
          offers: () => false,
          capabilities: [],
          request: async (method, params) => {
            if (method.startsWith('tune.'))
              return new Promise((resolve, reject) => {
                asked.push({
                  method, params,
                  ok: (view, note) => { resolve({ view, ...(note ? { note } : {}) }); return wait(); },
                  fail: (message, code = 'invalid') => { reject(Object.assign(new Error(message), { code })); return wait(); },
                });
              });
            sent.push([method, params]);
            if (method === 'command.list') return new Promise(() => {});
            return method === 'session.open' ? { sessionId: 's', mode: 'code', model: 'local/gemma-4-26b', title: 'T' } : {};
          },
        };
        const wait = () => new Promise((r) => setTimeout(r, 200));
        const conversations = new Conversations(connection);
        await conversations.open({});
        let seq = 0;
        const send = (f) => { for (const fn of [...listeners]) fn(f); return wait(); };
        const frame = (controller) => send({ kind: 'event', sessionId: 's', seq: ++seq, controller });
        const at = document.createElement('div');
        document.body.append(at);
        const draw = () => { const root = createRoot(at); root.render(h(Conversation, { connection, conversations, sessionId: 's' })); return root; };
        keepHeldEnter(window);
        let root = draw();
        return {
          asked, sent,
          effect: { kind: 'client.effect', effect: 'open', surface: 'tune' },
          tune() { return frame(this.effect); },
          /** The last frame once more, as a reconnect resends it. */
          again() { return send({ kind: 'event', sessionId: 's', seq, controller: this.effect }); },
          /** The page drawn anew over what it has already folded, as going away and back does. */
          redraw: () => { root.unmount(); root = draw(); return wait(); },
          model: (model) => frame({ kind: 'status.changed', mode: 'chat', model, auto: false, planMode: false, busy: false }),
          approve: () => frame({ kind: 'approval.requested', decisionId: 'd1', tool: 'run_command', label: 'ls', command: 'ls', risk: 'exec', choices: ['yes', 'no'] }),
          state: (state) => { for (const fn of [...states]) fn(state); return wait(); },
        };
      }`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  loader: { '.css': 'empty' as const },
};

/** Finds the dialog's parts by the names a reader knows them by, and types and presses as someone would. */
const HELPERS = `
  document.documentElement.setAttribute('data-astryx-theme', 'neutral');
  const VIEW = ${JSON.stringify(view())};
  const LOCKED = ${JSON.stringify(locked())};
  const box = () => document.querySelector('.composer-text');
  const dialog = () => document.querySelector('dialog[open]');
  const inputs = () => [...(dialog()?.querySelectorAll('input') ?? [])];
  const nameOf = (el) => el.getAttribute('aria-label') ?? el.labels?.[0]?.textContent ?? el.textContent;
  const field = (label) => inputs().find((i) => nameOf(i) === label);
  const button = (name) => [...(dialog()?.querySelectorAll('button') ?? [])].find((b) => nameOf(b) === name);
  const buttons = () => [...(dialog()?.querySelectorAll('button') ?? [])].map(nameOf);
  /** What stands under a value, without its label, its help and its buttons' names. */
  const row = (label) => field(label).closest('.tune-row');
  const about = (label) => row(label).querySelector('.tune-about').innerText.replace(/\\s+/g, ' ').trim();
  const line = (label) => row(label).querySelector('.field-line').innerText;
  const foot = () => dialog().querySelector('.tune-foot').innerText.replace(/\\s+/g, ' ').trim();
  const focused = () => {
    const at = document.activeElement;
    if (!at || at === document.body) return 'nothing';
    if (at === box()) return 'message box';
    return dialog()?.contains(at) ? (at.matches('input, button') ? nameOf(at) : 'dialog') : 'elsewhere';
  };
  const press = async (key, o = {}) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...o });
    (document.activeElement ?? document.body).dispatchEvent(e);
    await wait();
    return e;
  };
  /** Types \`text\` in place of what the field has, and stays in it. */
  const type = async (label, text) => {
    const input = field(label);
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait();
  };
  const leave = async () => { document.activeElement.blur(); await wait(); };
  /** A whole press of the primary button: it takes the focus from the field first, as the browser does. */
  const click = async (name) => {
    const el = button(name);
    const o = { bubbles: true, cancelable: true, button: 0, detail: 1 };
    if (el.dispatchEvent(new MouseEvent('mousedown', o))) el.focus();
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
    await wait();
  };
  const clone = (v) => JSON.parse(JSON.stringify(v));
  /** The view with one row's value set, or taken out (null). */
  const set = (from, key, value, over = {}) => {
    const v = clone(from);
    const r = v.rows.find((x) => x.key === key);
    if (value === null) delete r.value; else Object.assign(r, { value, now: String(value) });
    Object.assign(r, over);
    return v;
  };
`;

// biome-ignore lint/suspicious/noExplicitAny: a page script returns any JSON value, as in test/terminal-harness.ts
const page = (script: string, size?: { width: number; height: number }): Promise<any> =>
  inPage({
    entry: ENTRY,
    body: '',
    css: STYLES,
    size,
    focused: true,
    script: `${HELPERS}
      const p = await T.start();
      await wait();
      /** Types /tune and has the engine answer with \`v\`. */
      const open = async (v = VIEW) => { box().focus(); await p.tune(); await p.asked.at(-1).ok(v); };
      const sets = () => p.asked.filter((a) => a.method === 'tune.set').map(({ params }) => [params.key, params.value]);
      ${script}`,
  });

describe.runIf(process.platform === 'darwin')('the /tune dialog', () => {
  it('opens once for a typed /tune, on the model the conversation had, and gives the focus back', async () => {
    const got = await page(`
      box().focus();
      await p.tune();
      const waiting = { title: dialog().querySelector('h2').textContent, says: dialog().innerText.includes('Loading'), focus: focused() };
      await p.asked[0].ok(VIEW);
      const titled = document.getElementById(dialog().getAttribute('aria-labelledby'))?.textContent;
      await p.model('local/other');
      await type('Temperature', '0.8');
      await press('Enter');
      const asked = p.asked.map((a) => [a.method, a.params]);
      await click('Close');
      const closed = { open: !!dialog(), focus: focused() };
      await p.again();
      const resent = !!dialog();
      await p.redraw();
      const redrawn = !!dialog();
      await p.tune();
      return { waiting, titled, asked, closed, resent, redrawn, next: p.asked.at(-1).params };
    `);
    expect(got.waiting).toEqual({ title: 'Tune gemma-4-26b', says: true, focus: 'dialog' });
    expect(got.titled).toBe('Tune gemma-4-26b');
    const tuned = { model: 'local/gemma-4-26b', mode: 'code' };
    expect(got.asked).toEqual([
      ['tune.get', tuned],
      ['tune.set', { ...tuned, key: 'temperature', value: 0.8 }],
    ]);
    expect(got.closed).toEqual({ open: false, focus: 'message box' });
    expect([got.resent, got.redrawn]).toEqual([false, false]);
    expect(got.next).toEqual({ model: 'local/other', mode: 'chat' });
  }, 60_000);

  it('shows both groups, what applies where nothing is set, and what the maker suggests', async () => {
    const got = await page(`
      await open();
      const groups = [...dialog().querySelectorAll('section')].map((s) => [
        document.getElementById(s.getAttribute('aria-labelledby')).textContent,
        [...s.querySelectorAll('input')].map((i) => [nameOf(i), i.value]),
      ]);
      const described = (label) => field(label).getAttribute('aria-describedby').split(' ').map((id) => document.getElementById(id)?.textContent).join(' ');
      return {
        groups, buttons: buttons(),
        about: ['Temperature', 'Top-p', 'Top-k', 'Context window'].map(about),
        described: described('Temperature'),
        foot: foot(),
      };
    `);
    expect(got.groups).toEqual([
      [
        'Answering',
        [
          ['Temperature', ''],
          ['Top-p', ''],
          ['Top-k', '40'],
        ],
      ],
      [
        'Loading',
        [
          ['Context window', ''],
          ['Prompt batch size', ''],
        ],
      ],
    ]);
    expect(got.about).toEqual([
      'Uses 0.2 in code mode Maker suggests 1 Use',
      'Uses 0.95 thinking, 0.8 direct Maker suggests 0.95 thinking, 0.8 direct',
      'Maker suggests 64 Use Reset',
      'Uses 131072',
    ]);
    expect(got.buttons).toEqual(['Close', 'Use 1 for Temperature', 'Use 64 for Top-k', 'Reset Top-k']);
    expect(got.described).toContain('What temperature does.');
    expect(got.described).toContain('Uses 0.2 in code mode');
    expect(got.foot).toBe('');
  }, 60_000);

  it('saves a value on Enter or when its field is left, and a run of steps as one', async () => {
    const got = await page(`
      await open();
      await type('Temperature', '0.8');
      const typing = [sets().length, line('Temperature')];
      await press('Enter');
      const sending = [sets(), line('Temperature'), field('Temperature').value];
      await p.asked.at(-1).ok(set(VIEW, 'temperature', 0.8));
      const saved = [line('Temperature'), field('Temperature').value, about('Temperature')];
      await leave();
      const left = sets().length;
      field('Top-k').focus();
      for (let i = 0; i < 3; i++) await press('ArrowUp');
      const steps = [sets().length, field('Top-k').value];
      await leave();
      const stepped = sets().slice(left);
      // Nothing is set there, so there is nothing to step from: an arrow would jump to the lowest or the highest.
      field('Context window').focus();
      const arrow = await press('ArrowDown');
      await leave();
      return { typing, sending, saved, left, steps, stepped, arrow: [arrow.defaultPrevented, field('Context window').value, sets().length] };
    `);
    expect(got.typing).toEqual([0, '']);
    expect(got.sending).toEqual([[['temperature', 0.8]], '', '0.8']);
    expect(got.saved).toEqual(['Saved.', '0.8', 'Maker suggests 1 Use Reset']);
    expect(got.left).toBe(1);
    expect(got.steps).toEqual([1, '43']);
    expect(got.stepped).toEqual([['topK', 43]]);
    expect(got.arrow).toEqual([true, '', 2]);
  }, 60_000);

  it('changes nothing for a field that is emptied and left, or typed back to what it was', async () => {
    const got = await page(`
      await open();
      await type('Top-k', '');
      await leave();
      const emptied = field('Top-k').value;
      await type('Top-k', '');
      await press('Enter');
      await type('Top-k', '40');
      await leave();
      await type('Temperature', '');
      await leave();
      return { emptied, sets: sets(), shown: [field('Top-k').value, field('Temperature').value] };
    `);
    expect(got).toEqual({ emptied: '40', sets: [], shown: ['40', ''] });
  }, 60_000);

  it('Use takes the maker’s value and Reset takes the owner’s out, and the focus stays by the value', async () => {
    const got = await page(`
      await open();
      await click('Use 1 for Temperature');
      const using = [sets(), field('Temperature').value];
      const used = set(VIEW, 'temperature', 1);
      await p.asked.at(-1).ok(used);
      const after = [line('Temperature'), about('Temperature'), focused()];
      await click('Reset Top-k');
      const resetting = [sets().at(-1), field('Top-k').value];
      await p.asked.at(-1).ok(set(used, 'topK', null, { now: '40' }));
      return { using, after, resetting, reset: [line('Top-k'), about('Top-k'), focused()] };
    `);
    expect(got.using).toEqual([[['temperature', 1]], '1']);
    expect(got.after).toEqual(['Saved.', 'Maker suggests 1 Reset', 'Temperature']);
    expect(got.resetting).toEqual([['topK', null], '']);
    expect(got.reset).toEqual(['Reset.', 'Uses 40 Maker suggests 64 Use', 'Top-k']);
  }, 60_000);

  it('says a refusal under its own value, and keeps what was typed to correct it', async () => {
    const got = await page(`
      await open();
      await type('Temperature', '0.8');
      await press('Enter');
      await p.asked.at(-1).fail('config.toml can not be read: line 3.');
      const refused = [line('Temperature'), line('Top-k'), field('Temperature').value, dialog().querySelectorAll('[role="alert"]').length];
      await type('Temperature', '');
      await leave();
      const given = [line('Temperature'), field('Temperature').value];
      await type('Top-k', '40.5');
      await leave();
      const fraction = row('Top-k').innerText;
      await type('Temperature', 'hot');
      await leave();
      const words = [row('Temperature').innerText, field('Temperature').value];
      return { refused, given, fraction, words, sets: sets() };
    `);
    expect(got.refused.slice(0, 3)).toEqual(['config.toml can not be read: line 3.', '', '0.8']);
    expect(got.given).toEqual(['', '']);
    expect(got.fraction).toContain('Enter a whole number.');
    expect(got.words[0]).toContain('Enter a number.');
    expect(got.words[1]).toBe('hot');
    expect(got.sets).toEqual([['temperature', 0.8]]);
  }, 60_000);

  it('shows the newest answer, whatever order they come in, and none that comes after it closed', async () => {
    const got = await page(`
      await open();
      await type('Temperature', '0.8');
      await press('Enter');
      const first = p.asked.at(-1);
      await type('Top-k', '20');
      await press('Enter');
      const second = p.asked.at(-1);
      const one = set(VIEW, 'temperature', 0.8);
      await second.ok(set(one, 'topK', 20));
      await first.ok(one);
      const late = [field('Temperature').value, field('Top-k').value, line('Temperature'), line('Top-k')];
      // One that is asked last and refused does not hold back the answer before it.
      await type('Temperature', '0.9');
      await press('Enter');
      const third = p.asked.at(-1);
      await type('Top-k', '30');
      await press('Enter');
      await p.asked.at(-1).fail('No.');
      await third.ok(set(set(VIEW, 'topK', 20), 'temperature', 0.9));
      const refused = [field('Temperature').value, field('Top-k').value, line('Temperature'), line('Top-k')];
      await type('Temperature', '0.4');
      await press('Enter');
      const old = p.asked.at(-1);
      await click('Close');
      await p.tune();
      await old.ok(set(VIEW, 'temperature', 0.4));
      const empty = inputs().length;
      await p.asked.at(-1).ok(VIEW);
      return { late, refused, empty, fresh: field('Temperature').value };
    `);
    expect(got.late).toEqual(['0.8', '20', 'Saved.', 'Saved.']);
    expect(got.refused).toEqual(['0.9', '30', 'Saved.', 'No.']);
    expect(got.empty).toBe(0);
    expect(got.fresh).toBe('');
  }, 60_000);

  it('offers the reload only when the server needs one, and says how it went', async () => {
    const got = await page(`
      const LINE = 'The new loading values apply once the model loads again.';
      const tuned = set(VIEW, 'ctxSize', 65536, { now: '65536 after a reload' });
      await open();
      const before = [!!button('Reload model'), foot()];
      await type('Context window', '65536');
      await press('Enter');
      await p.asked.at(-1).ok({ ...tuned, reload: true });
      const needed = [foot(), about('Context window'), dialog().querySelector('.tune-foot [role="status"]').innerText.startsWith(LINE)];
      await click('Reload model');
      const running = [p.asked.at(-1).method, button('Reload model').getAttribute('aria-busy'), focused()];
      await click('Reload model');
      const once = p.asked.filter((a) => a.method === 'tune.reload').length;
      await p.asked.at(-1).fail("Quail is working. Reload when it's done.", 'busy');
      const refused = [foot(), !!button('Reload model')];
      await click('Reload model');
      await p.asked.at(-1).ok(set(VIEW, 'ctxSize', 65536), 'gemma-4-26b is loading with the new values.');
      const done = [foot(), !!button('Reload model'), focused()];
      // Another change needs another reload, and the last one's sentence is not about it.
      await type('Context window', '32768');
      await press('Enter');
      await p.asked.at(-1).ok({ ...tuned, reload: true });
      return { before, needed, running, once, refused, done, next: foot() };
    `);
    const needed =
      'The new loading values apply once the model loads again. That empties its prompt cache, and stops a reply in another Quail window. Reload model';
    expect(got.before).toEqual([false, '']);
    expect(got.needed).toEqual([needed, 'Uses 65536 after a reload Reset', true]);
    expect(got.running).toEqual(['tune.reload', 'true', 'Reload model']);
    expect(got.once).toBe(1);
    expect(got.refused).toEqual([`${needed} Quail is working. Reload when it's done.`, true]);
    expect(got.done.slice(0, 2)).toEqual(['gemma-4-26b is loading with the new values.', false]);
    expect(['nothing', 'elsewhere']).not.toContain(got.done[2]);
    expect(got.next).toBe(needed);
  }, 60_000);

  it('locks the loading values in a browser, and says where to change them and to reload', async () => {
    const got = await page(`
      await open({ ...LOCKED, reload: true });
      const input = field('Context window');
      const off = input.disabled || input.getAttribute('aria-disabled') === 'true';
      return { off, value: input.value, about: about('Context window'), empty: about('Prompt batch size'), foot: foot(), buttons: buttons() };
    `);
    expect(got.off).toBe(true);
    expect(got.value).toBe('65536');
    expect(got.about).toBe(`Uses 131072 ${IN_THE_APP}`);
    expect(got.empty).toBe(`Uses 512 ${IN_THE_APP}`);
    expect(got.foot).toBe(
      'The new loading values apply once the model loads again. That empties its prompt cache, and stops a reply in another Quail window. Reload it in the Quail app or the terminal.',
    );
    expect(got.buttons).toEqual(['Close', 'Use 1 for Temperature', 'Use 64 for Top-k', 'Reset Top-k']);
  }, 60_000);

  it('Escape closes it without saving what is typed, and no key answers an approval under it', async () => {
    const got = await page(`
      await open();
      await p.approve();
      await type('Temperature', '1.5');
      const allow = await press('Enter', { metaKey: true });
      const held = [T.allowHeld(), allow.defaultPrevented, sets().length];
      await press('Escape');
      const closed = { open: !!dialog(), sets: sets().length, held: T.allowHeld() };
      return { held, closed, answered: p.sent.filter(([m]) => m === 'decision.answer').length };
    `);
    expect(got.held).toEqual([true, true, 0]);
    expect(got.closed).toEqual({ open: false, sets: 0, held: false });
    expect(got.answered).toBe(0);
  }, 60_000);

  it('reads the values again when the connection is back, and finds out what a lost save did', async () => {
    const got = await page(`
      await open();
      await type('Temperature', '0.8');
      await press('Enter');
      const saving = p.asked.at(-1);
      await type('Top-k', '20');
      await press('Enter');
      const other = p.asked.at(-1);
      await p.state('offline');
      await saving.fail('The connection dropped.', 'offline');
      await other.fail('The connection dropped.', 'offline');
      const lost = [line('Temperature'), line('Top-k')];
      await p.state('ready');
      const again = p.asked.at(-1).method;
      await p.asked.at(-1).ok(set(VIEW, 'temperature', 0.8));
      return { lost, again, back: [line('Temperature'), field('Temperature').value, line('Top-k'), field('Top-k').value] };
    `);
    expect(got.lost).toEqual(['The connection dropped.', 'The connection dropped.']);
    expect(got.again).toBe('tune.get');
    // The first save had arrived; the second had not, so it still says so beside what was typed.
    expect(got.back).toEqual(['Saved.', '0.8', 'The connection dropped.', '20']);
  }, 60_000);

  it('says why the values could not be read, and reads them again on Retry', async () => {
    const got = await page(`
      box().focus();
      await p.tune();
      await p.asked[0].fail('local/gemma-4-26b is not there.');
      const failed = dialog().innerText;
      await click('Retry');
      await p.asked.at(-1).ok(VIEW);
      return { failed, rows: inputs().length, focus: focused() };
    `);
    expect(got.failed).toContain("Couldn't load the model's values: local/gemma-4-26b is not there.");
    expect(got.rows).toBe(5);
    expect(['nothing', 'elsewhere']).not.toContain(got.focus);
  }, 60_000);

  it('shows the whole word Reset under its field when nothing stands before it', async () => {
    const got = await page(`
      await open(set(VIEW, 'ctxSize', 65536));
      const reset = button('Reset Context window');
      const cut = [reset, ...reset.querySelectorAll('*')].filter((e) => e.clientWidth && e.scrollWidth > e.clientWidth);
      const word = document.createRange();
      word.selectNodeContents(document.createTreeWalker(reset, NodeFilter.SHOW_TEXT).nextNode());
      const indent = word.getBoundingClientRect().left - field('Context window').closest('.tune-row').getBoundingClientRect().left;
      return { about: about('Context window'), cut: cut.length, indent: Math.round(indent) };
    `);
    expect(got).toEqual({ about: 'Reset', cut: 0, indent: 0 });
  }, 60_000);

  it('fits a phone: nothing is wider than the dialog, and the last row can be scrolled to', async () => {
    const got = await page(
      `
      await open({ ...set(VIEW, 'temperature', 0.8), reload: true });
      const d = dialog();
      const edge = d.getBoundingClientRect();
      const wide = [...d.querySelectorAll('*')].filter((e) => {
        const r = e.getBoundingClientRect();
        // Astryx's live region, which is only heard, is a pixel wide.
        return r.width > 1 && (r.right > edge.right + 0.5 || r.left < edge.left - 0.5);
      }).map((e) => e.className);
      const reload = button('Reload model');
      reload.scrollIntoView();
      const at = reload.getBoundingClientRect();
      return { wide, inView: at.bottom <= innerHeight && at.top >= 0, edge: [edge.left >= 0, edge.right <= innerWidth] };
    `,
      { width: 375, height: 667 },
    );
    expect(got.wide).toEqual([]);
    expect(got.edge).toEqual([true, true]);
    expect(got.inView).toBe(true);
  }, 60_000);
});
