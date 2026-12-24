import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import type { Answer } from '../web/src/views/ApprovalCard';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The question card in a running page: React's client renderer on a fake document, with a composer that has the focus
 * as the card arrives (as web-approval-buttons.test.ts runs the approval card). A question is the owner's to answer,
 * so these hold that only a press on one of its own buttons answers it: no key from the window does, on the card that
 * owns the window's keys too. It sends one answer, folds, and says how it was answered only when the engine does.
 */

type Approval = Extract<Block, { kind: 'approval' }>;

const REDUCE_MOTION = '(prefers-reduced-motion: reduce)';

const OPTIONS = ['SQLite: one file, no server to run', 'Postgres: needs a server', 'Flat JSON files: simplest'];

const question = (over: Partial<Approval> = {}): Approval => ({
  id: 't:2',
  kind: 'approval',
  turnId: 't',
  decisionId: 'q1',
  tool: 'ask_user',
  label: 'Which backend should the app use?',
  risk: 'safe',
  question: { text: 'Which backend should the app use?', options: OPTIONS },
  choices: ['pick', 'feedback', 'no'],
  ...over,
});

const win = installFakeWindow();
// Astryx's buttons ask whether a key's target is a button or an input that Space presses; the fake has neither.
vi.stubGlobal('HTMLButtonElement', class {});
vi.stubGlobal('HTMLInputElement', class {});
let createRoot: typeof import('react-dom/client').createRoot;
let ApprovalCard: typeof import('../web/src/views/ApprovalCard').ApprovalCard;
let ApprovalDock: typeof import('../web/src/views/ApprovalCard').ApprovalDock;
let allowHeld: typeof import('../web/src/approval').allowHeld;
const mounted: { root: Root; nodes: FakeNode[] }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ ApprovalCard, ApprovalDock } = await import('../web/src/views/ApprovalCard'));
  ({ allowHeld } = await import('../web/src/approval'));
});

afterEach(async () => {
  for (const { root, nodes } of mounted.splice(0)) {
    await act(async () => root.unmount());
    for (const node of nodes) node.parentNode?.removeChild(node);
  }
  win.matching.clear();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/**
 * A page with the composer focused and a question card under it, which owns the window's keys unless told otherwise.
 * `send` stands in for the conversation's decision.answer: what it returns is what the card hears back.
 */
async function page(
  block: Approval,
  { autoFocus = true, send }: { autoFocus?: boolean; send?: () => Promise<boolean> } = {},
) {
  const answers: Answer[] = [];
  const composer = win.document.createElement('textarea');
  const container = win.document.createElement('div');
  win.document.body.appendChild(composer);
  win.document.body.appendChild(container);
  composer.focus();
  const root = createRoot(container as unknown as Element);
  mounted.push({ root, nodes: [composer, container] });
  const onAnswer = (_decisionId: string, answer: Answer) => {
    answers.push(answer);
    return send ? send() : Promise.resolve(true);
  };
  const render = (b: Approval) =>
    act(async () => root.render(createElement(ApprovalCard, { block: b, onAnswer, autoFocus })));
  await render(block);
  const buttons = () => container.querySelectorAll('button');
  /** A button by its accessible name: its aria-label, or else its words. */
  const nameOf = (b: FakeNode) => b.getAttribute('aria-label') ?? b.textContent;
  const button = (name: string) => {
    const found = buttons().find((b) => nameOf(b) === name);
    if (!found) throw new Error(`no button ${name} in ${buttons().map(nameOf)}`);
    return found;
  };
  /** Dispatches an event on `node` and returns it, to see whether a listener took it. */
  const fire = async (node: FakeNode, type: string, init: ConstructorParameters<typeof FakeEvent>[1] = {}) => {
    const e = new FakeEvent(type, init);
    await act(async () => {
      node.dispatchEvent(e);
    });
    return e;
  };
  return {
    answers,
    composer,
    container,
    render,
    button,
    names: () => buttons().map(nameOf),
    focused: () => win.document.activeElement,
    fire,
    /** Clicks a control once the card has been read. */
    click: async (node: FakeNode) => fire(node, 'click', { timeStamp: await win.read() }),
    /** Focuses `node`, as a Tab or a click on it would. */
    focus: (node: FakeNode) => act(async () => node.focus()),
    /** Presses a key where the browser sends it: on the element with the focus. */
    key: (key: string, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) => {
      const at = win.document.activeElement;
      if (!at) throw new Error('nothing has the focus');
      return fire(at, 'keydown', { key, ...mods });
    },
    /** Types `text` into a field, as the owner would. */
    type: async (field: FakeNode, text: string) => {
      field.value = text;
      await fire(field, 'input');
    },
    form: () => container.querySelector('form'),
    field: () => container.querySelector('textarea'),
    folding: () => container.querySelector('[data-folding]'),
    answered: () => container.querySelector('.approval-answer')?.textContent,
  };
}

/** A send that the test settles later: as a slow link, or one that drops the answer after a while. */
function pending() {
  let settle: (reached: boolean) => void = () => {};
  const send = () =>
    new Promise<boolean>((resolve) => {
      settle = resolve;
    });
  return { send, arrive: () => act(async () => settle(true)), refuse: () => act(async () => settle(false)) };
}

/** An approval that waits beside a question: Allow once and No, with no More menu. */
const approval = (over: Partial<Approval> = {}): Approval => ({
  id: 't:1',
  kind: 'approval',
  turnId: 't',
  decisionId: 'd1',
  tool: 'run_command',
  label: 'npm test',
  risk: 'exec',
  choices: ['yes', 'no'],
  ...over,
});

/**
 * The dock with `blocks` waiting in it, oldest first, and the focus on the page itself. Each answer is kept with the
 * decision it was sent for.
 */
async function dock(blocks: Approval[]) {
  const sent: [decisionId: string, answer: Answer][] = [];
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  mounted.push({ root, nodes: [container] });
  const onAnswer = (decisionId: string, answer: Answer) => {
    sent.push([decisionId, answer]);
    return Promise.resolve(true);
  };
  await act(async () =>
    root.render(
      createElement(ApprovalDock, {
        approvals: blocks,
        onAnswer,
        onKeep: () => {},
        auto: false,
        session: 's',
        caughtUp: true,
      }),
    ),
  );
  return {
    sent,
    /** The keys the cards name on their buttons, in order. */
    hints: () => container.querySelectorAll('.approval-key').map((h) => h.textContent),
    /** Presses a key with the focus on the page itself, and says whether a card took it. */
    key: async (key: string, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) => {
      const e = new FakeEvent('keydown', { key, timeStamp: await win.read(), ...mods });
      await act(async () => {
        win.document.body.dispatchEvent(e);
      });
      return e.defaultPrevented;
    },
  };
}

const ELSE = 'Something else';
const SKIP = 'Skip';

describe('the question card', () => {
  it('names each button by its option, in order, and never takes the focus', async () => {
    const p = await page(question());
    expect(p.names()).toEqual([...OPTIONS, ELSE, SKIP]);
    expect(p.focused()).toBe(p.composer);
    await p.render(question({ answer: 'pick', picked: 1 }));
    expect(p.focused()).toBe(p.composer);
  });
});

describe('the window’s keys', () => {
  it('never answer a question from the composer or from one of its buttons, and are left for the page', async () => {
    const p = await page(question());
    for (const at of [p.composer, p.button(OPTIONS[0]), p.button(SKIP)]) {
      await p.focus(at);
      for (const [key, mods] of [
        ['Enter', { metaKey: true }],
        ['Enter', { ctrlKey: true }],
        ['Escape', {}],
        ['Enter', {}],
        ['1', {}],
        ['ArrowDown', {}],
      ] as const) {
        const e = await p.key(key, mods);
        expect(e.defaultPrevented, key).toBe(false);
      }
    }
    expect(p.answers).toEqual([]);
    expect(p.folding()).toBeNull();
  });
});

describe('a press on a button', () => {
  it('picks its option, by its number', async () => {
    const p = await page(question());
    await p.click(p.button(OPTIONS[1]));
    expect(p.answers).toEqual([{ pick: 2 }]);
  });

  it('skips on Skip', async () => {
    const p = await page(question());
    await p.click(p.button(SKIP));
    expect(p.answers).toEqual(['no']);
  });

  it('sends one answer: a double click, or an option and then a quick Skip', async () => {
    const p = await page(question());
    const first = p.button(OPTIONS[0]);
    await p.click(first);
    await p.click(first);
    await p.click(p.button(OPTIONS[2]));
    await p.click(p.button(SKIP));
    await p.click(p.button(ELSE));
    expect(p.answers).toEqual([{ pick: 1 }]);
    expect(p.form()).toBeNull();
  });

  it('answers from a card that does not own the window’s keys as well', async () => {
    const p = await page(question(), { autoFocus: false });
    await p.click(p.button(OPTIONS[2]));
    expect(p.answers).toEqual([{ pick: 3 }]);
  });
});

describe('Something else', () => {
  it('opens the text box without answering, and sends the owner’s words once', async () => {
    const p = await page(question());
    await p.click(p.button(ELSE));
    expect(p.answers).toEqual([]);
    expect(p.folding()).toBeNull();
    expect(p.names()).toEqual(['Back', 'Send answer']);
    const field = p.field();
    const form = p.form();
    if (!field || !form) throw new Error('no form');
    expect(field.getAttribute('placeholder')).toBe('Type your answer');
    await p.type(field, '  DuckDB, in one file  ');
    await p.fire(form, 'submit');
    await p.fire(form, 'submit');
    expect(p.answers).toEqual([{ feedback: 'DuckDB, in one file' }]);
    expect(p.folding()?.getAttribute('data-folding')).toBe('form');
  });

  it('sends nothing for an empty answer', async () => {
    const p = await page(question());
    await p.click(p.button(ELSE));
    const field = p.field();
    const form = p.form();
    if (!field || !form) throw new Error('no form');
    await p.fire(form, 'submit');
    await p.type(field, '   ');
    await p.fire(form, 'submit');
    expect(p.answers).toEqual([]);
    expect(p.folding()).toBeNull();
  });

  it('puts the focus in the text box, which the owner opened to type in', async () => {
    const p = await page(question());
    expect(p.focused()).toBe(p.composer);
    await p.click(p.button(ELSE));
    // Compared by identity: a mismatch would print both nodes, fibers and all.
    expect(p.field()).not.toBeNull();
    expect(p.focused() === p.field()).toBe(true);
  });

  it('holds the app’s Allow Once back while the box is open, and lets it go on Back or once it is answered', async () => {
    const p = await page(question());
    expect(allowHeld()).toBe(false);
    await p.click(p.button(ELSE));
    expect(allowHeld()).toBe(true);
    // The key the page takes never reaches the app's menu.
    expect((await p.key('Enter', { metaKey: true })).defaultPrevented).toBe(true);
    await p.click(p.button('Back'));
    expect(allowHeld()).toBe(false);
    // Open again and sent: held until the engine's frame says how it was answered.
    await p.click(p.button(ELSE));
    const field = p.field();
    const form = p.form();
    if (!field || !form) throw new Error('no form');
    await p.type(field, 'DuckDB');
    await p.fire(form, 'submit');
    expect(allowHeld()).toBe(true);
    await p.render(question({ answer: 'feedback' }));
    expect(allowHeld()).toBe(false);
  });

  it('goes back to the options with nothing sent', async () => {
    const p = await page(question());
    await p.click(p.button(ELSE));
    await p.click(p.button('Back'));
    expect(p.answers).toEqual([]);
    expect(p.names()).toEqual([...OPTIONS, ELSE, SKIP]);
  });

  it('keeps Escape and Cmd/Ctrl+Enter in the box from skipping or picking', async () => {
    const p = await page(question());
    await p.click(p.button(ELSE));
    const field = p.field();
    if (!field) throw new Error('no form');
    await p.focus(field);
    await p.key('Escape');
    await p.key('Enter', { metaKey: true });
    await p.key('Enter', { ctrlKey: true });
    expect(p.answers).toEqual([]);
    expect(p.field()).not.toBeNull();
  });
});

describe('an answer given here', () => {
  it('folds the buttons away at once, then says which option won when the engine says so', async () => {
    const p = await page(question());
    await p.click(p.button(OPTIONS[1]));
    expect(p.folding()?.getAttribute('data-folding')).toBe('actions');
    expect(p.folding()?.hasAttribute('inert')).toBe(true);
    expect(p.answered()).toBeUndefined();
    await p.render(question({ answer: 'pick', picked: 2 }));
    const folding = p.folding();
    if (!folding) throw new Error('not folding');
    await p.fire(folding, 'animationend');
    expect(p.folding()).toBeNull();
    expect(p.names()).toEqual([]);
    expect(p.answered()).toBe(`✓ Chose: ${OPTIONS[1]}`);
  });

  it('says nothing the engine has not said: the fold stays shut on a slow link', async () => {
    const link = pending();
    const p = await page(question(), { send: link.send });
    await p.click(p.button(SKIP));
    const folding = p.folding();
    if (!folding) throw new Error('not folding');
    await p.fire(folding, 'animationend');
    expect(p.answered()).toBeUndefined();
    await link.arrive();
    expect(p.answered()).toBeUndefined();
    await p.render(question({ answer: 'no' }));
    expect(p.answered()).toBe('Skipped');
  });

  it('asks again when the engine refuses the answer: the options come back, live', async () => {
    const link = pending();
    const p = await page(question(), { send: link.send });
    await p.click(p.button(OPTIONS[0]));
    await link.refuse();
    expect(p.folding()).toBeNull();
    expect(p.container.querySelector('[inert]')).toBeNull();
    expect(p.answered()).toBeUndefined();
    expect(p.names()).toEqual([...OPTIONS, ELSE, SKIP]);
    await p.click(p.button(OPTIONS[2]));
    expect(p.answers).toEqual([{ pick: 1 }, { pick: 3 }]);
  });

  it('under Reduce Motion, holds the buttons until the engine has the answer, then shows it at once', async () => {
    win.matching.add(REDUCE_MOTION);
    const p = await page(question());
    await p.click(p.button(OPTIONS[0]));
    expect(p.answered()).toBeUndefined();
    expect(p.folding()?.hasAttribute('inert')).toBe(true);
    await p.render(question({ answer: 'pick', picked: 1 }));
    expect(p.folding()).toBeNull();
    expect(p.answered()).toBe(`✓ Chose: ${OPTIONS[0]}`);
  });
});

describe('answered elsewhere', () => {
  it('gives way to the answer at once, the open text box included', async () => {
    const p = await page(question());
    await p.click(p.button(ELSE));
    await p.render(question({ answer: 'feedback' }));
    expect(p.folding()).toBeNull();
    expect(p.form()).toBeNull();
    expect(p.answered()).toBe('✓ Answered in your own words');
    const stopped = await page(question());
    await stopped.render(question({ answer: 'no' }));
    expect(stopped.answered()).toBe('Skipped');
    const late = await page(question());
    await late.render(question({ answer: 'expired' }));
    expect(late.answered()).toBe('✗ Timed out without an answer');
  });
});

describe('a question and an approval waiting together in the dock', () => {
  const KEYS = [
    ['Enter', { metaKey: true }],
    ['Enter', { ctrlKey: true }],
    ['Escape', {}],
  ] as const;

  it('gives the window’s keys to no card while the question is the newest: they answer neither', async () => {
    const d = await dock([approval(), question()]);
    // The newest card owns the keys, and a question names and takes none; the older approval is not their owner.
    expect(d.hints()).toEqual([]);
    for (const [key, mods] of KEYS) expect(await d.key(key, mods), key).toBe(false);
    expect(d.sent).toEqual([]);
  });

  it('answers only the approval when it is the newest: no key picks an option or skips the question', async () => {
    const d = await dock([question(), approval()]);
    expect(d.hints()).toHaveLength(2);
    expect(await d.key('Enter', { metaKey: true })).toBe(true);
    expect(d.sent).toEqual([['d1', 'yes']]);
    const declined = await dock([question(), approval({ decisionId: 'd2' })]);
    expect(await declined.key('Escape')).toBe(true);
    expect(declined.sent).toEqual([['d2', 'no']]);
  });
});
