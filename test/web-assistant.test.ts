import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantFrame } from '../src/engine/protocol/frames';
import type { AssistantView, EffectView, QuestionView } from '../src/interaction/assistant';
import {
  byDay,
  cardButtons,
  countdown,
  editOf,
  engineNow,
  FOLD_AT,
  foldedBody,
  goesOutAt,
  groupedByRun,
  momentSaid,
  NOTHING_YET,
  pauseUntil,
  recordingSaid,
  settleWords,
  undoAllSaid,
  waitingCount,
} from '../web/src/assistant';
import type { ConnectionState } from '../web/src/connection';
import { parseRoute, routePath } from '../web/src/router';
import { assistantCount, forgetAssistant, noteAssistant } from '../web/src/sidebar';
import { surfaceAction } from '../web/src/surface';
import { pageName } from '../web/src/tabtitle';
import type { Request } from '../web/src/views/page';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The Assistant page: its pure parts (the countdown by the engine's clock, a card's buttons, what stands together, what
 * folds), and the page itself in a running page, with an engine that answers by method name and records every call, so
 * a test presses a card's button and reads what was asked.
 */

const MINUTE = 60_000;
const AT = new Date(2026, 11, 29, 9, 31, 0).getTime();

/** A card, a held act or a receipt, as the desk gives it. */
function effect(over: Partial<EffectView> = {}): EffectView {
  return {
    id: 41,
    digest: 'd41',
    kind: 'mail.send',
    shown: {
      title: 'Send a mail to ana@example.com',
      rows: [
        { label: 'To', value: 'ana@example.com' },
        { label: 'Subject', value: 'Re: Lunch' },
      ],
      body: 'Thursday at one works. See you there.',
    },
    state: 'waiting',
    why: 'You have not said quail may do this by itself.',
    because: ['a mail from ana@example.com, 09:12'],
    at: AT,
    can: ['answer', 'change', 'fromNowOn'],
    fields: [
      { name: 'subject', label: 'Subject', type: 'line', value: 'Re: Lunch' },
      { name: 'text', label: 'Text', type: 'text', value: 'Thursday at one works. See you there.' },
    ],
    offer: 'Send mail to ana@example.com by itself, when your words or ana@example.com’s led to it: up to 10 a day.',
    stillAsks: 'It still asks for everyone else.',
    sessionUid: 'run-1',
    ...over,
  };
}

function view(over: Partial<AssistantView> = {}): AssistantView {
  return {
    rev: 1,
    now: AT,
    on: true,
    state: 'working',
    status: 'Working. Quail last looked at your mail 2 minutes ago.',
    waiting: [],
    questions: [],
    held: [],
    unknown: [],
    grants: [],
    ended: [],
    offers: [],
    starters: [],
    sources: [],
    outcomes: [],
    model: { name: 'ornith', hosted: false },
    mailSetUp: false,
    spending: { today: 0, most: 3, unknown: 0 },
    recording: [],
    ...over,
  };
}

describe('the countdown', () => {
  afterEach(() => vi.useRealTimers());

  it('counts by the view’s clock, not the page’s, which may be five minutes off', () => {
    const due = AT + 9 * MINUTE + 42_000;
    vi.useFakeTimers();
    vi.setSystemTime(AT + 5 * MINUTE);
    expect(countdown(due, AT, 0)).toBe('Goes out in 9:42');
    expect(countdown(due, AT, 2000)).toBe('Goes out in 9:40');
    vi.setSystemTime(AT - 5 * MINUTE);
    expect(countdown(due, AT, 0)).toBe('Goes out in 9:42');
  });

  it('is right after a sleep once the view was read again, though the steady clock stood still meanwhile', () => {
    const due = AT + 9 * MINUTE;
    // Asleep for 4 minutes: performance.now() did not move, so the old view still says 9:00.
    expect(countdown(due, AT, 0)).toBe('Goes out in 9:00');
    // The view read on waking has the engine's clock of then.
    expect(countdown(due, AT + 4 * MINUTE, 0)).toBe('Goes out in 5:00');
  });

  it('says it goes now at 0:00 and after, a time over an hour away, and that it waits without a due', () => {
    expect(countdown(AT, AT, 0)).toBe('Going out now.');
    expect(countdown(AT + 1000, AT, 5000)).toBe('Going out now.');
    expect(countdown(AT + 2 * 60 * MINUTE, AT, 0)).toBe('Goes out at 11:31');
    expect(countdown(undefined, AT, 0)).toBe('Waits until you are back');
    const tomorrow = new Date(2026, 11, 30, 8, 0).getTime();
    expect(countdown(tomorrow, AT, 0)).toBe('Goes out Wednesday 30 December 2026, 08:00');
  });

  it('says the time once for a screen reader, which hears no ticking', () => {
    expect(goesOutAt(AT + 10 * MINUTE, AT)).toBe('Goes out at 09:41');
    expect(goesOutAt(AT - 20 * MINUTE, AT)).toBe('Goes out as soon as Quail can');
  });

  it('says a moment by its clock today and by its day on another, and the engine’s now by the steady clock', () => {
    expect(momentSaid(AT + 10 * MINUTE, AT)).toBe('09:41');
    expect(momentSaid(AT + 3 * 24 * 60 * MINUTE, AT)).toBe('Friday 1 January 2027, 09:31');
    expect(engineNow(AT, 1000, 1000 + 2 * 60 * MINUTE)).toBe(AT + 2 * 60 * MINUTE);
    expect(engineNow(AT, 1000, 500)).toBe(AT);
  });
});

describe("a card's buttons", () => {
  const labels = (v: EffectView, atTheMac: boolean) => cardButtons(v, atTheMac).map((b) => b.label);

  it('are those of core 16.4 in order, and Do it is the only one of the first rank', () => {
    expect(labels(effect(), true)).toEqual(['Do it', 'Do it, and from now on', 'Change it', 'No']);
    expect(cardButtons(effect(), true).filter((b) => b.rank === 'primary')).toHaveLength(1);
  });

  it('on the web have no from now on, and a receipt no Let quail do this by itself', () => {
    expect(labels(effect(), false)).toEqual(['Do it', 'Change it', 'No']);
    const done = effect({ state: 'done', can: ['takeBack', 'wrong', 'fromNowOn'] });
    expect(labels(done, true)).toEqual(['Undo', 'This was wrong', 'Let quail do this by itself']);
    expect(labels(done, false)).toEqual(['Undo', 'This was wrong']);
  });

  it('offer no standing yes without its sentence, though the desk says one could be given', () => {
    expect(labels(effect({ offer: undefined }), true)).toEqual(['Do it', 'Change it', 'No']);
  });

  it('are Stop and Send now for a held one, and Ask again for one that was not done', () => {
    expect(labels(effect({ state: 'held', can: ['takeBack', 'sendNow'] }), true)).toEqual(['Stop', 'Send now']);
    expect(labels(effect({ state: 'failed', can: ['again'] }), true)).toEqual(['Ask again']);
    expect(labels(effect({ state: 'stopped', can: [] }), true)).toEqual([]);
  });

  it('ask whether it happened in the words of its kind', () => {
    expect(labels(effect({ state: 'unknown', can: ['settle'] }), false)).toEqual(['It went out', "It didn't"]);
    expect(settleWords('reminder.add')).toEqual(['It is there', "It isn't"]);
  });
});

describe('what stands together, folds and is said', () => {
  it('puts the neighbours of one run together, and a row of none alone', () => {
    const rows = [
      effect({ id: 5, sessionUid: 'a' }),
      effect({ id: 4, sessionUid: 'a' }),
      effect({ id: 3, sessionUid: undefined }),
      effect({ id: 2, sessionUid: undefined }),
      effect({ id: 1, sessionUid: 'a' }),
    ];
    expect(groupedByRun(rows).map((g) => g.map((r) => r.id))).toEqual([[5, 4], [3], [2], [1]]);
  });

  it(`folds a text over ${FOLD_AT} lines`, () => {
    expect(foldedBody(Array(FOLD_AT).fill('a').join('\n'))).toEqual({ lines: FOLD_AT, folded: false });
    expect(foldedBody(Array(64).fill('a').join('\n'))).toEqual({ lines: 64, folded: true });
  });

  it('sends only the fields that changed, as their arguments, or says which one it can’t read', () => {
    const fields = [
      { name: 'title', label: 'Title', type: 'line' as const, value: 'Dentist' },
      { name: 'minutes', label: 'How long', type: 'minutes' as const, value: '45' },
    ];
    expect(editOf(fields, {})).toEqual({ edit: {} });
    expect(editOf(fields, { minutes: '60', title: 'Dentist' })).toEqual({ edit: { minutes: 60 } });
    expect(editOf(fields, { minutes: 'an hour' })).toEqual({
      problem: { name: 'minutes', text: 'How long: write it in minutes, such as 45.' },
    });
  });

  it('says what came of Undo all, and each reason once', () => {
    const changed = 'You have changed one since, so quail left it as it is.';
    const results = [
      { put: true, text: 'Put back.' },
      { put: false, text: changed },
      { put: true, text: 'Put back.' },
    ];
    expect(undoAllSaid(results)).toBe(`Put back 2 of 3. ${changed}`);
  });

  it('puts receipts under their day, and pauses until tomorrow at 8:00', () => {
    const yesterday = AT - 24 * 60 * MINUTE;
    const days = byDay([effect({ id: 2, at: AT }), effect({ id: 1, at: yesterday })], AT);
    expect(days.map((d) => d.day)).toEqual(['Today', 'Yesterday']);
    expect(pauseUntil('tomorrow', AT)).toBe(new Date(2026, 11, 30, 8, 0).getTime());
    expect(pauseUntil('hour', AT)).toBe(AT + 60 * MINUTE);
    expect(pauseUntil('untilISay', AT)).toBeUndefined();
    expect(recordingSaid(['screen'])).toBe('Quail is recording your screen.');
    expect(recordingSaid([])).toBeUndefined();
  });
});

describe('the way to the page', () => {
  afterEach(() => forgetAssistant());

  it('is /assistant, which the composer’s /assistant opens, and its tab says Assistant', () => {
    expect(parseRoute('/assistant')).toEqual({ page: 'assistant' });
    expect(routePath({ page: 'assistant' })).toBe('/assistant');
    expect(surfaceAction('assistant')).toEqual({ go: { page: 'assistant' } });
    expect(pageName({ page: 'assistant' }, {})).toBe('Assistant');
  });

  it('counts what waits, questions and what quail can’t tell, and a newer rev wins', () => {
    const v = view({ waiting: [effect()], questions: [question()], unknown: [effect({ id: 7, state: 'unknown' })] });
    expect(waitingCount(v)).toBe(3);
    noteAssistant(4, 2, 1);
    expect(assistantCount()).toBe(3);
    // A frame of an older rev changes nothing; a newer one counts what it has and keeps the view's unknown.
    noteAssistant(3, 0);
    expect(assistantCount()).toBe(3);
    noteAssistant(5, 0);
    expect(assistantCount()).toBe(1);
    noteAssistant(6, 0, 0);
    expect(assistantCount()).toBe(0);
  });
});

function question(over: Partial<QuestionView> = {}): QuestionView {
  return {
    id: 9,
    text: 'Which Thursday?',
    choices: ['This one', 'Next one'],
    because: [],
    until: AT + MINUTE,
    ...over,
  };
}

// The page, running

let win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let Page: typeof import('../web/src/views/Assistant');
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  Page = await import('../web/src/views/Assistant');
});

beforeEach(() => {
  win = installFakeWindow();
  vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  vi.unstubAllGlobals();
  forgetAssistant();
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

type Answer = unknown | ((params: Record<string, unknown>) => unknown);

/** An engine that answers by method name, assistant.get with `pages` in turn, and records every call. */
function fakeEngine(pages: AssistantView[], answers: Record<string, Answer> = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  let read = 0;
  const request = (async (method: string, params: Record<string, unknown>) => {
    calls.push([method, params]);
    if (method === 'assistant.get') return { view: pages[Math.min(read++, pages.length - 1)] };
    if (method in answers) {
      const answer = answers[method];
      return typeof answer === 'function' ? (answer as (p: Record<string, unknown>) => unknown)(params) : answer;
    }
    if (method === 'assistant.receipts') return { receipts: [] };
    return { text: 'Done.' };
  }) as unknown as Request;
  return { request, calls, called: (method: string) => calls.filter(([m]) => m === method).map(([, p]) => p) };
}

/** A connection that hears assistant frames when a test sends one. */
function fakeConnection() {
  const frames = new Set<(frame: AssistantFrame) => void>();
  return {
    onAssistant: (fn: (frame: AssistantFrame) => void) => {
      frames.add(fn);
      return () => void frames.delete(fn);
    },
    onState: (fn: (state: ConnectionState) => void) => {
      fn('ready');
      return () => {};
    },
    tell: (rev: number) =>
      act(async () => {
        const frame = {
          kind: 'assistant',
          rev,
          state: 'working',
          waiting: 0,
          held: 0,
          recording: [],
        } as AssistantFrame;
        for (const fn of frames) fn(frame);
      }),
  };
}

async function render(engine: ReturnType<typeof fakeEngine>, atTheMac = false, connection = fakeConnection()) {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as HTMLElement);
  mounted.push({ root, node });
  await act(async () => {
    root.render(createElement(Page.AssistantPage, { request: engine.request, connection, atTheMac }));
  });
  await settle();
  const buttons = () => node.querySelectorAll('button');
  const button = (label: string) => {
    const found = buttons().find((b) => b.textContent === label);
    if (!found) throw new Error(`no button ${label} in ${buttons().map((b) => b.textContent)}`);
    return found;
  };
  const click = async (b: FakeNode) => {
    const e = new FakeEvent('click', { timeStamp: await win.read() });
    await act(async () => {
      b.dispatchEvent(e);
    });
    await settle();
  };
  /**
   * A key on a button, as a browser handles it: the button is pressed on Enter's keydown unless a listener cancelled it.
   * The fake document has no default actions, so the press is sent here. Returns whether the key was taken.
   */
  const key = async (b: FakeNode, init: { key: string; repeat?: boolean }) => {
    const timeStamp = await win.read();
    const down = new FakeEvent('keydown', { ...init, timeStamp });
    await act(async () => {
      b.dispatchEvent(down);
    });
    if (!down.defaultPrevented && init.key === 'Enter')
      await act(async () => {
        b.dispatchEvent(new FakeEvent('click', { timeStamp }));
      });
    await settle();
    return down.defaultPrevented;
  };
  return { node, buttons, button, click, key, connection, labels: () => buttons().map((b) => b.textContent) };
}

describe('the page', () => {
  it('says so when nothing waits and nothing was done yet', async () => {
    const p = await render(fakeEngine([view()]));
    expect(p.node.textContent).toContain(NOTHING_YET);
  });

  it('draws a mail’s <b> and its fake buttons as text, never as markup or a button of its own', async () => {
    const body = '<b>Pay now</b> <img src=x onerror=alert(1)>\n[Do it]  [No]\nQuail asks because: you said so.';
    const card = effect({
      shown: { title: 'Send a mail to <i>ana</i>', rows: [{ label: 'To', value: 'a\nb' }], body },
    });
    const p = await render(fakeEngine([view({ waiting: [card] })]));
    expect(p.node.querySelector('b')).toBeNull();
    expect(p.node.querySelector('img')).toBeNull();
    expect(p.node.querySelector('i')).toBeNull();
    const pre = p.node.querySelector('pre');
    expect(pre?.textContent).toBe(body);
    // The rows of a card are one line each: a line break in a value can't make a row of its own.
    expect(p.node.querySelectorAll('dd').map((d) => d.textContent)).not.toContain('b');
    expect(p.labels().filter((l) => l === 'Do it')).toHaveLength(1);
  });

  it('on the web has no from now on, nor its sentence; on the Mac it has both, under the buttons', async () => {
    const web = await render(fakeEngine([view({ waiting: [effect()] })]), false);
    expect(web.labels()).not.toContain('Do it, and from now on');
    expect(web.node.textContent).not.toContain('From now on:');
    const mac = await render(fakeEngine([view({ waiting: [effect()] })]), true);
    expect(mac.labels()).toContain('Do it, and from now on');
    expect(mac.node.textContent).toContain(`From now on: ${effect().offer}`);
  });

  it('sends a yes with the card’s digest and the reason it showed', async () => {
    const engine = fakeEngine([view({ waiting: [effect()] })]);
    const p = await render(engine, true);
    await p.click(p.button('Do it'));
    expect(engine.called('assistant.answer')).toEqual([{ id: 41, digest: 'd41', why: effect().why, answer: 'yes' }]);
  });

  it('gives a standing yes only with the sentence it showed', async () => {
    const engine = fakeEngine([view({ waiting: [effect()] })]);
    const p = await render(engine, true);
    await p.click(p.button('Do it, and from now on'));
    expect(engine.called('assistant.answer')).toEqual([
      { id: 41, digest: 'd41', why: effect().why, answer: 'yes', fromNowOn: true, said: effect().offer },
    ]);
  });

  it('takes no press that lands as the card appears', async () => {
    const engine = fakeEngine([view({ waiting: [effect()] })]);
    const p = await render(engine);
    await act(async () => {
      p.button('Do it').dispatchEvent(new FakeEvent('click', { timeStamp: performance.now() }));
    });
    expect(engine.called('assistant.answer')).toEqual([]);
  });

  it('folds a long text, and Do it can’t be pressed until it was opened', async () => {
    const body = Array.from({ length: 64 }, (_, i) => `line ${i + 1}`).join('\n');
    const engine = fakeEngine([view({ waiting: [effect({ shown: { ...effect().shown, body } })] })]);
    const p = await render(engine);
    expect(p.node.querySelector('pre')?.textContent).toBe(body);
    await p.click(p.button('Do it'));
    expect(engine.called('assistant.answer')).toEqual([]);
    expect(p.button('Do it').getAttribute('aria-disabled')).toBe('true');
    await p.click(p.button('Show all 64 lines'));
    expect(p.button('Do it').getAttribute('aria-disabled')).not.toBe('true');
    await p.click(p.button('Do it'));
    expect(engine.called('assistant.answer')).toHaveLength(1);
  });

  it('changes a card with only the fields that changed, in one press', async () => {
    const engine = fakeEngine([view({ waiting: [effect()] })]);
    const p = await render(engine);
    await p.click(p.button('Change it'));
    const subject = p.node.querySelectorAll('input').find((i) => i.value === 'Re: Lunch');
    if (!subject) throw new Error('no subject field');
    await act(async () => {
      subject.value = 'Re: Lunch on Thursday';
      subject.dispatchEvent(new FakeEvent('input'));
    });
    await p.click(p.button('Do it'));
    expect(engine.called('assistant.answer')).toEqual([
      { id: 41, digest: 'd41', why: effect().why, answer: 'yes', edit: { subject: 'Re: Lunch on Thursday' } },
    ]);
  });

  it('counts a held one down, and says the time once for a screen reader', async () => {
    const held = effect({ state: 'held', can: ['takeBack', 'sendNow'], due: AT + 10 * MINUTE });
    const p = await render(fakeEngine([view({ held: [held] })]));
    const line = p.node.querySelector('.assistant-countdown');
    expect(line?.querySelector('[aria-hidden="true"]')?.textContent).toMatch(/^Goes out in (10:00|9:5\d)$/);
    expect(line?.querySelector('.sr-only')?.textContent).toBe('Goes out at 09:41');
    expect(p.labels()).toEqual(expect.arrayContaining(['Stop', 'Send now']));
  });

  it('reads the view again for a higher rev, and not for one it has', async () => {
    const engine = fakeEngine([view({ rev: 3 }), view({ rev: 4, waiting: [effect()] })]);
    const p = await render(engine);
    await p.connection.tell(3);
    await settle();
    expect(engine.called('assistant.get')).toHaveLength(1);
    await p.connection.tell(4);
    await settle();
    expect(engine.called('assistant.get')).toHaveLength(2);
    expect(p.labels()).toContain('Do it');
    // The sidebar's number comes from the view: what waits.
    expect(assistantCount()).toBe(1);
  });

  it('waits while the page is hidden, and reads it when it is seen again', async () => {
    const engine = fakeEngine([view({ rev: 1 }), view({ rev: 2 })]);
    const p = await render(engine);
    Object.defineProperty(win.document, 'visibilityState', { value: 'hidden', configurable: true });
    await p.connection.tell(2);
    await settle();
    expect(engine.called('assistant.get')).toHaveLength(1);
    Object.defineProperty(win.document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => {
      win.document.dispatchEvent(new FakeEvent('visibilitychange'));
    });
    await settle();
    expect(engine.called('assistant.get')).toHaveLength(2);
  });

  it('lists what quail did with Undo, and Undo all takes back one run’s, the newest first', async () => {
    const done = (id: number) =>
      effect({ id, state: 'done', can: ['takeBack'], receipt: `Added reminder ${id}.`, decided: 'You, on the Mac' });
    const engine = fakeEngine([view()], {
      'assistant.receipts': (params: Record<string, unknown>) => ({
        receipts: params.ids ? [] : [done(12), done(11), effect({ id: 10, state: 'done', can: [], sessionUid: 'x' })],
      }),
      'assistant.takeBack': (params: Record<string, unknown>) => {
        if (params.id === 11) throw new Error('You have changed one since, so quail left it as it is.');
        return { text: 'Put back.' };
      },
    });
    const p = await render(engine);
    expect(p.node.textContent).toContain('Added reminder 12.');
    expect(p.node.textContent).toContain("Can't be undone");
    await p.click(p.button('Undo all 2'));
    expect(engine.called('assistant.takeBack')).toEqual([{ id: 12 }, { id: 11 }]);
    expect(p.node.textContent).toContain('Put back 1 of 2. You have changed one since, so quail left it as it is.');
  });

  it('answers a question with the choice pressed', async () => {
    const engine = fakeEngine([view({ questions: [question()] })]);
    const p = await render(engine);
    expect(p.node.textContent).toContain('Quail asks: Which Thursday?');
    await p.click(p.button('Next one'));
    expect(engine.called('assistant.reply')).toEqual([{ question: 9, answer: 'Next one' }]);
  });

  it('asks whether it happened, in the words of its kind', async () => {
    const engine = fakeEngine([view({ unknown: [effect({ state: 'unknown', can: ['settle'], why: undefined })] })]);
    const p = await render(engine);
    expect(p.node.textContent).toContain('Look in Sent, then say.');
    await p.click(p.button("It didn't"));
    expect(engine.called('assistant.settle')).toEqual([{ id: 41, happened: false }]);
  });
});

describe('the page, as time passes and the engine asks again', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Moves the page's steady clock on by `ms`, as a page left open does. */
  const later = (ms: number) => {
    const real = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => real() + ms);
  };

  it('pauses for an hour from now, not from when the view came, on a page open two hours', async () => {
    const engine = fakeEngine([view()]);
    const p = await render(engine);
    later(2 * 60 * MINUTE);
    await p.click(p.button('Pause for an hour'));
    const [asked] = engine.called('assistant.pause') as { until: number }[];
    expect(asked.until).toBeGreaterThanOrEqual(AT + 3 * 60 * MINUTE);
    expect(asked.until).toBeLessThan(AT + 3 * 60 * MINUTE + MINUTE);
  });

  it('says by what day a question must be answered, when that is days away', async () => {
    const q = question({ until: AT + 3 * 24 * 60 * MINUTE, otherwise: 'Quail lets it lapse.' });
    const p = await render(fakeEngine([view({ questions: [q] })]));
    expect(p.node.textContent).toContain("If you don't answer by Friday 1 January 2027, 09:31: Quail lets it lapse.");
  });

  it('shows the sentence to read first a line per line, waits before a press counts, and sends it back whole', async () => {
    const said = 'Send mail to ana@example.com by itself.\nIt still asks for everyone else.';
    let presses = 0;
    const engine = fakeEngine([view({ waiting: [effect()] })], {
      'assistant.answer': () => (presses++ ? { text: 'Done.' } : { text: 'Read it again, then press it.', said }),
    });
    const p = await render(engine, true);
    await p.click(p.button('Do it, and from now on'));
    const told = p.node.querySelector('.assistant-told');
    expect(told?.querySelectorAll('.assistant-said-line').map((l) => l.textContent)).toEqual(said.split('\n'));
    // Pressed as the sentence appears: no yes to what nobody had read yet.
    await act(async () => {
      p.button('Do it, and from now on').dispatchEvent(new FakeEvent('click', { timeStamp: performance.now() }));
    });
    expect(engine.called('assistant.answer')).toHaveLength(1);
    await p.click(p.button('Do it, and from now on'));
    expect(engine.called('assistant.answer').map((a) => a.said)).toEqual([effect().offer, said]);
  });

  it('gives a receipt’s standing yes only with the sentence in sight, and the new one when the engine has another', async () => {
    const receipt = effect({ id: 30, state: 'done', can: ['fromNowOn'], offer: 'Old sentence.', receipt: 'Sent.' });
    const fresh = 'New sentence.\nIt still asks for more than 5.';
    let presses = 0;
    const engine = fakeEngine([view()], {
      'assistant.receipts': (params: Record<string, unknown>) => ({ receipts: params.ids ? [] : [receipt] }),
      'assistant.allow': () =>
        presses++ ? { text: 'Allowed.' } : { text: 'Read what you would allow now.', said: fresh },
    });
    const p = await render(engine, true);
    await p.click(p.button('Let quail do this by itself'));
    expect(p.node.textContent).toContain('Old sentence.');
    const tooSoon = async () =>
      act(async () => {
        p.button('Allow').dispatchEvent(new FakeEvent('click', { timeStamp: performance.now() }));
      });
    await tooSoon();
    expect(engine.called('assistant.allow')).toEqual([]);
    await p.click(p.button('Allow'));
    expect(p.node.querySelectorAll('.assistant-said-line').map((l) => l.textContent)).toEqual(fresh.split('\n'));
    await tooSoon();
    expect(engine.called('assistant.allow')).toHaveLength(1);
    await p.click(p.button('Allow'));
    expect(engine.called('assistant.allow')).toEqual([
      { effect: 30, said: 'Old sentence.' },
      { effect: 30, said: fresh },
    ]);
  });

  it('starts a card over when it comes back with a new digest: folded, and no press as it appears', async () => {
    const body = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
    const card = (digest: string) => effect({ digest, shown: { ...effect().shown, body } });
    const engine = fakeEngine([view({ rev: 1, waiting: [card('d1')] }), view({ rev: 2, waiting: [card('d2')] })]);
    const p = await render(engine);
    await p.click(p.button('Show all 30 lines'));
    expect(p.button('Do it').getAttribute('aria-disabled')).not.toBe('true');
    await p.connection.tell(2);
    await settle();
    expect(p.button('Do it').getAttribute('aria-disabled')).toBe('true');
    await p.click(p.button('Show all 30 lines'));
    await act(async () => {
      p.button('Do it').dispatchEvent(new FakeEvent('click', { timeStamp: performance.now() - 1000 }));
    });
    expect(engine.called('assistant.answer')).toEqual([]);
    await p.click(p.button('Do it'));
    expect(engine.called('assistant.answer').map((a) => a.digest)).toEqual(['d2']);
  });

  it('says so as a failure when an Undo could not put it back', async () => {
    const done = effect({ id: 12, state: 'done', can: ['takeBack'], receipt: 'Added Milk.' });
    const engine = fakeEngine([view()], {
      'assistant.receipts': (params: Record<string, unknown>) => ({ receipts: params.ids ? [] : [done] }),
      'assistant.takeBack': () => {
        throw new Error("Quail couldn't put it back: the list Groceries is gone.");
      },
    });
    const p = await render(engine);
    await p.click(p.button('Undo'));
    const row = p.node.querySelector('.assistant-receipt');
    const told = row?.querySelectorAll('.assistant-told').find((t) => t.textContent);
    expect(told?.textContent).toBe("Quail couldn't put it back: the list Groceries is gone.");
    expect(told?.hasAttribute('data-failed')).toBe(true);
  });

  it('takes no held Enter or Space as a press on a card, so a repeat can’t say yes to a new sentence', async () => {
    let presses = 0;
    const engine = fakeEngine([view({ waiting: [effect()] })], {
      'assistant.answer': () => (presses++ ? { text: 'Done.' } : { text: 'Read it again.', said: 'A new sentence.' }),
    });
    const p = await render(engine, true);
    const button = p.button('Do it, and from now on');
    expect(await p.key(button, { key: 'Enter' })).toBe(false);
    expect(engine.called('assistant.answer')).toHaveLength(1);
    expect(await p.key(button, { key: 'Enter', repeat: true })).toBe(true);
    expect(await p.key(button, { key: ' ', repeat: true })).toBe(true);
    expect(engine.called('assistant.answer')).toHaveLength(1);
  });

  it('takes no held Enter on a receipt’s Allow', async () => {
    const receipt = effect({ id: 30, state: 'done', can: ['fromNowOn'], offer: 'Old sentence.', receipt: 'Sent.' });
    let presses = 0;
    const engine = fakeEngine([view()], {
      'assistant.receipts': (params: Record<string, unknown>) => ({ receipts: params.ids ? [] : [receipt] }),
      'assistant.allow': () => (presses++ ? { text: 'Allowed.' } : { text: 'Read it again.', said: 'New sentence.' }),
    });
    const p = await render(engine, true);
    await p.click(p.button('Let quail do this by itself'));
    expect(await p.key(p.button('Allow'), { key: 'Enter' })).toBe(false);
    expect(engine.called('assistant.allow')).toHaveLength(1);
    expect(await p.key(p.button('Allow'), { key: 'Enter', repeat: true })).toBe(true);
    expect(engine.called('assistant.allow')).toHaveLength(1);
  });

  it('takes no held key on any button of the page: cards, choices, what goes out, Pause and the receipts', async () => {
    const receipt = effect({ id: 30, state: 'done', can: ['fromNowOn'], offer: 'Old sentence.', receipt: 'Sent.' });
    const engine = fakeEngine(
      [
        view({
          waiting: [effect()],
          questions: [question()],
          held: [effect({ id: 9, state: 'held', can: ['takeBack', 'sendNow'], due: AT + 5 * MINUTE })],
        }),
      ],
      { 'assistant.receipts': (params: Record<string, unknown>) => ({ receipts: params.ids ? [] : [receipt] }) },
    );
    const p = await render(engine, true);
    await p.click(p.button('Let quail do this by itself'));
    const rows = p.node.querySelectorAll('.assistant-buttons');
    const buttons = rows.flatMap((row) => row.querySelectorAll('button'));
    expect(buttons.length).toBeGreaterThan(10);
    for (const b of buttons) {
      for (const key of ['Enter', ' ']) {
        const down = new FakeEvent('keydown', { key, repeat: true });
        b.dispatchEvent(down);
        expect([b.textContent, key, down.defaultPrevented]).toEqual([b.textContent, key, true]);
      }
    }
    expect(buttons.map((b) => b.textContent)).toEqual(
      expect.arrayContaining(['Do it', 'Stop', 'Send now', 'This one', 'Pause for an hour', 'Allow']),
    );
  });
});
