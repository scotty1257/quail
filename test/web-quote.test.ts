import { describe, expect, it } from 'vitest';
import { quotedAfter, quotePlace } from '../web/src/quote';
import { STYLES } from './page-view';
import { inPage } from './terminal-harness';

/*
 * Quoting part of an answer: what goes into the message box, where the button stands, and, in a real page over the
 * real conversation, which selections it takes and what it leaves alone (web/src/quote.ts, views/QuoteButton.tsx).
 */

describe('quotedAfter', () => {
  it('puts the words in the box as a quote, with a new line under them', () => {
    expect(quotedAfter('', 'one line')).toBe('> one line\n');
    expect(quotedAfter(' \n', 'two\nlines')).toBe('> two\n> lines\n');
    expect(quotedAfter('', 'if (x) {\n\n  go();\n}')).toBe('> if (x) {\n> \n>   go();\n> }\n');
  });

  it('puts them after what the box holds already, another quote too', () => {
    expect(quotedAfter('About this:', 'first')).toBe('About this:\n\n> first\n');
    expect(quotedAfter('> first\n', 'second')).toBe('> first\n\n> second\n');
  });
});

describe('quotePlace', () => {
  const room = { left: 0, top: 50, right: 400, bottom: 500 };
  const size = { width: 80, height: 30 };
  const line = (top: number, left = 100, right = 300) => ({ left, right, top, bottom: top + 20 });
  const place = (lines: ReturnType<typeof line>[], backward = false, words = lines) =>
    quotePlace(lines, { size, room, seenFrom: 10, backward, words: () => words });
  /** Whether the button there stands on any of the words. */
  const covers = (at: ReturnType<typeof place>, words: ReturnType<typeof line>[]) =>
    at !== undefined &&
    words.some(
      (l) => at.left < l.right && at.left + size.width > l.left && at.top < l.bottom && at.top + size.height > l.top,
    );

  it('is under the line a selection ends on, or over the one it was drawn back to', () => {
    const lines = [line(100), line(120), line(140, 100, 200)];
    expect(place(lines)?.top).toBeGreaterThanOrEqual(160);
    expect(place(lines)?.left).toBe(110);
    expect((place(lines, true)?.top ?? 0) + size.height).toBeLessThanOrEqual(100);
    expect(place(lines, true)?.left).toBe(160);
  });

  it('is in the middle of what is selected in that line, though the line is drawn in pieces', () => {
    expect(place([line(100, 100, 150), line(102, 150, 190), line(100, 190, 300)])?.left).toBe(160);
  });

  it('turns to the other side where there is no room, and stays inside at every edge', () => {
    expect((place([line(470)])?.top ?? 0) + size.height).toBeLessThanOrEqual(470);
    expect(place([line(55)], true)?.top).toBeGreaterThanOrEqual(75);
    expect(place([line(100, 0, 10)])?.left).toBe(0);
    expect(place([line(100, 390, 900)])?.left).toBe(320);
    // A box as tall as all there is to see.
    const tall = place([{ left: 0, right: 400, top: -900, bottom: 900 }]);
    expect(tall?.top).toBeGreaterThanOrEqual(room.top);
    expect((tall?.top ?? 0) + size.height).toBeLessThanOrEqual(room.bottom);
  });

  it('stands over the first line in view, not over the last, where there is no room under that', () => {
    const lines = [line(400), line(420), line(440), line(470)];
    expect(place(lines)?.top).toBeLessThanOrEqual(400 - size.height);
    // And under the last for one drawn back to its start.
    const high = [line(55), line(75), line(95)];
    expect(place(high, true)?.top).toBeGreaterThanOrEqual(115);
  });

  it('stands beside the words where the selection fills the page, by the end the pointer is at', () => {
    const full = Array.from({ length: 30 }, (_, i) => line(-50 + i * 20, 0, 400));
    const short = (at: number) => full.map((l, i) => (i >= at && i < at + 2 ? { ...l, right: 200 } : l));
    // Two lines end early: the only place that covers nothing.
    const words = short(12);
    expect(covers(place(full, false, words), words)).toBe(false);
    expect(place(full, false, words)).toMatchObject({ top: expect.any(Number) });
    // With two such places, the nearer one to where the selection was let go.
    const both = short(6).map((l, i) => (i === 20 || i === 21 ? { ...l, right: 200 } : l));
    expect(place(full, false, both)?.top).toBeGreaterThan(300);
    expect(place(full, true, both)?.top).toBeLessThan(150);
    // Right to left, the room is at the other side.
    const mirrored = words.map((l) => ({ ...l, left: 400 - l.right, right: 400 - l.left }));
    expect(covers(place(full, false, mirrored), mirrored)).toBe(false);
  });

  it('goes by the lines in view, and is nowhere with none', () => {
    expect(place([line(100), line(900)])?.top).toBeLessThan(200);
    expect(place([line(-400), line(900)])).toBeUndefined();
    expect(place([])).toBeUndefined();
  });

  it('is for a line in the fade under the top bar too, and stands clear of the fade itself', () => {
    expect(place([line(15)])?.top).toBe(room.top);
    expect(place([line(15)], true)?.top).toBe(room.top);
    expect(place([line(-15)])).toBeUndefined();
  });
});

const ANSWER = [
  'The *kestrel* hovers over\nopen ground, with `tail` fanned and $E=mc^2$ to spare.',
  '',
  '```ts',
  'function hover() {',
  '  if (wind) {',
  '',
  '    return true;',
  '  }',
  '}',
  '```',
  '',
  '| Bird | Food |',
  '| --- | --- |',
  '| Owl | Vole |',
  '| Heron | Fish |',
  '',
  '$$\\frac{a}{b}$$',
  '',
  '- first point',
  '- second point',
  '',
  'It dives at last.',
].join('\n');

/**
 * `start(o)` puts a conversation and the action search on the page, fed by the engine's frames: `turn(n, answer)` is a
 * finished turn, and `says` the words of one that goes on. `requests` is what the page sent.
 */
const ENTRY = {
  stdin: {
    contents: `
      import { createElement as h, Fragment } from 'react';
      import { createRoot } from 'react-dom/client';
      import { keepHeldEnter } from './web/src/focus';
      import { Conversations } from './web/src/store';
      import { savedStore } from './web/src/saved';
      import { ActionSearch } from './web/src/views/ActionSearch';
      import { Conversation } from './web/src/views/Conversation';
      export { canQuoteAt, quotableWords, quoteInMessage } from './web/src/quote';
      export async function start() {
        const listeners = new Set();
        const requests = [];
        const connection = {
          isReady: () => true,
          onSaved: () => () => {},
          onEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
          onState: (fn) => { fn('ready'); return () => {}; },
          onUnsure: () => () => {},
          follow: () => {},
          offers: () => false,
          capabilities: [],
          request: async (method, params) => {
            requests.push([method, params]);
            if (method === 'command.list') return new Promise(() => {});
            if (method === 'sessions.list') return { sessions: [] };
            if (method === 'session.live') return { sessions: [], roots: [] };
            return method === 'session.open' ? { sessionId: 's', mode: 'code', model: 'm', title: 'T' } : {};
          },
        };
        const conversations = new Conversations(connection);
        const saved = savedStore(connection.request);
        await conversations.open({});
        let seq = 0;
        const frame = (body) => {
          for (const fn of [...listeners]) fn({ kind: 'event', sessionId: 's', seq: ++seq, ...body });
        };
        keepHeldEnter(window);
        const at = document.createElement('div');
        // As the page's shell has it: the conversation fills the window and scrolls in it, and a press on words gives
        // the focus to what is around the page.
        at.id = 'page';
        at.tabIndex = -1;
        at.style.cssText = 'height: 100vh; display: flex; flex-direction: column';
        document.body.append(at);
        const root = createRoot(at);
        const show = (stopped) => root.render(h(Fragment, null,
          h(Conversation, { connection, conversations, sessionId: 's', stopped }),
          h(ActionSearch, {
            route: { page: 'conversation', id: 's' }, connection, conversations, saved,
            go: () => {}, menu: () => {}, fail: (m) => requests.push(['fail', m]),
          }),
        ));
        show();
        const asks = (n) => {
          const turnId = 't' + n;
          frame({ turnId, controller: { kind: 'turn.started', turnId, input: 'Question ' + n } });
        };
        const says = (n, text) => frame({ turnId: 't' + n, event: { type: 'text', text } });
        const ends = (n) => frame({ turnId: 't' + n, controller: { kind: 'turn.ended', turnId: 't' + n, outcome: 'done', turn: n } });
        return {
          requests, asks, says, ends, frame,
          gone: () => show({ gone: true, message: 'This conversation is gone.' }),
          leave: () => root.render(h('p', null, 'Another page')),
          turn: (n, text) => { asks(n); says(n, text); ends(n); },
          tool: (n, id) => {
            const call = { id, name: 'read_file', label: 'notes.md', risk: 'safe' };
            frame({ turnId: 't' + n, event: { type: 'tool_start', ...call } });
            frame({ turnId: 't' + n, event: { type: 'tool_end', ...call, result: { output: '', summary: 'read 3 lines' }, ms: 4 } });
          },
          busy: () => frame({ controller: { kind: 'status.changed', mode: 'code', model: 'm', auto: false, planMode: false, busy: true } }),
          question: () => frame({ controller: { kind: 'prompt.requested', promptId: 'q', type: 'pick', title: 'Model', items: [{ label: 'One', value: 'one' }] } }),
          answered: () => frame({ controller: { kind: 'prompt.closed', promptId: 'q' } }),
          approve: () => frame({ controller: { kind: 'approval.requested', decisionId: 'd', tool: 'run_command', label: 'ls', command: 'ls', risk: 'exec', choices: ['yes', 'no'] } }),
        };
      }`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  loader: { '.css': 'empty' as const },
};

/** Selects words of the page and presses keys and buttons as someone would. */
const HELPERS = `
  document.documentElement.setAttribute('data-astryx-theme', 'neutral');
  const box = () => document.querySelector('.composer-text');
  const button = () => document.querySelector('.quote-button');
  const later = () => new Promise((r) => setTimeout(r, 450));
  const soon = () => new Promise((r) => setTimeout(r, 20));
  /** Where \`words\` are: the text node that holds them, in the \`nth\` element of \`within\`. */
  const find = (words, within = '.assistant', nth = 0) => {
    const texts = document.createTreeWalker(document.querySelectorAll(within)[nth], NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const at = node.data.indexOf(words);
      if (at >= 0 && !node.parentElement.closest('.katex')) return { node, at, end: at + words.length };
    }
    throw new Error('not drawn: ' + words);
  };
  /** Selects from the start of the first place to the end of the second, or the other way round. */
  const select = (from, to = from, backward = false) => {
    const ends = [[from.node, from.at], [to.node, to.end]];
    if (backward) ends.reverse();
    getSelection().setBaseAndExtent(...ends[0], ...ends[1]);
  };
  /** Selects as a mouse does, which takes the focus to the page. */
  const pick = async (from, to, backward) => {
    document.getElementById('page').focus();
    select(from, to, backward);
    await later();
  };
  const pointer = (type, el, o = {}) =>
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, button: 0, ...o }));
  /** A whole press of the primary button, as the browser reports one. */
  const click = (el) => {
    const o = { bubbles: true, cancelable: true, button: 0, detail: 1 };
    pointer('pointerdown', el, o);
    if (el.dispatchEvent(new MouseEvent('mousedown', o))) el.focus();
    pointer('pointerup', el, o);
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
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
`;

/** High enough that all of the transcript is in view, unless a test says otherwise. */
const TALL = { width: 800, height: 1400 };

// biome-ignore lint/suspicious/noExplicitAny: a page script returns any JSON value, as in test/terminal-harness.ts
const page = (script: string, size = TALL, before = ''): Promise<any> =>
  inPage({
    entry: ENTRY,
    body: '',
    css: STYLES,
    size,
    focused: true,
    script: `${HELPERS}
      ${before}
      const p = await T.start();
      await wait();
      p.turn(1, ${JSON.stringify(ANSWER)});
      p.turn(2, 'A second answer.');
      await wait();
      const sent = (method) => p.requests.filter(([m]) => m === method).map(([, params]) => params);
      ${script}`,
  });

describe.runIf(process.platform === 'darwin')('the words a selection quotes', () => {
  it('are what was written, as copying gives it, with no label, line number or button', async () => {
    const got = await page(`
      const quoted = (from, to) => { select(from, to); return T.quotableWords(); };
      const all = () => { getSelection().selectAllChildren(document.querySelector('.assistant')); return T.quotableWords(); };
      const math = document.querySelector('.math-display');
      const code = find('function');
      return {
        words: quoted(find('hovers over')),
        across: quoted(find('kestrel'), find('fanned')),
        inline: quoted(find('fanned'), find('to spare')),
        code: quoted(code, { ...code, end: code.node.length }),
        partCode: quoted(find('if (wind)'), find('return true;')),
        cells: quoted(find('Food'), find('Vole')),
        intoCode: quoted(find('to spare'), find('function hover')),
        math: (getSelection().selectAllChildren(math), T.quotableWords()),
        blank: quoted(find(' hovers'.slice(0, 1))),
        all: all(),
      };
    `);
    expect(got.words).toBe('hovers over');
    expect(got.across).toBe('kestrel hovers over open ground, with tail fanned');
    expect(got.inline).toBe('fanned and E=mc^2 to spare');
    expect(got.code).toBe('function hover() {\n  if (wind) {\n\n    return true;\n  }\n}');
    expect(got.partCode).toBe('if (wind) {\n\n    return true;');
    expect(got.cells).toBe('Food\nOwl\tVole');
    expect(got.intoCode).toBe('to spare.\n\nfunction hover');
    expect(got.math).toBe('\\frac{a}{b}');
    expect(got.blank).toBeUndefined();
    expect(got.all).toBe(
      [
        'The kestrel hovers over open ground, with tail fanned and E=mc^2 to spare.',
        'function hover() {\n  if (wind) {\n\n    return true;\n  }\n}',
        'Bird\tFood\nOwl\tVole\nHeron\tFish',
        '\\frac{a}{b}',
        'first point\nsecond point',
        'It dives at last.',
      ].join('\n\n'),
    );
  }, 60_000);

  it('are one finished answer’s: none with other words in the selection, and none of an answer still coming', async () => {
    const got = await page(`
      p.asks(3);
      p.says(3, 'Let me look at the notes first.');
      p.tool(3, 'c1');
      p.says(3, 'The notes agree.');
      p.ends(3);
      p.asks(4);
      p.says(4, 'Still coming in');
      await wait();
      // The step between the two, opened, shows what was said before it.
      document.querySelector('.row-activity button').click(); await later();
      const quoted = (from, to) => { select(from, to); return T.quotableWords() ?? null; };
      const last = find('It dives at last.');
      const own = (n) => find('Question ' + n, '.transcript');
      const nextRow = own(2).node.parentElement;
      const range = (end) => { getSelection().setBaseAndExtent(last.node, last.at, end, 0); return T.quotableWords() ?? null; };
      return {
        own: quoted(own(2)),
        twoAnswers: quoted(last, find('A second answer', '.transcript')),
        intoOwn: quoted(last, own(2)),
        throughCard: quoted(find('Let me look', '.transcript'), find('The notes agree', '.transcript')),
        everything: (document.execCommand('selectAll'), T.quotableWords() ?? null),
        streaming: quoted(find('Still coming', '.transcript')),
        above: quoted(find('notes agree', '.transcript')),
        // What a triple click leaves: the end is at the start of the next thing.
        ofWholeParagraph: range(nextRow),
      };
    `);
    expect(got).toEqual({
      own: null,
      twoAnswers: null,
      intoOwn: null,
      throughCard: null,
      everything: null,
      streaming: null,
      above: 'notes agree',
      ofWholeParagraph: 'It dives at last.',
    });
  }, 60_000);

  it('are what a right-click’s menu would quote: the selection under it, or the word that it selects', async () => {
    const got = await page(`
      p.asks(3); p.says(3, 'Still coming in'); await wait();
      const over = (words, within) => {
        const { node, at, end } = find(words, within);
        const range = document.createRange();
        range.setStart(node, at); range.setEnd(node, end);
        const r = range.getClientRects()[0];
        return { clientX: r.left + 3, clientY: r.top + r.height / 2, target: node.parentElement, pointerType: 'mouse' };
      };
      const none = { word: T.canQuoteAt(over('hovers')), own: T.canQuoteAt(over('Question 1', '.transcript')), label: T.canQuoteAt(over('ts', '.code-head')), streaming: T.canQuoteAt(over('Still coming', '.transcript')), math: T.canQuoteAt({ ...over('hovers'), target: document.querySelector('.katex-html span') }) };
      select(find('Question 1', '.transcript'), find('open ground'));
      // Of a selection that can't be quoted: on it, and beside it, which selects the word there instead.
      const mixed = { on: T.canQuoteAt(over('hovers')), beside: T.canQuoteAt(over('second answer', '.transcript')) };
      select(find('open ground'));
      const words = { on: T.canQuoteAt(over('ground')), beside: T.canQuoteAt(over('Question 1', '.transcript')) };
      // The keyboard's opens for what is selected, wherever it says it is.
      const keys = T.canQuoteAt({ clientX: 0, clientY: 0, target: document.body, pointerType: '' });
      p.gone(); await wait();
      return { none, mixed, words, keys, gone: T.canQuoteAt(over('hovers')) };
    `);
    expect(got).toEqual({
      none: { word: true, own: false, label: false, streaming: false, math: true },
      mixed: { on: false, beside: true },
      words: { on: true, beside: false },
      keys: true,
      gone: false,
    });
  }, 60_000);

  it('are none where no message box takes them', async () => {
    const got = await page(`
      const words = () => { select(find('second', '.transcript')); return T.quotableWords() ?? null; };
      const before = words();
      const edit = [...document.querySelectorAll('button')].find((b) => /^Edit/.test(b.getAttribute('aria-label') ?? ''));
      click(edit); await wait();
      const held = box().value;
      const editing = [words(), T.quoteInMessage('second'), box().value === held];
      await later();
      const shown = !!button();
      press('Escape'); await wait();
      const after = words();
      p.gone(); await wait();
      const gone = [words(), T.quoteInMessage('second')];
      p.leave(); await wait();
      return { before, editing, shown, after, gone, left: T.quoteInMessage('second') };
    `);
    expect(got).toEqual({
      before: 'second',
      editing: [null, false, true],
      shown: false,
      after: 'second',
      gone: [null, false],
      left: false,
    });
  }, 60_000);
});

describe.runIf(process.platform === 'darwin')('the Quote button', () => {
  it('puts the words after what the box holds, with the cursor under them, and one undo takes them out', async () => {
    const got = await page(`
      write(box(), 'About this:');
      await pick(find('hovers'), find('open ground'));
      const named = button().getAttribute('aria-label') ?? button().textContent;
      const before = { focus: document.activeElement.id, selected: getSelection().toString().replace(/\\s+/g, ' ') };
      click(button());
      // The second press of a double click, and an Enter right after: neither is for what is there now.
      const second = !pointer('pointerdown', document.querySelector('.assistant'));
      press('Enter'); await wait();
      const after = { text: box().value, focus: document.activeElement === box(), caret: [box().selectionStart, box().selectionEnd], button: !!button(), sent: sent('turn.submit').length };
      document.execCommand('undo'); await wait();
      return { named, before, second, after, undone: box().value };
    `);
    expect(got.named).toBe('Quote in message');
    expect(got.before).toEqual({ focus: 'page', selected: 'hovers over open ground' });
    expect(got.second).toBe(true);
    const text = 'About this:\n\n> hovers over open ground\n';
    expect(got.after).toEqual({ text, focus: true, caret: [text.length, text.length], button: false, sent: 0 });
    expect(got.undone).toBe('About this:');
  }, 60_000);

  it('shows once the selection settles, never under a press, and goes when the selection does', async () => {
    const got = await page(`
      const words = document.querySelector('.assistant');
      pointer('pointerdown', words);
      select(find('kestrel'));
      await later();
      const dragging = !!button();
      select(find('kestrel'), find('ground'));
      pointer('pointerup', words);
      const atOnce = !!button();
      await later();
      const settled = !!button();
      const first = button().getBoundingClientRect();
      // Shift and an arrow: it stays where it is until that settles, then it is by the new end.
      select(find('kestrel'), find('to spare'));
      await new Promise((r) => setTimeout(r, 50));
      const kept = button()?.getBoundingClientRect().left === first.left;
      await later();
      const moved = button().getBoundingClientRect().left !== first.left;
      getSelection().collapseToEnd(); await wait();
      const collapsed = !!button();
      await pick(find('Question 1', '.transcript'));
      return { dragging, atOnce, settled, kept, moved, collapsed, own: !!button() };
    `);
    expect(got).toEqual({
      dragging: false,
      atOnce: false,
      settled: true,
      kept: true,
      moved: true,
      collapsed: false,
      own: false,
    });
  }, 60_000);

  it('comes for words selected in an answer that was still coming, once that has ended', async () => {
    const got = await page(`
      p.asks(3); p.busy(); p.says(3, 'It hunts voles in long grass.\\n\\n');
      // Words that have faded in are not drawn again as more come after them.
      for (const word of 'Beetles too, and now and then a small bird that is slow'.split(' ')) { p.says(3, word + ' '); await soon(); }
      await later();
      await pick(find('hunts voles', '.assistant.streaming'));
      const coming = !!button();
      p.says(3, 'to leave.'); await later();
      const still = !!button();
      p.ends(3); await later();
      const ended = [getSelection().toString(), !!button()];
      // Not for a selection that is gone by then.
      p.asks(4); p.says(4, 'More of it'); await wait();
      await pick(find('More of', '.assistant.streaming'));
      getSelection().removeAllRanges();
      p.ends(4); await later();
      return { coming, still, ended, gone: !!button() };
    `);
    expect(got).toEqual({ coming: false, still: false, ended: ['hunts voles', true], gone: false });
  }, 60_000);

  it('goes with the words it was for, when the answer is drawn again or the page changes', async () => {
    const got = await page(`
      await pick(find('kestrel'), find('fanned'));
      const shown = !!button();
      // Words between the two ends change, as React changes them: the selection stands, over other words.
      const { node } = find('open ground');
      node.data = node.data.replace('open', 'closed');
      await wait();
      const redrawn = { selected: getSelection().toString().includes('closed ground'), button: !!button() };
      await pick(find('second answer', '.transcript'));
      const again = !!button();
      p.leave(); await wait();
      return { shown, redrawn, again, left: !!button() };
    `);
    expect(got).toEqual({ shown: true, redrawn: { selected: true, button: false }, again: true, left: false });
  }, 60_000);

  it('takes Tab and Escape for itself, and only hides for Escape', async () => {
    const got = await page(`
      p.asks(3); p.busy(); p.says(3, 'Working on it'); await wait();
      await pick(find('hovers over'));
      const tab = press('Tab').defaultPrevented;
      const reached = document.activeElement === button();
      const kept = getSelection().toString();
      const escape = press('Escape').defaultPrevented;
      await wait();
      const hidden = { button: !!button(), stopped: sent('turn.interrupt').length, selected: getSelection().toString() };
      await later();
      const stays = !!button();
      press('Escape'); await wait();
      return { tab, reached, kept, escape, hidden, stays, next: p.requests.some(([m]) => /interrupt|cancel|stop/.test(m)) };
    `);
    expect(got).toEqual({
      tab: true,
      reached: true,
      kept: 'hovers over',
      escape: true,
      hidden: { button: false, stopped: 0, selected: 'hovers over' },
      stays: false,
      // The next one is the turn's, as ever.
      next: true,
    });
  }, 60_000);

  it('leaves Escape and Tab to what has its own: the Find bar, a menu over the page', async () => {
    const got = await page(`
      const heard = [];
      const add = (html) => {
        const el = document.createElement('div');
        el.innerHTML = html;
        document.body.append(el);
        el.addEventListener('keydown', (e) => heard.push([el.firstChild.id, e.key, e.defaultPrevented]));
        return el;
      };
      const bar = add('<div id="find" data-keeps-escape><button>Next</button></div>');
      const menu = add('<div id="menu" popover="manual"><button>Copy</button></div>');
      await pick(find('hovers over'));
      bar.querySelector('button').focus();
      press('Escape'); await wait();
      const shown = !!button();
      document.getElementById('page').focus();
      menu.firstChild.showPopover();
      menu.querySelector('button').focus();
      press('Escape'); press('Tab'); await wait();
      const open = { button: !!button(), focus: document.activeElement.textContent };
      menu.firstChild.hidePopover();
      document.getElementById('page').focus();
      // Shift and Tab goes back from the words, as anywhere on the page.
      const back = press('Tab', { shiftKey: true }).defaultPrevented;
      const own = press('Escape').defaultPrevented; await wait();
      return { heard, shown, open, back, own, left: !!button() };
    `);
    expect(got.heard).toEqual([
      ['find', 'Escape', false],
      ['menu', 'Escape', false],
      ['menu', 'Tab', false],
    ]);
    expect(got.open).toEqual({ button: true, focus: 'Copy' });
    expect(got).toMatchObject({ shown: true, back: false, own: true, left: false });
  }, 60_000);

  it('leaves an approval its keys, and a press on it answers no question', async () => {
    const got = await page(`
      await pick(find('hovers over'));
      p.question(); await later();
      const beside = !!button();
      click(button()); await wait();
      const asked = { answers: sent('prompt.answer'), text: box().value, card: !!document.querySelector('.prompt') };
      await later();
      await pick(find('open ground'));
      const escape = press('Escape'); await wait();
      const cancelled = sent('prompt.answer').length;
      p.answered();
      p.approve(); await later();
      await pick(find('open ground'));
      const tab = press('Tab').defaultPrevented;
      const withApproval = !!button();
      click(button()); await wait();
      const answersBefore = sent('decision.answer').length;
      await later();
      await pick(find('open ground'));
      press('Escape'); await wait();
      return { beside, asked, cancelled, tab, withApproval, answersBefore, answers: sent('decision.answer').map((a) => a.answer ?? a.choice) };
    `);
    expect(got.beside).toBe(true);
    expect(got.asked).toEqual({ answers: [], text: '> hovers over\n', card: true });
    expect(got.cancelled).toBe(1);
    expect(got).toMatchObject({ tab: false, withApproval: true, answersBefore: 0 });
    expect(got.answers).toHaveLength(1);
  }, 60_000);

  it.each([
    ['1280 px', { width: 1280, height: 800 }],
    ['375 px', { width: 375, height: 667 }],
  ])(
    'stays inside the window and clear of the message box at %s',
    async (_, size) => {
      const got = await page(
        `
      const dock = () => document.querySelector('.dock').getBoundingClientRect().top;
      const scroller = document.querySelector('.astryx-chat-layout');
      const spots = [];
      const places = [find('The '), find('to spare'), find('return true'), find('It dives at last')];
      const line = () => getSelection().getRangeAt(0).getClientRects()[0];
      for (const dir of ['ltr', 'rtl']) {
        document.documentElement.dir = dir;
        for (const place of places)
          for (const edge of ['fade', 'top', 'bottom']) {
            document.activeElement?.blur();
            select(place);
            // The line stands in the fade under the top bar, right under that, or right over the message box, where the
            // page scrolls so far.
            const under = { fade: 12, top: 100 }[edge];
            const from = under === undefined ? line().bottom - dock() + 4 : line().top - scroller.getBoundingClientRect().top - under;
            scroller.scrollTop += from;
            for (let tries = 0; !button() && tries < 40; tries++) await soon();
            const b = button()?.getBoundingClientRect();
            const where = [dir, edge, place.node.data.slice(0, 20)];
            if (!b) spots.push([...where, 'none']);
            else {
              const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
              const inside = b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= dock();
              const covers = b.top < line().bottom && b.bottom > line().top;
              if (!inside || covers || !button().contains(at)) spots.push([...where, b.toJSON(), line().toJSON(), dock()]);
            }
            getSelection().removeAllRanges();
            await soon();
          }
      }
      return { spots, sideways: scroller.scrollWidth - scroller.clientWidth };
    `,
        size,
      );
      expect(got).toEqual({ spots: [], sideways: 0 });
    },
    60_000,
  );

  // The browser moves every live Range at every change of the page: with 3,000 lines of code on it and one for each
  // coloured word, putting as many lines in the message box (a quote, a paste) froze the page for over two seconds.
  it('finds code coloured by ranges that cost a change of the page nothing', async () => {
    const got = await page(`
      const words = (name) => [...CSS.highlights.get(name)].map((r) => [r.constructor.name, r.startContainer.data.slice(r.startOffset, r.endOffset)]);
      return { keywords: words('tok-keyword') };
    `);
    expect(got.keywords).toEqual(['function', 'if', 'return', 'true'].map((word) => ['StaticRange', word]));
  }, 60_000);

  it('covers none of several lines that are selected, whatever of them is in view', async () => {
    const got = await page(
      `
      const scroller = document.querySelector('.astryx-chat-layout');
      const dock = () => document.querySelector('.dock').getBoundingClientRect().top;
      /** Where each selected word is drawn. */
      const words = () => {
        const range = getSelection().getRangeAt(0);
        const texts = document.createTreeWalker(document.querySelector('.assistant'), NodeFilter.SHOW_TEXT);
        const boxes = [];
        for (let node = texts.nextNode(); node; node = texts.nextNode()) {
          if (!range.intersectsNode(node) || node.parentElement.closest('.katex, .code-head, button')) continue;
          const part = document.createRange();
          part.setStart(node, node === range.startContainer ? range.startOffset : 0);
          part.setEnd(node, node === range.endContainer ? range.endOffset : node.length);
          boxes.push(...part.getClientRects());
        }
        return boxes;
      };
      const spots = [];
      const spans = { some: [find('function'), find('return true')], all: [find('The '), find('dives at last')] };
      for (const [name, [from, to]] of Object.entries(spans))
        for (const backward of [false, true])
          for (const off of [0, 40, 80, 120]) {
            scroller.scrollTop = 0;
            select(from, to, backward);
            // The last line stands at the message box, or the first at the top bar, and then further out of view.
            const all = words();
            const by = backward ? all[0].top - scroller.getBoundingClientRect().top - 60 + off : all.at(-1).bottom - dock() + 4 - off;
            scroller.scrollTop += by;
            await later();
            const b = button()?.getBoundingClientRect();
            const on = b && words().filter((w) => b.left < w.right && b.right > w.left && b.top < w.bottom && b.bottom > w.top);
            if (!b || on.length > 0) spots.push([name, backward, off, b?.toJSON() ?? 'none', on?.[0]?.toJSON()]);
            getSelection().removeAllRanges(); await soon();
          }
      return spots;
    `,
      { width: 800, height: 420 },
    );
    expect(got).toEqual([]);
  }, 60_000);

  it('goes along when the code its words are in scrolls, and when the column gets another width', async () => {
    const got = await page(`
      p.turn(3, '~~~ts\\nconst wide = call(' + 'argument, '.repeat(30) + 'last);\\n~~~'); await wait();
      await pick(find('wide', '.transcript'));
      const apart = () => {
        const [b, w] = [button().getBoundingClientRect(), getSelection().getRangeAt(0).getBoundingClientRect()];
        return [(b.left + b.right) / 2 - (w.left + w.right) / 2, b.top - w.bottom].map(Math.round);
      };
      const at = () => Math.round(button().getBoundingClientRect().left);
      await pick(find('argument, argument, argument', '.transcript'));
      const start = { apart: apart(), at: at() };
      let scroller = getSelection().anchorNode.parentElement;
      while (scroller.scrollWidth <= scroller.clientWidth) scroller = scroller.parentElement;
      scroller.scrollLeft = 40; await wait();
      const scrolled = { apart: apart(), by: start.at - at() };
      await pick(find('to spare'));
      const wide = apart();
      const before = at();
      document.getElementById('page').style.width = '500px'; await wait();
      return { start: start.apart, scrolled, wide, narrow: apart(), moved: at() !== before };
    `);
    expect(got.scrolled).toEqual({ apart: got.start, by: 40 });
    expect(got.narrow).toEqual(got.wide);
    expect(got.moved).toBe(true);
  }, 60_000);

  it('is not there under a finger, where the phone’s own menu stands over the words', async () => {
    const got = await page(
      `
      await pick(find('hovers over'));
      // The action search has the words all the same.
      return { button: !!button(), words: T.quotableWords() };
    `,
      TALL,
      `
      const real = window.matchMedia.bind(window);
      window.matchMedia = (query) =>
        query === '(pointer: coarse)' ? Object.defineProperty(real(query), 'matches', { value: true }) : real(query);
    `,
    );
    expect(got).toEqual({ button: false, words: 'hovers over' });
  }, 60_000);

  it('is not placed again for each word of an answer that comes in below', async () => {
    const got = await page(`
      p.asks(3); p.busy(); p.says(3, 'Go '); await wait();
      await pick(find('hovers over'));
      const top = () => Math.round(button().getBoundingClientRect().top - find('hovers over').node.parentElement.getBoundingClientRect().top);
      const before = top();
      let reads = 0;
      const real = document.getSelection.bind(document);
      document.getSelection = () => { reads++; return real(); };
      for (let i = 0; i < 40; i++) { p.says(3, 'word ' + i + '\\n\\n'); await soon(); }
      return { reads, moved: top() - before };
    `);
    expect(got.moved).toBe(0);
    expect(got.reads).toBeLessThan(5);
  }, 60_000);

  it('moves with the page as it scrolls', async () => {
    const got = await page(
      `
      const scroller = document.querySelector('.astryx-chat-layout');
      scroller.scrollTop = 0; await wait();
      await pick(find('fanned'));
      const apart = () => button().getBoundingClientRect().top - document.querySelector('.assistant').getBoundingClientRect().top;
      const before = [apart(), button().getBoundingClientRect().top];
      scroller.scrollTop = 40; await wait();
      return { before, after: [apart(), button().getBoundingClientRect().top] };
    `,
      { width: 800, height: 400 },
    );
    expect(got.after[0]).toBeCloseTo(got.before[0], 0);
    expect(got.after[1]).toBeCloseTo(got.before[1] - 40, 0);
  }, 60_000);

  it('is in the action search too, for what was selected as that opened', async () => {
    const got = await page(`
      const rows = () => [...document.querySelectorAll('dialog.action-search [role="option"] .menu-name')].map((r) => r.textContent);
      const open = async () => { press('p', { metaKey: true }); await wait(); };
      await open();
      const without = rows().includes('Quote in message');
      press('Escape'); await later();
      select(find('hovers over'));
      await open();
      const offered = rows().includes('Quote in message');
      write(document.querySelector('dialog.action-search input'), 'quote'); await wait();
      press('Enter'); await wait();
      return { without, offered, text: box().value, focus: document.activeElement === box(), failed: sent('fail') };
    `);
    expect(got).toEqual({ without: false, offered: true, text: '> hovers over\n', focus: true, failed: [] });
  }, 60_000);
});
