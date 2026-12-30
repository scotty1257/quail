import { describe, expect, it } from 'vitest';
import {
  DRAWING,
  type DrawClock,
  drawOnce,
  followAssistive,
  itemsAtRest,
  OFFSCREEN,
  type SkipGate,
} from '../web/src/resting';
import type { TranscriptPart, TranscriptRow } from '../web/src/rows';
import { CSS, rulesOf } from './css';
import { inPage } from './terminal-harness';

const message = (id: string) => ({ kind: 'message', row: { id, kind: 'user' } }) as unknown as TranscriptPart;
const turn = (id: string, ...rows: object[]) => ({ kind: 'turn', id, rows }) as unknown as TranscriptPart;
const answer = (streaming = false) => ({ kind: 'assistant', block: { streaming } });
const call = (state: string, waiting?: string) => ({ kind: 'call', call: { state, waiting } });

describe('itemsAtRest', () => {
  it('rests every message and turn before the newest message, and nothing after', () => {
    const parts = [message('a'), turn('ta', answer()), message('b'), turn('tb', answer())];
    expect([...itemsAtRest(parts)]).toEqual(['a', 'ta']);
    expect(itemsAtRest(parts.slice(0, 2)).size).toBe(0);
    expect(itemsAtRest([]).size).toBe(0);
  });

  it('never rests an earlier turn that still streams, runs, waits for an answer or folds something that does', () => {
    const busy: object[] = [
      answer(true),
      { kind: 'thinking', streaming: true },
      { kind: 'approval', block: {} },
      { kind: 'tools', pieces: [call('running')] },
      { kind: 'tools', pieces: [call('done', 'approval')] },
      { kind: 'tools', pieces: [{ kind: 'steps', steps: [call('running')] }] },
      { kind: 'activity', phase: 'running', steps: [] },
      { kind: 'activity', phase: 'done', steps: [{ kind: 'thinking', streaming: true }] },
    ];
    for (const row of busy)
      expect([...itemsAtRest([turn('t', answer(), row), message('z')])], JSON.stringify(row)).toEqual([]);
  });

  it('rests a turn whose tools are done and whose approval was answered', () => {
    const rows = [
      { kind: 'thinking', streaming: false },
      { kind: 'approval', block: { answer: 'allow' } },
      { kind: 'tools', pieces: [call('done')] },
      { kind: 'activity', phase: 'done', steps: [{ kind: 'tools', pieces: [call('error')] }] },
    ] as unknown as TranscriptRow[];
    expect([...itemsAtRest([turn('t', ...rows), message('z')])]).toEqual(['t']);
  });
});

/** The page's root as a map of its attributes. */
function fakeRoot() {
  const attributes = new Map<string, string>();
  return {
    attributes,
    setAttribute: (name: string, value: string) => void attributes.set(name, value),
    removeAttribute: (name: string) => void attributes.delete(name),
  };
}

describe('followAssistive', () => {
  it('leaves everything drawn until the app says that nothing assistive is on', () => {
    const root = fakeRoot();
    let say: (isOn: unknown) => void = () => {};
    followAssistive(root, {
      onAssistive: (fn) => {
        say = fn;
        return () => {};
      },
    });
    expect(root.attributes.size).toBe(0);
    say(false);
    expect(root.attributes.get(OFFSCREEN)).toBe('skipped');
    say(true);
    expect(root.attributes.get(OFFSCREEN)).toBe('drawn');
  });

  it('draws everything for an answer that is not a plain false, though one came before', () => {
    for (const odd of [undefined, null, 0, '', 'false', {}]) {
      const root = fakeRoot();
      followAssistive(root, {
        onAssistive: (fn) => {
          fn(false);
          fn(odd);
          return () => {};
        },
      });
      expect(root.attributes.get(OFFSCREEN), String(odd)).toBe('drawn');
    }
  });

  it('draws everything in a browser and under a preload that does not know the question', () => {
    for (const bridge of [undefined, {}]) {
      const root = fakeRoot();
      root.setAttribute(OFFSCREEN, 'skipped');
      followAssistive(root, bridge)();
      expect(root.attributes.size).toBe(0);
    }
  });
});

/** A transcript of `count` items at rest, a clock run by hand and a gate to open and shut. */
function fakeDrawing(count: number, isOpen = true) {
  const item = (n: number) => {
    const attributes = new Set<string>();
    return {
      n,
      isDrawing: () => attributes.has(DRAWING),
      setAttribute: (name: string) => void attributes.add(name),
      removeAttribute: (name: string) => void attributes.delete(name),
    };
  };
  const items = Array.from({ length: count }, (_, n) => item(n));
  const waiting: (() => void)[] = [];
  const clock: DrawClock = {
    idle: (fn) => void waiting.push(fn),
    frame: (fn) => void waiting.push(fn),
    hold: () => () => {},
  };
  let changed = () => {};
  const gate: SkipGate = {
    isOpen: () => isOpen,
    follow: (_list, fn) => {
      changed = fn;
      return () => {
        changed = () => {};
      };
    },
  };
  return {
    drawer: drawOnce({ querySelectorAll: () => items } as unknown as Element, gate, clock),
    waiting,
    tick: () => waiting.shift()?.(),
    drawing: () => items.filter((i) => i.isDrawing()).map((i) => i.n),
    add: () => items.push(item(items.length)),
    setOpen: (open: boolean) => {
      isOpen = open;
      changed();
    },
    /** Runs until nothing waits; the batches drawn, in order. */
    drain() {
      const batches: number[][] = [];
      for (let last = ''; waiting.length > 0; ) {
        this.tick();
        const now = this.drawing();
        if (now.length > 0 && now.join() !== last) batches.push(now);
        last = now.join();
      }
      return batches;
    },
  };
}

const from = (first: number, count: number) => Array.from({ length: count }, (_, i) => first + i);

describe('drawOnce', () => {
  it('draws each item once, twelve at a time from the newest, for two frames each', () => {
    const d = fakeDrawing(30);
    d.drawer.wake();
    expect(d.drawing()).toEqual([]);
    d.tick();
    expect(d.drawing()).toEqual(from(18, 12));
    d.tick();
    expect(d.drawing()).toEqual(from(18, 12));
    d.tick();
    expect(d.drawing()).toEqual([]);
    expect(d.drain()).toEqual([from(6, 12), from(0, 6)]);
    d.drawer.wake();
    expect(d.drain()).toEqual([]);
  });

  it('draws only what is new when woken again, and runs once however often it is woken', () => {
    const d = fakeDrawing(3);
    d.drawer.wake();
    d.drawer.wake();
    expect(d.waiting).toHaveLength(1);
    d.drain();
    d.add();
    d.drawer.wake();
    expect(d.drain()).toEqual([[3]]);
  });

  it('does nothing while the gate is shut, and draws what is left once it opens', () => {
    const d = fakeDrawing(2, false);
    d.drawer.wake();
    expect(d.waiting).toEqual([]);
    d.setOpen(true);
    expect(d.drain()).toEqual([[0, 1]]);
    d.setOpen(false);
    d.add();
    d.drawer.wake();
    expect(d.waiting).toEqual([]);
    d.setOpen(true);
    expect(d.drain()).toEqual([[2]]);
  });

  it('stops between batches when the gate shuts or the page goes, leaving no item marked', () => {
    for (const end of ['shut', 'stop']) {
      const d = fakeDrawing(30);
      d.drawer.wake();
      d.tick();
      if (end === 'shut') d.setOpen(false);
      else d.drawer.stop();
      expect(d.drain(), end).toEqual([from(18, 12)]);
      expect(d.drawing(), end).toEqual([]);
    }
  });
});

describe('the rule that leaves items undrawn', () => {
  const GATE = `:root[${OFFSCREEN}="skipped"] `;
  const IN_APP = `:root[${OFFSCREEN}] `;

  it('applies on a screen while the app says no tool is on, and what goes with it in the app alone', () => {
    const rules = rulesOf(CSS).filter((r) => /content-visibility|contain-intrinsic|overflow-clip-margin/.test(r.body));
    expect(rules).toHaveLength(3);
    for (const rule of rules) {
      expect(rule.at).toEqual(['@media screen', '@supports (content-visibility: auto) and (overflow-anchor: auto)']);
      const gate = rule.body.includes('content-visibility') ? GATE : IN_APP;
      for (const selector of rule.selectors) expect(selector.startsWith(gate), selector).toBe(true);
    }
    const names = rulesOf(CSS).filter((r) => r.selectors.some((s) => s.includes(OFFSCREEN)));
    expect(names).toEqual(rules);
  });

  it('spares the message being edited and an item drawOnce is drawing', () => {
    const [rule] = rulesOf(CSS).filter((r) => /(^|;)\s*content-visibility/.test(r.body));
    expect(rule.selectors).toEqual([`${GATE}.transcript > [data-rests]:not([data-editing], [${DRAWING}])`]);
  });
});

/** The stylesheet's own rules for items at rest, as the page has them. */
const RULES = CSS.slice(CSS.indexOf('@media screen {\n  @supports (content-visibility'));
const SHEET = `:root { --spacing-3: 12px; --spacing-8: 32px; } body { margin: 0; } ol { margin: 0; padding: 0; }
  .scroller { height: 400px; overflow-y: auto; } li { list-style: none; } li p { margin: 0; height: 90px; }
  ${RULES.slice(0, RULES.indexOf('\n}\n') + 3)}`;

const LIST = `<div class="scroller"><ol class="transcript">${Array.from(
  { length: 60 },
  (_, i) => `<li data-rests><p id="p${i}">Words ${i}</p></li>`,
).join('')}</ol></div>`;

describe.runIf(process.platform === 'darwin')('items at rest in a real page', () => {
  it('are skipped only while the app says no tool is on, and hold their real heights once drawn', async () => {
    const got = await inPage({
      entry: { stdin: { contents: `export * from './web/src/resting';`, resolveDir: process.cwd(), loader: 'ts' } },
      body: LIST,
      css: SHEET,
      script: `
        const box = document.querySelector('.scroller');
        const shown = () => document.getElementById('p50').checkVisibility({ contentVisibilityAuto: true });
        const seen = [];
        const note = () => seen.push([shown(), box.scrollHeight]);
        let say;
        T.followAssistive(document.documentElement, { onAssistive: (fn) => { say = fn; return () => {}; } });
        T.drawOnce(document.querySelector('ol')).wake();
        await wait(); note();
        say(false);
        for (let i = 0; i < 40 && box.scrollHeight !== 5400; i++) await wait();
        await wait(); note();
        say(true); await wait(); note();
        return seen;`,
    });
    expect(got).toEqual([
      [true, 5400],
      [false, 5400],
      [true, 5400],
    ]);
  }, 60_000);

  it('leave the reader where they are when a tool is turned off again', async () => {
    const got = await inPage({
      entry: { stdin: { contents: `export * from './web/src/resting';`, resolveDir: process.cwd(), loader: 'ts' } },
      body: LIST,
      css: SHEET,
      script: `
        const box = document.querySelector('.scroller');
        document.documentElement.setAttribute(T.OFFSCREEN, 'drawn');
        await wait();
        box.scrollTop = 2700;
        await wait();
        const top = () => Math.round(document.getElementById('p30').getBoundingClientRect().top);
        const was = top();
        document.documentElement.setAttribute(T.OFFSCREEN, 'skipped');
        await wait();
        const isSkipped = !document.getElementById('p1').checkVisibility({ contentVisibilityAuto: true });
        return { isSkipped, moved: top() - was, height: box.scrollHeight };`,
    });
    expect(got).toEqual({ isSkipped: true, moved: 0, height: 5400 });
  }, 60_000);

  it('keep the reader where they are as the items above are drawn, where the browser does not', async () => {
    const got = await inPage({
      entry: { stdin: { contents: `export * from './web/src/resting';`, resolveDir: process.cwd(), loader: 'ts' } },
      body: LIST,
      css: `${SHEET} .scroller { overflow-anchor: none; } li p { height: 900px; }`,
      script: `
        const box = document.querySelector('.scroller');
        document.documentElement.setAttribute(T.OFFSCREEN, 'skipped');
        await wait();
        const seen = document.getElementById('p58');
        box.scrollTop = box.scrollHeight;
        await wait();
        box.scrollTop -= 60;
        await wait();
        const was = seen.getBoundingClientRect().top;
        const tops = new Set();
        T.drawOnce(document.querySelector('ol')).wake();
        for (let i = 0; i < 200 && box.scrollHeight !== 54000; i++) {
          await new Promise((r) => setTimeout(r, 5));
          tops.add(Math.round(seen.getBoundingClientRect().top - was));
        }
        return { height: box.scrollHeight, tops: [...tops] };`,
    });
    expect(got).toEqual({ height: 54000, tops: [0] });
  }, 60_000);

  /** Draws the items while `act` runs, and says how many marks `drawOnce` made meanwhile and in a while after. */
  const drawnWhile = (act: string) =>
    inPage({
      entry: { stdin: { contents: `export * from './web/src/resting';`, resolveDir: process.cwd(), loader: 'ts' } },
      body: LIST,
      css: SHEET,
      script: `
        document.documentElement.setAttribute(T.OFFSCREEN, 'skipped');
        await wait();
        const list = document.querySelector('ol');
        const box = document.querySelector('.scroller');
        const still = (ms) => new Promise((r) => setTimeout(r, ms));
        const send = (type, init) => list.dispatchEvent(new PointerEvent(type, { bubbles: true, ...init }));
        let marks = 0;
        new MutationObserver((all) => { marks += all.length; }).observe(list, { subtree: true, attributeFilter: [T.DRAWING] });
        T.drawOnce(list).wake();
        ${act}
        const during = marks;
        for (let i = 0; i < 20 && marks === during; i++) await wait();
        return { during, goesOn: marks > during };`,
    });

  it.each([
    ['turns the wheel', `for (let i = 0; i < 8; i++) { send('wheel'); await still(60); }`],
    ['types', `for (let i = 0; i < 8; i++) { send('keydown'); await still(60); }`],
    [
      'is carried by a scroll they did not make by hand',
      `for (let i = 0; i < 8; i++) { box.scrollTop += 5; await still(60); }`,
    ],
    [
      'holds the scrollbar still, let go with no more than a move',
      `send('pointerdown', { buttons: 1 }); await still(900); send('pointermove', { buttons: 0 });`,
    ],
    ['presses until the button comes up', `send('pointerdown', { buttons: 1 }); await still(600); send('pointerup');`],
    [
      'presses until the press is taken away',
      `send('pointerdown', { buttons: 1 }); await still(600); send('pointercancel');`,
    ],
    [
      'presses until the app loses the focus',
      `send('pointerdown', { buttons: 1 }); await still(600); window.dispatchEvent(new Event('blur'));`,
    ],
  ])(
    'wait while the reader %s, and go on after',
    async (_what, act) => {
      expect(await drawnWhile(act)).toEqual({ during: 0, goesOn: true });
    },
    60_000,
  );

  it('go on in a held press though a field loses the focus, and draw an item that takes the place of another', async () => {
    expect(
      await drawnWhile(`
        send('pointerdown', { buttons: 1 });
        const field = document.body.appendChild(document.createElement('input'));
        field.focus();
        field.blur();
        field.dispatchEvent(new FocusEvent('blur'));
        await still(500);
        if (marks > 0) throw new Error('drawn under a held press');
        send('pointerup');
        for (let last = -1; last !== marks || marks === 0; ) { last = marks; await still(600); }
        list.children[3].replaceWith(list.children[3].cloneNode(true));`),
    ).toEqual({ during: 120, goesOn: true });
  }, 60_000);
});
