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

const FEATURES = ['Search', 'Dark mode', 'Export to CSV'];

/** A question that takes several options: its options are boxes to tick, sent together. */
const several = (over: Partial<Approval> = {}): Approval =>
  question({
    question: { text: 'Which features should the app have?', options: FEATURES, multiple: true },
    choices: ['picks', 'feedback', 'no'],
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
  const labels = () => container.querySelectorAll('label');
  const boxOf = (label: FakeNode) =>
    container.querySelectorAll('input').find((box) => box.getAttribute('id') === label.getAttribute('for'));
  /** A tick box by its label, with its state as a browser keeps it. */
  const box = (name: string) => {
    const label = labels().find((l) => l.textContent === name);
    const found = label && boxOf(label);
    if (!found) throw new Error(`no box ${name} in ${labels().map((l) => l.textContent)}`);
    return found as FakeNode & { checked: boolean };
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
    box,
    /** The labels of the boxes that are ticked, in order. */
    ticked: () =>
      labels()
        .filter((l) => (boxOf(l) as { checked?: boolean } | undefined)?.checked)
        .map((l) => l.textContent),
    /** Clicks a tick box, which turns over before the click is heard, and back if the click is refused. */
    tick: async (name: string, at?: number) => {
      const node = box(name);
      node.focus();
      node.checked = !node.checked;
      const e = await fire(node, 'click', { timeStamp: at ?? (await win.read()) });
      if (e.defaultPrevented) node.checked = !node.checked;
    },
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
    /** Ticks a box by its label. */
    tick: async (name: string) => {
      const id = container
        .querySelectorAll('label')
        .find((l) => l.textContent === name)
        ?.getAttribute('for');
      const box = container.querySelectorAll('input').find((i) => i.getAttribute('id') === id);
      if (!box) throw new Error(`no box ${name}`);
      const e = new FakeEvent('click', { timeStamp: await win.read() });
      await act(async () => {
        Object.assign(box, { checked: true });
        box.dispatchEvent(e);
      });
    },
    /** Presses a key in the first element that matches `selector`, once the cards have been read. */
    keyIn: async (selector: string, key: string, mods: { metaKey?: boolean } = {}) => {
      const e = new FakeEvent('keydown', { key, timeStamp: await win.read(), ...mods });
      await act(async () => {
        container.querySelector(selector)?.dispatchEvent(e);
      });
    },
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

describe('a question that takes several options', () => {
  const sendIsOff = (p: Awaited<ReturnType<typeof page>>) => p.button('Send').getAttribute('aria-disabled') === 'true';
  /** The box for the owner's own words, which must be open. */
  const wordsIn = (p: Awaited<ReturnType<typeof page>>) => {
    const field = p.field();
    if (!field) throw new Error('no text box');
    return field;
  };

  it('sends the ticked options together, in the question’s order, and never takes the focus as it arrives', async () => {
    const p = await page(several());
    expect(p.focused()).toBe(p.composer);
    expect(p.ticked()).toEqual([]);
    await p.tick('Export to CSV');
    await p.tick('Search');
    expect(p.ticked()).toEqual(['Search', 'Export to CSV']);
    expect(p.answers).toEqual([]);
    await p.click(p.button('Send'));
    expect(p.answers).toEqual([{ picks: { options: [1, 3] } }]);
  });

  it('keeps Send off until something is ticked, and again once nothing is', async () => {
    const p = await page(several());
    expect(sendIsOff(p)).toBe(true);
    await p.click(p.button('Send'));
    await p.tick('Dark mode');
    expect(sendIsOff(p)).toBe(false);
    await p.tick('Dark mode');
    expect(sendIsOff(p)).toBe(true);
    await p.click(p.button('Send'));
    expect(p.answers).toEqual([]);
    expect(p.folding()).toBeNull();
  });

  it('skips on Skip, whatever is ticked', async () => {
    const p = await page(several());
    await p.tick('Search');
    await p.click(p.button(SKIP));
    expect(p.answers).toEqual(['no']);
  });

  it('opens a named text box under Something else with the focus in it, and sends the words beside the ticks', async () => {
    const p = await page(several());
    await p.tick(ELSE);
    const field = wordsIn(p);
    expect(p.focused() === field).toBe(true);
    const label = p.container.querySelectorAll('label').find((l) => l.getAttribute('for') === field.getAttribute('id'));
    expect(label?.textContent).toBe('Your answer');
    expect(sendIsOff(p)).toBe(true);
    await p.tick('Dark mode');
    await p.type(field, '  bigger fonts ');
    await p.click(p.button('Send'));
    expect(p.answers).toEqual([{ picks: { options: [2], words: 'bigger fonts' } }]);
  });

  it('sends the words alone as the owner’s own answer, and blank words not at all', async () => {
    const p = await page(several());
    await p.tick(ELSE);
    await p.type(wordsIn(p), '   ');
    expect(sendIsOff(p)).toBe(true);
    await p.type(wordsIn(p), 'bigger fonts');
    expect(sendIsOff(p)).toBe(false);
    await p.click(p.button('Send'));
    expect(p.answers).toEqual([{ feedback: 'bigger fonts' }]);
  });

  it('hides the box when Something else is unticked, and keeps the words for when it is ticked again', async () => {
    const p = await page(several());
    await p.tick(ELSE);
    await p.type(wordsIn(p), 'bigger fonts');
    await p.tick(ELSE);
    expect(p.field()).toBeNull();
    expect(sendIsOff(p)).toBe(true);
    await p.tick('Search');
    await p.tick(ELSE);
    expect(wordsIn(p).value).toBe('bigger fonts');
    // The caret goes on from the end of the words, as in the other forms.
    expect((wordsIn(p) as FakeNode & { selectionStart: number }).selectionStart).toBe('bigger fonts'.length);
    await p.tick(ELSE);
    await p.click(p.button('Send'));
    expect(p.answers).toEqual([{ picks: { options: [1] } }]);
  });

  it('gives the focus back to Something else when the text box goes with the focus in it', async () => {
    const p = await page(several());
    await p.tick(ELSE);
    const field = wordsIn(p);
    const box = p.box(ELSE);
    // A screen reader presses a box without moving the focus to it.
    box.checked = false;
    await p.fire(box, 'click', { timeStamp: await win.read() });
    expect(field.isConnected).toBe(false);
    expect(p.focused() === box).toBe(true);
  });

  it('is answered by no key: not from a box, from the words, or from the message box', async () => {
    const p = await page(several());
    await p.tick('Search');
    const keys = [
      ['Enter', { metaKey: true }],
      ['Enter', { ctrlKey: true }],
      ['Enter', {}],
      ['Escape', {}],
    ] as const;
    for (const at of [p.composer, p.box('Search'), p.box(ELSE)]) {
      await p.focus(at);
      for (const [key, mods] of keys) expect((await p.key(key, mods)).defaultPrevented, key).toBe(false);
    }
    await p.tick(ELSE);
    const field = wordsIn(p);
    await p.type(field, 'bigger fonts');
    await p.focus(field);
    for (const [key, mods] of keys) await p.key(key, mods);
    // No form is around them, which Enter in a tick box would send.
    expect(p.form()).toBeNull();
    expect(p.answers).toEqual([]);
    expect(p.folding()).toBeNull();
    expect(p.ticked()).toEqual(['Search', ELSE]);
  });

  it('keeps an Escape in the words from the page around the card, where it would leave a message edit', async () => {
    const p = await page(several());
    const heard: string[] = [];
    const listen = (e: FakeEvent) => heard.push(e.key);
    win.document.body.addEventListener('keydown', listen);
    await p.tick(ELSE);
    await p.focus(wordsIn(p));
    await p.key('Escape');
    await p.key('a');
    win.document.body.removeEventListener('keydown', listen);
    expect(heard).toEqual(['a']);
    expect(p.field()).not.toBeNull();
  });

  it('holds Allow Once back while the words are open, from the composer and the app’s menu, and lets it go after', async () => {
    const p = await page(several());
    await p.tick('Search');
    expect(allowHeld()).toBe(false);
    await p.tick(ELSE);
    expect(allowHeld()).toBe(true);
    expect((await p.key('Enter', { metaKey: true })).defaultPrevented).toBe(true);
    await p.tick(ELSE);
    expect(allowHeld()).toBe(false);
    await p.tick(ELSE);
    await p.click(p.button('Send'));
    expect(allowHeld()).toBe(true);
    await p.render(several({ answer: 'picks', picks: [1] }));
    expect(allowHeld()).toBe(false);
  });

  it('scrolls the words into view when a phone’s keyboard rises for them, which shrinks the card', async () => {
    let resized = () => {};
    const viewport = {
      height: 844,
      scale: 1,
      addEventListener: (_: string, fn: () => void) => {
        resized = fn;
      },
      removeEventListener() {},
    };
    Object.assign(win, { visualViewport: viewport, innerHeight: 844 });
    win.matching.add('(pointer: coarse)');
    const { trackViewport } = await import('../web/src/viewport');
    const stop = trackViewport();
    const keyboard = (height: number) =>
      act(async () => {
        viewport.height = height;
        resized();
      });
    try {
      const p = await page(several());
      await p.tick(ELSE);
      const words = () => p.container.querySelector('.question-words')?.scrolledIntoView;
      expect(words()).toBe(0);
      await keyboard(420);
      expect(words()).toBe(1);
    } finally {
      await keyboard(844);
      stop();
      Object.assign(win, { visualViewport: undefined, innerHeight: undefined });
    }
  });

  it('takes no click that comes too soon after the card appeared', async () => {
    const p = await page(several());
    await p.tick('Search', performance.now());
    expect(p.ticked()).toEqual([]);
    expect(sendIsOff(p)).toBe(true);
    await p.fire(p.button(SKIP), 'click', { timeStamp: performance.now() });
    expect(p.answers).toEqual([]);
  });

  it('sends one answer: a double click on Send, a quick Skip after it, or a tick changed on the way', async () => {
    const p = await page(several());
    await p.tick('Search');
    const send = p.button('Send');
    await p.click(send);
    await p.click(send);
    await p.click(p.button(SKIP));
    await p.tick('Dark mode');
    expect(p.answers).toEqual([{ picks: { options: [1] } }]);
    expect(p.ticked()).toEqual(['Search']);
    expect(p.folding()?.hasAttribute('inert')).toBe(true);
  });

  it('comes back with its ticks and words when the answer is lost, and can send them again', async () => {
    const link = pending();
    const p = await page(several(), { send: link.send });
    await p.tick('Export to CSV');
    await p.tick(ELSE);
    await p.type(wordsIn(p), 'bigger fonts');
    await p.click(p.button('Send'));
    const folding = p.folding();
    if (!folding) throw new Error('not folding');
    await p.fire(folding, 'animationend');
    await link.refuse();
    expect(p.folding()).toBeNull();
    expect(p.ticked()).toEqual(['Export to CSV', ELSE]);
    expect(wordsIn(p).value).toBe('bigger fonts');
    await p.click(p.button('Send'));
    const answer = { picks: { options: [3], words: 'bigger fonts' } };
    expect(p.answers).toEqual([answer, answer]);
  });

  it('folds away, then names every option once the engine says how it was answered', async () => {
    const p = await page(several());
    await p.tick('Search');
    await p.tick('Export to CSV');
    await p.click(p.button('Send'));
    expect(p.answered()).toBeUndefined();
    await p.render(several({ answer: 'picks', picks: [1, 3] }));
    const folding = p.folding();
    if (!folding) throw new Error('not folding');
    await p.fire(folding, 'animationend');
    expect(p.names()).toEqual([]);
    expect(p.answered()).toBe('✓ Chose: Search; Export to CSV');
  });

  it('gives way at once to an answer from another device, the open words included', async () => {
    const p = await page(several());
    await p.tick(ELSE);
    await p.render(several({ answer: 'picks', picks: [2] }));
    expect(p.field()).toBeNull();
    expect(p.answered()).toBe('✓ Chose: Dark mode');
    expect(allowHeld()).toBe(false);
  });

  it('starts with nothing ticked for another decision drawn in the same card', async () => {
    const p = await page(several());
    await p.tick('Search');
    await p.tick(ELSE);
    await p.type(wordsIn(p), 'bigger fonts');
    await p.render(several({ decisionId: 'q2' }));
    expect(p.ticked()).toEqual([]);
    expect(p.field()).toBeNull();
    expect(sendIsOff(p)).toBe(true);
    await p.tick(ELSE);
    expect(wordsIn(p).value).toBe('');
  });

  it('keeps an Escape in its words, empty as they are, from declining an approval that waits beside it', async () => {
    const d = await dock([several(), approval()]);
    await d.tick(ELSE);
    await d.keyIn('textarea', 'Escape');
    await d.keyIn('textarea', 'Enter', { metaKey: true });
    expect(d.sent).toEqual([]);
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
