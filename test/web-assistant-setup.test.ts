import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sentenceOf } from '../src/autonomy/allowable';
import { offerFor } from '../src/autonomy/offer';
import type { AssistantFrame } from '../src/engine/protocol/frames';
import type { AssistantView, GrantView, OfferView, OutcomeView, StarterView } from '../src/interaction/assistant';
import {
  answeredSaid,
  endedSaid,
  grantLines,
  hasSpending,
  lacking,
  mayKeep,
  setupChoices,
  setupRead,
  sharedKinds,
  sharingSaid,
  sourceSaid,
  spendingSaid,
  starterSaid,
} from '../web/src/assistant';
import type { ConnectionState } from '../web/src/connection';
import { forgetAssistant } from '../web/src/sidebar';
import type { Request } from '../web/src/views/page';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The Assistant page's lower parts and its setup (spec-autonomy 5 and 8.2, core 16.4): what quail does by itself, what
 * it looks at, shares and spends, and the first evening's Turn on the assistant. Pure parts first, then the page in a
 * running page with an engine that answers by method name and records every call.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const AT = new Date(2026, 11, 29, 9, 31, 0).getTime();
const HOSTED = 'anthropic/claude-sonnet-5';
const ANA = 'ana@example.com';

function grant(over: Partial<GrantView> = {}): GrantView {
  return {
    id: 7,
    kind: 'mail.send',
    scope: `to:${ANA}`,
    from: [`mail:${ANA}`],
    mayTell: [],
    title: `Send mail to ${ANA}`,
    said: `Send mail to ${ANA} by itself, when only your words or ${ANA}'s led to it: up to 10 a day, until 29 March 2027.`,
    made: new Date(2026, 11, 24, 10, 0).getTime(),
    stage: 'On trial, 2 of 5',
    used: 2,
    usedToday: 1,
    perDay: 10,
    lastUsed: AT - 30 * MINUTE,
    expires: AT + 90 * DAY,
    ...over,
  };
}

const ANSWER: StarterView = {
  name: 'answer',
  said: 'Answer someone by itself',
  ticked: false,
  on: false,
  place: { label: 'Their address', typed: true, choices: ['bob@example.com'] },
};

const DAY_ASKS = `Tell me when to leave, what moved and what overlaps. Your calendar then goes to ${HOSTED}.`;
const DAY_GIVES =
  'Add reminders to the list Quail by itself, whatever led to it: up to 20 a day, until 29 December 2027.';
const MAIL_ASKS = `Draft answers to my mail. Your mail then goes to ${HOSTED}.`;
const MAIL_GIVES = 'Leave replies in Drafts by itself, whatever led to it: up to 20 a day, until 29 December 2027.';

function outcomes(over: Partial<Record<'day' | 'mail', Partial<OutcomeView>>> = {}): OutcomeView[] {
  return [
    { name: 'day', asks: DAY_ASKS, gives: DAY_GIVES, ...over.day },
    { name: 'mail', asks: MAIL_ASKS, gives: MAIL_GIVES, ...over.mail },
  ];
}

function view(over: Partial<AssistantView> = {}): AssistantView {
  return {
    rev: 1,
    now: AT,
    on: true,
    state: 'working',
    status: 'Working.',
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

const off = (over: Partial<AssistantView> = {}) =>
  view({
    on: false,
    state: 'off',
    status: 'Off.',
    model: { name: HOSTED, hosted: true },
    outcomes: outcomes(),
    mailSetUp: true,
    ...over,
  });

describe('the sentence of a starter at a place', () => {
  it('is the desk’s own, a line for each standing yes, and says what it can’t check of a domain', () => {
    const draft = offerFor(
      {
        kind: 'mail.send',
        scope: `to:${ANA}`,
        recipients: [ANA],
        control: { writers: [`mail:${ANA}`], holds: {} },
        content: { writers: [`mail:${ANA}`], holds: {} },
        mission: null,
      },
      AT,
    );
    if (!draft) throw new Error('no draft');
    const got = starterSaid(ANSWER, ANA, [], AT);
    expect(got).toEqual({ said: sentenceOf(draft) });
    expect(got).toMatchObject({ said: expect.stringContaining('not which person there wrote it') });
    expect(starterSaid(ANSWER, 'ana@gmail.com', [], AT)).toMatchObject({
      said: expect.not.stringContaining('not which person'),
    });
  });

  it('keeps all that the live yes at the same place allows, and says that it takes its place', () => {
    const live = grant({ from: ['mail:bob@example.com'], mayTell: ['calendar'], perDay: 10 });
    const got = starterSaid(ANSWER, ANA, [live], AT);
    expect(got).toMatchObject({ said: expect.stringContaining("your words, ana@example.com's or bob@example.com's") });
    expect(got).toMatchObject({ said: expect.stringContaining('and what your calendar says') });
    expect(got).toMatchObject({
      said: expect.stringContaining('This takes the place of what you allowed on 24 December 2026, and has all of it.'),
    });
    // One that has ended, or one of a mission, adds nothing.
    expect(starterSaid(ANSWER, ANA, [{ ...live, ended: { at: AT, why: 'You ended it.' } }], AT)).toEqual(
      starterSaid(ANSWER, ANA, [], AT),
    );
    expect(starterSaid(ANSWER, ANA, [{ ...live, mission: 'm1' }], AT)).toEqual(starterSaid(ANSWER, ANA, [], AT));
  });

  it('gives nothing without a place, for a list it has not seen, or while the desk says why not', () => {
    expect(starterSaid(ANSWER, ' ', [], AT)).toEqual({ problem: 'Write their address first.' });
    expect(starterSaid(ANSWER, 'ana', [], AT)).toEqual({ problem: 'Give one whole address, such as ana@example.com.' });
    const tick: StarterView = {
      ...{ name: 'tick', said: 'Tick off reminders', ticked: false, on: false },
      place: { label: 'List', typed: false, choices: ['Quail', 'Home'] },
    };
    expect(starterSaid(tick, '', [], AT)).toEqual({ problem: 'Choose a list first.' });
    expect(starterSaid(tick, 'Work', [], AT)).toEqual({
      problem: 'Quail has not seen a list of that name. Choose one of the list.',
    });
    expect(starterSaid(tick, 'Home', [], AT)).toMatchObject({
      said: expect.stringMatching(/^Tick off reminders in the list "Home" by itself/),
    });
    const noMail = { ...ANSWER, problem: 'Set up mail first: quail mail setup.' };
    expect(starterSaid(noMail, ANA, [], AT)).toEqual({ problem: 'Set up mail first: quail mail setup.' });
    expect(starterSaid({ ...ANSWER, place: undefined, gives: 'A.\nB.' }, '', [], AT)).toEqual({ said: 'A.\nB.' });
  });
});

describe('the lines of what it does by itself, looks at, shares and spends', () => {
  it('says how a standing yes stands, and that it ends soon in its last 14 days', () => {
    expect(grantLines(grant(), AT)).toEqual([
      'On trial, 2 of 5.',
      'It has done this 2 times, 1 today, the last at 09:01.',
      'Until 29 March 2027.',
    ]);
    const soon = grant({ expires: AT + 10 * DAY, used: 0, stage: undefined });
    expect(mayKeep(soon, AT)).toBe(true);
    expect(mayKeep(grant(), AT)).toBe(false);
    expect(mayKeep({ ...soon, mission: 'm1' }, AT)).toBe(false);
    expect(grantLines(soon, AT)).toEqual(['It has not done this yet.', 'Ends on 8 January 2027.']);
    expect(endedSaid(grant({ ended: { at: AT - MINUTE, why: 'You said one was wrong.' } }), AT)).toBe(
      'Ended today: You said one was wrong.',
    );
    expect(endedSaid(grant({ expires: AT - 3 * DAY }), AT)).toBe('Ended on 26 December 2026: Its time was up.');
  });

  it('says how a source is, what goes where, and what it spent', () => {
    const mail = { name: 'mail' as const, label: 'Mail', on: true, state: 'denied' as const, shared: [] };
    expect(sourceSaid({ ...mail, said: 'Turn on IMAP in your mail settings.' }, AT)).toBe(
      'Turn on IMAP in your mail settings.',
    );
    expect(sourceSaid({ ...mail, state: 'ok', looked: AT - 2 * MINUTE }, AT)).toBe('Working. Last looked at 09:29.');
    expect(sourceSaid({ ...mail, on: false }, AT)).toBe('Quail does not look here.');
    const calendar = { kind: 'calendar' as const, on: true };
    expect(
      sharedKinds([
        { ...mail, name: 'calendar', shared: [calendar] },
        { ...mail, name: 'reminders', shared: [calendar] },
        { ...mail, shared: [{ kind: 'mail', on: false }] },
      ]),
    ).toEqual([calendar, { kind: 'mail', on: false }]);
    expect(sharingSaid({ name: HOSTED, hosted: true })).toBe(
      `Your assistant model is ${HOSTED}, which is not on this Mac.`,
    );
    expect(spendingSaid({ today: 0.42, most: 3, unknown: 0 })).toBe('$0.42 of $3.00 today.');
    expect(spendingSaid({ today: 0.42, most: 3, unknown: 2 })).toBe(
      '$0.42 of $3.00 today. 2 requests did not say what they cost.',
    );
    expect(hasSpending(view())).toBe(false);
    expect(hasSpending(view({ model: { name: HOSTED, hosted: true } }))).toBe(true);
  });

  it('asks setup’s questions with Only with the model on this Mac where the model isn’t, and reads them back whole', () => {
    expect(setupChoices(true).map((c) => c.label)).toEqual(['Yes', 'Only with the model on this Mac', 'No']);
    expect(setupChoices(false).map((c) => c.say)).toEqual(['yes', 'no']);
    expect(setupRead({ asks: DAY_ASKS, gives: DAY_GIVES })).toBe(`${DAY_ASKS}\n${DAY_GIVES}`);
    expect(setupRead({ asks: DAY_ASKS })).toBe(DAY_ASKS);
    expect(answeredSaid({ say: 'here' })).toBe('You said yes, only with the model on this Mac.');
    const missing = `Your mail may not go to ${HOSTED}. Allow it, or choose a model on this Mac.`;
    expect(lacking({ outcomes: outcomes({ mail: { say: 'yes', missing } }) })).toEqual([missing]);
  });
});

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
    if (method === 'config.set') return { saved: true, applies: 'now' };
    return { text: 'Done.' };
  }) as unknown as Request;
  const called = (method: string) => calls.filter(([m]) => m === method).map(([, p]) => p);
  const changes = () => calls.map(([m]) => m).filter((m) => m !== 'assistant.get' && m !== 'assistant.receipts');
  return { request, calls, called, changes };
}

/** Pages that hear an assistant frame when a test sends one. */
const heard = new Set<(frame: AssistantFrame) => void>();
const connection = {
  onAssistant: (fn: (frame: AssistantFrame) => void) => {
    heard.add(fn);
    return () => void heard.delete(fn);
  },
  onState: (fn: (state: ConnectionState) => void) => {
    fn('ready');
    return () => {};
  },
};

/** A frame with a higher rev, so the page reads the view again. */
const tell = (rev: number) =>
  act(async () => {
    const frame = { kind: 'assistant', rev, state: 'working', waiting: 0, held: 0, recording: [] } as AssistantFrame;
    for (const fn of heard) fn(frame);
  });

/** Long enough that a press counts, measured from what was drawn first. */
const aWhile = () => new Promise((resolve) => setTimeout(resolve, 200));

async function render(engine: ReturnType<typeof fakeEngine>, atTheMac: boolean) {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as HTMLElement);
  mounted.push({ root, node });
  await act(async () => {
    root.render(createElement(Page.AssistantPage, { request: engine.request, connection, atTheMac }));
  });
  await settle();
  const buttons = () => node.querySelectorAll('button');
  const labels = () => buttons().map((b) => b.textContent);
  const within = (part: string) => {
    const found = node.querySelectorAll('section').find((s) => s.getAttribute('aria-label') === part);
    if (!found) throw new Error(`no part ${part}`);
    return found;
  };
  const button = (label: string, from: FakeNode = node) => {
    const found = from.querySelectorAll('button').find((b) => b.textContent === label);
    if (!found) throw new Error(`no button ${label} in ${labels()}`);
    return found;
  };
  const click = async (b: FakeNode) => {
    const e = new FakeEvent('click', { timeStamp: await win.read() });
    await act(async () => {
      b.dispatchEvent(e);
    });
    await settle();
  };
  /** A press that lands as what it answers appears. */
  const tooSoon = (b: FakeNode) =>
    act(async () => {
      b.dispatchEvent(new FakeEvent('click', { timeStamp: performance.now() }));
    });
  const type = async (label: string, text: string) => {
    const input = node
      .querySelectorAll('input')
      .find((i) => i.getAttribute('aria-label') === label || labelOf(i) === label);
    if (!input) throw new Error(`no field ${label}`);
    await act(async () => {
      input.value = text;
      input.dispatchEvent(new FakeEvent('input'));
    });
    await settle();
    return input;
  };
  const labelOf = (input: FakeNode) =>
    node.querySelectorAll('label').find((l) => l.getAttribute('for') === input.getAttribute('id'))?.textContent;
  return { node, labels, button, click, tooSoon, type, within };
}

describe('setup, the first evening', () => {
  it('opens with Turn on the assistant in Quail on the Mac, and asks the two questions with what each gives', async () => {
    const p = await render(fakeEngine([off()]), true);
    expect(p.labels()).not.toContain('Turn on');
    await p.click(p.button('Turn on the assistant'));
    expect(p.node.textContent).toContain(DAY_ASKS);
    expect(p.node.textContent).toContain(`Quail then does this by itself: ${DAY_GIVES}`);
    expect(p.node.textContent).toContain(MAIL_ASKS);
    expect(p.node.textContent).toContain(`It works with ${HOSTED}: within a minute, also while you work.`);
    expect(p.node.textContent).toContain('For everything else Quail asks.');
    expect(p.labels()).not.toContain('Turn on the assistant');
  });

  for (const hosted of [true, false])
    it(`sends each answer to both questions with all that was read, ${hosted ? 'with a model elsewhere' : 'with the model on this Mac'}`, async () => {
      const model = hosted ? { name: HOSTED, hosted } : { name: 'ornith', hosted };
      const engine = fakeEngine([off({ model })]);
      const p = await render(engine, true);
      await p.click(p.button('Turn on the assistant'));
      const answers = hosted ? ['Yes', 'Only with the model on this Mac', 'No'] : ['Yes', 'No'];
      for (const [asks] of [[DAY_ASKS], [MAIL_ASKS]])
        for (const label of answers) await p.click(p.button(label, p.within(asks)));
      const said = (asks: string, gives: string) => `${asks}\n${gives}`;
      const choices = hosted ? ['yes', 'here', 'no'] : ['yes', 'no'];
      expect(engine.called('assistant.setUp')).toEqual([
        ...choices.map((choice) => ({ outcome: 'day', choice, said: said(DAY_ASKS, DAY_GIVES) })),
        ...choices.map((choice) => ({ outcome: 'mail', choice, said: said(MAIL_ASKS, MAIL_GIVES) })),
      ]);
      if (!hosted) expect(p.labels()).not.toContain('Only with the model on this Mac');
    });

  it('answers again with what the engine said to read first, and only once that was in sight', async () => {
    const more = `${DAY_ASKS}\nPut events in the calendar Quail by itself, whatever led to it: up to 20 a day.`;
    let presses = 0;
    const engine = fakeEngine([off()], {
      'assistant.setUp': () =>
        presses++ ? { text: 'Quail is set up for that.' } : { text: 'Read what you would allow now.', said: more },
    });
    const p = await render(engine, true);
    await p.click(p.button('Turn on the assistant'));
    await p.click(p.button('Yes', p.within(DAY_ASKS)));
    expect(
      p
        .within(DAY_ASKS)
        .querySelectorAll('.assistant-said-line')
        .map((l) => l.textContent),
    ).toEqual(expect.arrayContaining(more.split('\n')));
    await p.tooSoon(p.button('Yes', p.within(DAY_ASKS)));
    expect(engine.called('assistant.setUp')).toHaveLength(1);
    await p.click(p.button('Yes', p.within(DAY_ASKS)));
    expect(engine.called('assistant.setUp').map((c) => c.said)).toEqual([`${DAY_ASKS}\n${DAY_GIVES}`, more]);
  });

  it('asks where the owner leaves from after a yes to the day, and sends it with the answer', async () => {
    const engine = fakeEngine([off({ outcomes: outcomes({ day: { say: 'yes' } }) })]);
    const p = await render(engine, true);
    await p.click(p.button('Turn on the assistant'));
    expect(p.node.textContent).toContain('You said yes.');
    await p.type('Where do you usually leave from?', 'Main St 1');
    await p.click(p.button('Save'));
    expect(engine.called('assistant.setUp')).toEqual([
      { outcome: 'day', choice: 'yes', from: 'Main St 1', by: 'car', said: `${DAY_ASKS}\n${DAY_GIVES}` },
    ]);
  });

  it('connects the mail account first, in one request, and keeps the password no longer', async () => {
    const engine = fakeEngine([off({ mailSetUp: false, outcomes: outcomes({ mail: { gives: undefined } }) })], {
      'assistant.mailSetup': { text: 'Quail can read and send mail as me@example.com.' },
    });
    const p = await render(engine, true);
    await p.click(p.button('Turn on the assistant'));
    const mail = p.within(MAIL_ASKS);
    expect(mail.querySelectorAll('button').map((b) => b.textContent)).toEqual([
      'Servers and user name',
      'Connect',
      'No',
    ]);
    await p.type('Your mail address', 'me@example.com');
    const password = await p.type('App password', 'abcd efgh');
    expect(password.getAttribute('type') ?? (password as unknown as { type?: string }).type).toBe('password');
    await p.click(p.button('Connect'));
    expect(engine.called('assistant.mailSetup')).toEqual([{ address: 'me@example.com', password: 'abcd efgh' }]);
    expect(password.value).toBe('');
    expect(p.node.textContent).toContain('Quail can read and send mail as me@example.com.');
    expect(p.node.textContent).not.toContain('abcd efgh');
    expect(engine.called('assistant.get').length).toBeGreaterThan(1);
  });

  it('waits again before Yes counts when it comes where the mail form was', async () => {
    const before = off({ mailSetUp: false, outcomes: outcomes({ mail: { gives: undefined } }) });
    const engine = fakeEngine([before, off()], { 'assistant.mailSetup': { text: 'Quail can read and send mail.' } });
    const p = await render(engine, true);
    await p.click(p.button('Turn on the assistant'));
    await aWhile();
    await p.type('Your mail address', 'me@example.com');
    await p.type('App password', 'abcd efgh');
    await p.click(p.button('Connect'));
    await settle();
    const yes = p.button('Yes', p.within(MAIL_ASKS));
    await p.tooSoon(yes);
    expect(engine.called('assistant.setUp')).toEqual([]);
    await p.click(p.button('Yes', p.within(MAIL_ASKS)));
    expect(engine.called('assistant.setUp')).toHaveLength(1);
  });

  it('keeps no password when signing in fails, on the page or in what it says', async () => {
    const engine = fakeEngine([off({ mailSetUp: false, outcomes: outcomes({ mail: { gives: undefined } }) })], {
      'assistant.mailSetup': () => {
        throw new Error('Quail could not sign in to imap.example.com. Check the app password.');
      },
    });
    const p = await render(engine, true);
    await p.click(p.button('Turn on the assistant'));
    await p.type('Your mail address', 'me@example.com');
    const password = await p.type('App password', 'secret-words-9');
    await p.click(p.button('Connect'));
    expect(engine.called('assistant.mailSetup')).toHaveLength(1);
    expect(password.value).toBe('');
    expect(p.node.textContent).toContain('Quail could not sign in to imap.example.com.');
    expect(p.node.textContent).not.toContain('secret-words-9');
    const told = p.node.querySelectorAll('[role="status"]').map((s) => s.textContent);
    expect(told.join(' ')).not.toContain('secret-words-9');
    // Pressed again, nothing goes out without a password typed anew.
    await p.click(p.button('Connect'));
    expect(engine.called('assistant.mailSetup')).toHaveLength(1);
  });

  it('has no Turn on while something an answer needs is missing, and turns on and starts once nothing is', async () => {
    const missing = `Your mail may not go to ${HOSTED}. Allow it, or choose a model on this Mac.`;
    const lacks = await render(fakeEngine([off({ outcomes: outcomes({ mail: { say: 'yes', missing } }) })]), true);
    await lacks.click(lacks.button('Turn on the assistant'));
    expect(lacks.labels()).not.toContain('Turn on');
    expect(lacks.node.textContent).toContain(`Before it can be turned on:${missing}`);
    const engine = fakeEngine([off({ outcomes: outcomes({ day: { say: 'yes' }, mail: { say: 'no' } }) })], {
      'assistant.resume': { text: 'Quail goes on.' },
    });
    const p = await render(engine, true);
    await p.click(p.button('Turn on the assistant'));
    await p.tooSoon(p.button('Turn on'));
    expect(engine.changes()).toEqual([]);
    await p.click(p.button('Turn on'));
    expect(engine.changes()).toEqual(['config.set', 'assistant.resume']);
    expect(engine.called('config.set')).toEqual([{ key: 'assistant.on', value: true }]);
  });

  it('in a browser offers no setup and nothing that gives a standing yes, and ends and puts away all the same', async () => {
    const offer: OfferView = {
      from: { effect: 30 },
      said: 'Send mail to ana@example.com by itself.',
      record: 'You have said yes to this 3 times in a row.',
      covers: 'In the last 30 days it would have covered 3 of the 4 you answered.',
      stillAsks: 'It still asks for everyone else.',
    };
    const engine = fakeEngine([
      off({
        grants: [grant({ expires: AT + 3 * DAY })],
        ended: [grant({ id: 8, ended: { at: AT - DAY, why: 'You ended it.' } })],
        offers: [offer],
        starters: [ANSWER],
        sources: [{ name: 'mail', label: 'Mail', on: false, state: 'starting', shared: [{ kind: 'mail', on: false }] }],
      }),
    ]);
    const p = await render(engine, false);
    expect(p.node.textContent).toContain(Page.TURN_ON_AT_THE_MAC);
    for (const label of ['Turn on the assistant', 'Change what quail looks at', 'Allow', 'Allow it again', 'Keep it'])
      expect(p.labels()).not.toContain(label);
    expect(p.node.textContent).not.toContain('Let quail do something by itself');
    expect(p.node.textContent).toContain('You can allow this in Quail on your Mac.');
    await p.click(p.button('End'));
    await p.click(p.button('Not now'));
    await p.click(p.button("Don't offer this again"));
    expect(engine.calls.filter(([m]) => m === 'assistant.end' || m === 'assistant.notNow')).toEqual([
      ['assistant.end', { grant: 7 }],
      ['assistant.notNow', { effect: 30 }],
      ['assistant.notNow', { effect: 30, forGood: true }],
    ]);
  });
});

describe('what it does by itself', () => {
  it('goes on, or asks each time, for one whose acts are often taken back', async () => {
    const takenBack = grant({ takenBack: 'You took back 3 of the last 10. Go on?' });
    const engine = fakeEngine([view({ grants: [takenBack] })], {
      'assistant.goOn': { text: 'Quail goes on, and you can still undo each one.' },
    });
    const p = await render(engine, false);
    expect(p.node.textContent).toContain(`Send mail to ${ANA}: You took back 3 of the last 10. Go on?`);
    await p.click(p.button('Go on'));
    expect(p.node.textContent).toContain('Quail goes on, and you can still undo each one.');
    await p.click(p.button('Ask me each time'));
    expect(engine.changes()).toEqual(['assistant.goOn', 'assistant.end']);
    expect(engine.called('assistant.goOn')).toEqual([{ grant: 7 }]);
  });

  it('waits again before Keep it counts when it comes as the end draws near', async () => {
    const engine = fakeEngine([
      view({ rev: 1, grants: [grant({ expires: AT + 20 * DAY })] }),
      view({ rev: 2, grants: [grant({ expires: AT + 3 * DAY })] }),
    ]);
    const p = await render(engine, true);
    expect(p.labels()).not.toContain('Keep it');
    await aWhile();
    await tell(2);
    await settle();
    await p.tooSoon(p.button('Keep it'));
    expect(engine.called('assistant.renew')).toEqual([]);
    await p.click(p.button('Keep it'));
    expect(engine.called('assistant.renew')).toEqual([{ grant: 7 }]);
  });

  it('keeps one in its last 14 days on the Mac, and ends one', async () => {
    const engine = fakeEngine([view({ grants: [grant({ expires: AT + 3 * DAY })] })]);
    const p = await render(engine, true);
    expect(p.node.textContent).toContain('Ends on 1 January 2027.');
    await p.tooSoon(p.button('Keep it'));
    expect(engine.changes()).toEqual([]);
    await p.click(p.button('Keep it'));
    await p.click(p.button('End'));
    expect(engine.calls.filter(([m]) => m === 'assistant.renew' || m === 'assistant.end')).toEqual([
      ['assistant.renew', { grant: 7 }],
      ['assistant.end', { grant: 7 }],
    ]);
  });

  it('allows one that ended again only with the sentence the engine gave, once it was in sight', async () => {
    const sentence = `Send mail to ${ANA} by itself, when only your words or ${ANA}'s led to it: up to 10 a day, until 29 March 2027.`;
    let presses = 0;
    const engine = fakeEngine([view({ ended: [grant({ ended: { at: AT - DAY, why: 'You said one was wrong.' } })] })], {
      'assistant.allow': () =>
        presses++
          ? { text: 'Quail now does this by itself. The first ones wait 10 minutes each.' }
          : { text: `Read what you would allow now, then press it again: ${sentence}`, said: sentence },
    });
    const p = await render(engine, true);
    expect(p.node.textContent).toContain('Ended yesterday: You said one was wrong.');
    expect(p.node.querySelector('s')?.textContent).toBe(`Send mail to ${ANA}`);
    await p.click(p.button('Allow it again'));
    expect(p.node.querySelectorAll('.assistant-said-line').map((l) => l.textContent)).toEqual([sentence]);
    await p.tooSoon(p.button('Allow'));
    expect(engine.called('assistant.allow')).toEqual([{ grant: 7 }]);
    await p.click(p.button('Allow'));
    expect(engine.called('assistant.allow')).toEqual([{ grant: 7 }, { grant: 7, said: sentence }]);
    expect(p.node.textContent).toContain('Quail now does this by itself.');
  });

  it('allows an offer with its sentence, and puts it away for now or for good', async () => {
    const offer: OfferView = {
      from: { effect: 30 },
      said: 'Send mail to ana@example.com by itself.',
      record: 'You have said yes to this 3 times in a row.',
      covers: 'In the last 30 days it would have covered 3 of the 4 you answered.',
      stillAsks: 'It still asks for everyone else.',
    };
    const engine = fakeEngine([view({ offers: [offer] })]);
    const p = await render(engine, true);
    for (const line of [offer.record, offer.said, offer.covers, offer.stillAsks])
      expect(p.node.textContent).toContain(line);
    await p.click(p.button('Allow'));
    await p.click(p.button('Not now'));
    expect(
      engine.calls.filter(([m]) => m.startsWith('assistant.') && m !== 'assistant.get' && m !== 'assistant.receipts'),
    ).toEqual([
      ['assistant.allow', { effect: 30, said: offer.said }],
      ['assistant.notNow', { effect: 30 }],
    ]);
  });

  it('says what a starter gives at the place typed, as it is typed, and sends that sentence with the place', async () => {
    const engine = fakeEngine([view({ starters: [ANSWER], grants: [] })]);
    const p = await render(engine, true);
    expect(p.node.textContent).toContain('Let quail do something by itself');
    expect(p.node.textContent).toContain('Write their address first.');
    expect(p.labels()).not.toContain('Allow');
    await p.type('Their address', 'bob@example.com');
    const bob = starterSaid(ANSWER, 'bob@example.com', [], AT);
    if (!('said' in bob)) throw new Error(bob.problem);
    expect(p.node.querySelectorAll('.assistant-said-line').map((l) => l.textContent)).toEqual([bob.said]);
    await p.type('Their address', ANA);
    // A new sentence came: a press as it appears is no yes to it.
    await p.tooSoon(p.button('Allow'));
    expect(engine.called('assistant.allow')).toEqual([]);
    await p.click(p.button('Allow'));
    const ana = starterSaid(ANSWER, ANA, [], AT);
    expect(engine.called('assistant.allow')).toEqual([
      { starter: 'answer', place: ANA, said: 'said' in ana && ana.said },
    ]);
  });

  it('takes no held Enter or Space on any of its buttons, nor on setup’s', async () => {
    const offer: OfferView = { from: { effect: 30 }, said: 'S.', record: 'R.', covers: 'C.', stillAsks: 'A.' };
    const engine = fakeEngine([
      off({
        grants: [grant({ expires: AT + 3 * DAY, takenBack: 'You took back 3 of the last 10. Go on?' })],
        ended: [grant({ id: 8, ended: { at: AT - DAY, why: 'You ended it.' } })],
        offers: [offer],
        starters: [{ ...ANSWER, place: undefined, name: 'todos', gives: 'Add to-dos by itself.' }],
        sources: [{ name: 'mail', label: 'Mail', on: true, state: 'ok', shared: [{ kind: 'mail', on: false }] }],
      }),
    ]);
    const p = await render(engine, true);
    await p.click(p.button('Turn on the assistant'));
    const rows = p.node.querySelectorAll('.assistant-buttons');
    const buttons = rows.flatMap((row) => row.querySelectorAll('button'));
    expect(buttons.map((b) => b.textContent)).toEqual(
      expect.arrayContaining([
        ...['Keep it', 'End', 'Go on', 'Ask me each time', 'Allow it again', 'Allow', 'Not now'],
        ...['Look now', 'Yes', 'No', 'Only with the model on this Mac', 'Turn on'],
      ]),
    );
    for (const b of buttons)
      for (const key of ['Enter', ' ']) {
        const down = new FakeEvent('keydown', { key, repeat: true });
        b.dispatchEvent(down);
        expect([b.textContent, key, down.defaultPrevented]).toEqual([b.textContent, key, true]);
      }
  });
});

describe('what it looks at, shares and spends', () => {
  it('shows each answered question with what is missing, each source with Look now, sharing and spending', async () => {
    const missing = `Your mail may not go to ${HOSTED}. Allow it, or choose a model on this Mac.`;
    const engine = fakeEngine([
      view({
        model: { name: HOSTED, hosted: true },
        outcomes: outcomes({ day: { say: 'yes' }, mail: { say: 'yes', missing } }),
        sources: [
          { name: 'calendar', label: 'Calendar', on: true, state: 'ok', shared: [{ kind: 'calendar', on: true }] },
          { name: 'mail', label: 'Mail', on: true, state: 'ok', shared: [{ kind: 'mail', on: false }] },
        ],
        spending: { today: 0.42, most: 3, unknown: 0 },
      }),
    ]);
    const p = await render(engine, true);
    const looks = p.within('What it looks at');
    expect(looks.textContent).toContain(missing);
    expect(looks.textContent).toContain('You said yes.');
    expect(p.within('Sharing').textContent).toContain(`Your assistant model is ${HOSTED}, which is not on this Mac.`);
    expect(p.within('Spending').textContent).toBe('Spending$0.42 of $3.00 today.');
    await p.click(p.button('Look now'));
    expect(engine.called('assistant.refresh')).toEqual([{ source: 'calendar' }]);
  });

  it('leaves out Spending with the model on this Mac, and a browser can’t turn a source on', async () => {
    const p = await render(
      fakeEngine([view({ sources: [{ name: 'mail', label: 'Mail', on: false, state: 'starting', shared: [] }] })]),
      false,
    );
    expect(p.node.querySelectorAll('section').map((s) => s.getAttribute('aria-label'))).not.toContain('Spending');
    const box = p.node.querySelectorAll('input').find((i) => i.getAttribute('role') === 'switch');
    expect(box?.getAttribute('aria-disabled') ?? box?.getAttribute('disabled')).toBeTruthy();
  });
});
