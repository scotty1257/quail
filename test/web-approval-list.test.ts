import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import type { Answer } from '../web/src/views/ApprovalCard';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The approval's answer list in a running page: React's client renderer on a fake document, with a composer that has
 * the focus as the card arrives. The approval is the human gate, so these hold the lead's rulings: the list never
 * takes the focus by itself, keys typed in the composer never answer, a card sends one answer, the window's keys and
 * the list's never both act on one key, and Edit and the note open their forms without answering.
 */

type Approval = Extract<Block, { kind: 'approval' }>;

const REDUCE_MOTION = '(prefers-reduced-motion: reduce)';

const approval = (over: Partial<Approval> = {}): Approval => ({
  id: 't:2',
  kind: 'approval',
  turnId: 't',
  decisionId: 'd1',
  tool: 'run_command',
  label: 'rm -rf build',
  risk: 'exec',
  choices: ['yes', 'edit', 'always', 'feedback', 'no'],
  command: 'rm -rf build',
  ...over,
});

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let ApprovalCard: typeof import('../web/src/views/ApprovalCard').ApprovalCard;
let allowHeld: typeof import('../web/src/approval').allowHeld;
const mounted: { root: Root; nodes: FakeNode[] }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ ApprovalCard } = await import('../web/src/views/ApprovalCard'));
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
 * A page with the composer focused and a card under it. `send` stands in for the conversation's decision.answer:
 * what it returns is what the card hears back (by default, that the answer got there). The engine's own answer
 * arrives only when a test renders the block with one.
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
  const render = (b: Approval, focus = autoFocus) =>
    act(async () => root.render(createElement(ApprovalCard, { block: b, onAnswer, autoFocus: focus })));
  await render(block);
  const options = () => container.querySelectorAll('[role="option"]');
  const option = (label: string) => {
    const found = options().find((o) => o.textContent.endsWith(label));
    if (!found) throw new Error(`no answer ${label} in ${options().map((o) => o.textContent)}`);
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
    options,
    option,
    /** The index of the answer the bar is on. */
    bar: () => options().findIndex((o) => o.getAttribute('aria-selected') === 'true'),
    focused: () => win.document.activeElement,
    fire,
    click: (node: FakeNode) => fire(node, 'click'),
    /** Focuses `node`, as a Tab or a click on it would. */
    focus: (node: FakeNode) => act(async () => node.focus()),
    /** Presses a key where the browser sends it: on the element with the focus. */
    key: (key: string, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) => {
      const at = win.document.activeElement;
      if (!at) throw new Error('nothing has the focus');
      return fire(at, 'keydown', { key, ...mods });
    },
    /** Tab into the list: the browser focuses its one tab stop, the answer the bar is on. */
    tabIn: () => {
      const stop = options().find((o) => o.getAttribute('tabindex') === '0');
      if (!stop) throw new Error('the list has no tab stop');
      return act(async () => stop.focus());
    },
    /** Types `text` into a field, as the owner would. */
    type: async (field: FakeNode, text: string) => {
      field.value = text;
      await fire(field, 'input');
    },
    form: () => container.querySelector('form'),
    folding: () => container.querySelector('[data-folding]'),
    answered: () => container.querySelector('.approval-answer')?.textContent,
  };
}

/** A send that the test settles later: as a slow link, or one that drops the answer after a while. */
function pending() {
  let settle: (reached: boolean) => void = () => {};
  let fail: (e: Error) => void = () => {};
  const send = () =>
    new Promise<boolean>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
  return {
    send,
    arrive: () => act(async () => settle(true)),
    drop: () => act(async () => fail(new Error('The connection closed.'))),
  };
}

describe('the approval answer list never takes the focus', () => {
  it('leaves the focus in the composer as a card arrives, as the turn moves on, and once it is answered', async () => {
    for (const autoFocus of [true, false]) {
      const p = await page(approval(), { autoFocus });
      expect(p.options()).toHaveLength(5);
      expect(p.focused(), `autoFocus ${autoFocus}`).toBe(p.composer);
      // The next approval, in a new turn, takes this card's place.
      await p.render(approval({ id: 'u:4', turnId: 'u', decisionId: 'd2', label: 'ls' }));
      expect(p.focused()).toBe(p.composer);
      await p.render(approval({ id: 'u:4', turnId: 'u', decisionId: 'd2', answer: 'yes' }));
      expect(p.focused()).toBe(p.composer);
    }
  });

  it('moves the bar under the pointer without taking the focus from the composer', async () => {
    const p = await page(approval());
    expect(p.bar()).toBe(0);
    await p.fire(p.options()[3], 'mousemove');
    expect(p.bar()).toBe(3);
    expect(p.focused()).toBe(p.composer);
    // The list's tab stop follows the bar, so Tab comes in on the answer the bar is on.
    await p.tabIn();
    expect(p.focused()).toBe(p.options()[3]);
  });

  it('moves the bar and the focus with the arrows and the pointer once the owner is in the list', async () => {
    const p = await page(approval());
    await p.tabIn();
    expect(p.focused()).toBe(p.options()[0]);
    await p.key('ArrowDown');
    expect(p.bar()).toBe(1);
    expect(p.focused()).toBe(p.options()[1]);
    await p.key('ArrowUp');
    await p.key('ArrowUp');
    expect(p.bar()).toBe(0);
    await p.fire(p.options()[2], 'mousemove');
    expect(p.bar()).toBe(2);
    expect(p.focused()).toBe(p.options()[2]);
    // A click on an answer focuses it, and the bar follows the focus.
    await p.focus(p.options()[4]);
    expect(p.bar()).toBe(4);
    expect(p.answers).toEqual([]);
  });
});

describe('keys typed in the composer', () => {
  it('never answer: not Enter, not Space, and the arrows do not move the bar', async () => {
    const p = await page(approval());
    for (const key of ['Enter', ' ', 'ArrowDown', 'ArrowUp', 'a']) await p.key(key);
    expect(p.answers).toEqual([]);
    expect(p.bar()).toBe(0);
    expect(p.focused()).toBe(p.composer);
    // Ctrl+Enter still allows once from there, and the bar blinks on Yes.
    await p.key('Enter', { ctrlKey: true });
    expect(p.answers).toEqual(['yes']);
  });
});

describe('a card sends one answer', () => {
  it('for a double click', async () => {
    const p = await page(approval());
    const yes = p.option('Yes');
    // Both clicks land before React has drawn the first answer, as a fast double click can.
    await act(async () => {
      yes.dispatchEvent(new FakeEvent('click'));
      yes.dispatchEvent(new FakeEvent('click'));
    });
    await p.click(yes);
    expect(p.answers).toEqual(['yes']);
  });

  it('for a click on Yes then a quick one on No, and for the window’s keys during the blink and the fold', async () => {
    const p = await page(approval());
    await p.click(p.option('Yes'));
    await p.click(p.option('No'));
    expect(p.focused()).toBe(p.composer);
    await p.key('Escape');
    await p.key('Enter', { ctrlKey: true });
    expect(p.answers).toEqual(['yes']);
  });

  it('for Enter pressed twice in the list', async () => {
    const p = await page(approval());
    await p.tabIn();
    await p.key('Enter');
    await p.key('Enter');
    await p.key(' ');
    expect(p.answers).toEqual(['yes']);
  });

  it('asks again when the answer did not reach the engine', async () => {
    let reached = false;
    const p = await page(approval(), { send: async () => reached });
    await p.click(p.option('Yes'));
    // The conversation shows the error; the card offers its answers again, with nothing folding.
    expect(p.folding()).toBeNull();
    expect(p.options()).toHaveLength(5);
    reached = true;
    await p.click(p.option('No'));
    await p.click(p.option('Yes'));
    expect(p.answers).toEqual(['yes', 'no']);
    // A sender that fails outright counts as one that did not get there.
    const failed = await page(approval(), { send: () => Promise.reject(new Error('The connection closed.')) });
    await failed.click(failed.option('Yes'));
    expect(failed.folding()).toBeNull();
    await failed.click(failed.option('No'));
    expect(failed.answers).toEqual(['yes', 'no']);
  });
});

describe('the window’s keys and the list’s', () => {
  it('decline once on Escape inside the list', async () => {
    const p = await page(approval());
    await p.tabIn();
    await p.key('Escape');
    expect(p.answers).toEqual(['no']);
  });

  it('allow once on Ctrl or Cmd+Enter inside the list, wherever the bar is', async () => {
    for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
      const p = await page(approval());
      await p.tabIn();
      await p.key('ArrowDown');
      expect(p.focused()).toBe(p.options()[1]);
      await p.key('Enter', mods);
      expect(p.answers).toEqual(['yes']);
    }
  });

  it('leave the window’s keys alone once this card has sent its answer, until it is lost', async () => {
    const link = pending();
    const p = await page(approval(), { send: link.send });
    await p.click(p.option('Yes'));
    // The engine's frame has not come yet: the keys go on to the composer, untouched.
    for (const [key, mods] of [
      ['Escape', {}],
      ['Enter', { ctrlKey: true }],
      ['Enter', { metaKey: true }],
    ] as const) {
      const e = await p.key(key, mods);
      expect(e.defaultPrevented, key).toBe(false);
      expect(e.stopped, key).toBe(false);
    }
    expect(p.answers).toEqual(['yes']);
    // Lost, the card asks again, and owns its keys again.
    await link.drop();
    const declined = await p.key('Escape');
    expect(declined.defaultPrevented).toBe(true);
    expect(p.answers).toEqual(['yes', 'no']);
  });

  it('leave Ctrl+Enter alone in a card that does not own the window’s keys', async () => {
    const p = await page(approval(), { autoFocus: false });
    await p.tabIn();
    await p.key('Enter', { ctrlKey: true });
    await p.key('Escape');
    expect(p.answers).toEqual([]);
    // Its own list still answers.
    await p.key('Enter');
    expect(p.answers).toEqual(['yes']);
  });
});

describe('answers that need words', () => {
  it('never allow on Ctrl or Cmd+Enter while the Edit or the note form is open; with none open, it allows once', async () => {
    for (const label of ['Edit the command first', 'No, tell Quail what to do instead']) {
      const p = await page(approval());
      await p.click(p.option(label));
      const field = p.container.querySelector('textarea');
      if (!field) throw new Error(`no form for ${label}`);
      for (const at of [field, p.composer]) {
        await p.focus(at);
        await p.key('Enter', { ctrlKey: true });
        await p.key('Enter', { metaKey: true });
      }
      expect(p.answers, label).toEqual([]);
      expect(p.folding(), label).toBeNull();
      // Nor may the app's menu, which gets every key the page does not take and can also be clicked.
      expect(allowHeld(), label).toBe(true);
      for (const at of [field, p.composer]) {
        await p.focus(at);
        for (const mods of [{ metaKey: true }, { ctrlKey: true }])
          expect((await p.key('Enter', mods)).defaultPrevented, label).toBe(true);
      }
      // Back to the answers, Ctrl+Enter allows once again.
      const back = p.container.querySelectorAll('button').find((b) => b.textContent === 'Back');
      if (!back) throw new Error('no Back button');
      await p.click(back);
      expect(p.focused()).toBe(p.composer);
      expect(allowHeld(), label).toBe(false);
      await p.key('Enter', { ctrlKey: true });
      await p.key('Enter', { ctrlKey: true });
      expect(p.answers, label).toEqual(['yes']);
    }
  });

  it('keep the key and the menu held on a card without the window keys, and on the way to the engine', async () => {
    const older = await page(approval(), { autoFocus: false });
    const newest = await page(approval({ id: 't:3', decisionId: 'd2', label: 'ls', command: 'ls' }));
    await older.click(older.option('Edit the command first'));
    const field = older.container.querySelector('textarea');
    if (!field) throw new Error('no form');
    await older.focus(field);
    expect((await older.key('Enter', { metaKey: true })).defaultPrevented).toBe(true);
    expect([...older.answers, ...newest.answers]).toEqual([]);
    // Sent, the form folds away but the engine has not answered: a second press must not allow the original.
    const form = older.form();
    if (!form) throw new Error('no form');
    await older.fire(form, 'submit');
    expect(allowHeld()).toBe(true);
    expect((await older.key('Enter', { metaKey: true })).defaultPrevented).toBe(true);
    expect(newest.answers).toEqual([]);
    await older.render(approval({ answer: 'edit' }), false);
    expect(allowHeld()).toBe(false);
  });

  it('open the Edit form without answering, blinking or folding, and send once when it is submitted', async () => {
    const p = await page(approval());
    await p.tabIn();
    await p.key('ArrowDown');
    await p.key('Enter');
    expect(p.answers).toEqual([]);
    expect(p.folding()).toBeNull();
    expect(p.container.querySelector('[data-given]')).toBeNull();
    const form = p.container.querySelector('form');
    expect(form?.querySelector('textarea')).not.toBeNull();
    expect(p.options()).toHaveLength(0);
    if (!form) throw new Error('no form');
    await p.fire(form, 'submit');
    await p.fire(form, 'submit');
    expect(p.answers).toEqual([{ edit: { command: 'rm -rf build' } }]);
  });

  it('bring the form back, words kept, when its answer is lost, and send nothing again by themselves', async () => {
    const cases = [
      {
        label: 'Edit the command first',
        words: 'rm -rf build/cache',
        sent: { edit: { command: 'rm -rf build/cache' } },
      },
      { label: 'No, tell Quail what to do instead', words: 'Use the trash', sent: { feedback: 'Use the trash' } },
    ];
    for (const { label, words, sent } of cases) {
      const link = pending();
      const p = await page(approval(), { send: link.send });
      await p.click(p.option(label));
      const field = p.container.querySelector('textarea');
      const form = p.form();
      if (!field || !form) throw new Error(`no form for ${label}`);
      await p.type(field, words);
      await p.fire(form, 'submit');
      expect(p.answers, label).toEqual([sent]);
      expect(p.folding()?.getAttribute('data-folding'), label).toBe('form');
      await link.drop();
      // The form is back and live, with the owner's words in it; nothing was sent again.
      expect(p.folding(), label).toBeNull();
      expect(p.form()?.querySelector('textarea')?.value, label).toBe(words);
      expect(p.answered(), label).toBeUndefined();
      expect(p.answers, label).toEqual([sent]);
      // The owner sends it again.
      await p.fire(form, 'submit');
      expect(p.answers, label).toEqual([sent, sent]);
    }
  });

  it('open the note form on a click, and Back returns to the list with nothing sent', async () => {
    const p = await page(approval());
    await p.click(p.option('No, tell Quail what to do instead'));
    expect(p.answers).toEqual([]);
    expect(p.folding()).toBeNull();
    const back = p.container.querySelectorAll('button').find((b) => b.textContent === 'Back');
    if (!back) throw new Error('no Back button');
    await p.click(back);
    expect(p.options()).toHaveLength(5);
    await p.click(p.option('No'));
    expect(p.answers).toEqual(['no']);
  });
});

describe('an answer given here', () => {
  it('blinks on the pick, then folds the answers into the answered line', async () => {
    const p = await page(approval());
    await p.fire(p.options()[2], 'mousemove');
    await p.click(p.option('No'));
    expect(p.answers).toEqual(['no']);
    // The bar jumps to the pick and blinks there; the list takes no more presses.
    expect(p.bar()).toBe(4);
    expect(p.option('No').hasAttribute('data-given')).toBe(true);
    expect(p.folding()?.getAttribute('data-folding')).toBe('list');
    expect(p.folding()?.hasAttribute('inert')).toBe(true);
    expect(p.answered()).toBeUndefined();
    // The engine's answer arrives mid-blink: the fold still plays out.
    await p.render(approval({ answer: 'no' }));
    expect(p.folding()).not.toBeNull();
    // The blink ending is not the fold ending.
    await p.fire(p.option('No'), 'animationend');
    expect(p.answered()).toBeUndefined();
    const folding = p.folding();
    if (!folding) throw new Error('not folding');
    await p.fire(folding, 'animationend');
    expect(p.folding()).toBeNull();
    expect(p.options()).toHaveLength(0);
    expect(p.answered()).toBe('✗ Declined');
  });

  it('takes a fold cut short (Reduce Motion turned on mid-fold) as one that ended', async () => {
    const p = await page(approval());
    await p.click(p.option('No'));
    await p.render(approval({ answer: 'no' }));
    // The pick's blink cut short is not the fold's.
    await p.fire(p.option('No'), 'animationcancel');
    expect(p.answered()).toBeUndefined();
    const folding = p.folding();
    if (!folding) throw new Error('not folding');
    await p.fire(folding, 'animationcancel');
    expect(p.folding()).toBeNull();
    expect(p.answered()).toBe('✗ Declined');
  });

  it('keeps the fold shut, with no answered line, until the engine has the answer', async () => {
    const link = pending();
    const p = await page(approval(), { send: link.send });
    await p.click(p.option('Yes'));
    const folding = p.folding();
    if (!folding) throw new Error('not folding');
    await p.fire(folding, 'animationend');
    // The link is slow: the fold has shut, but the card says nothing the engine has not said.
    expect(p.answered()).toBeUndefined();
    expect(p.folding()?.hasAttribute('inert')).toBe(true);
    await link.arrive();
    expect(p.answered()).toBeUndefined();
    await p.render(approval({ answer: 'yes' }));
    expect(p.folding()).toBeNull();
    expect(p.answered()).toBe('✓ Allowed');
  });

  it('brings the answers back, live, when the answer is lost after the fold has shut', async () => {
    const link = pending();
    const p = await page(approval(), { send: link.send });
    await p.click(p.option('Yes'));
    const folding = p.folding();
    if (!folding) throw new Error('not folding');
    await p.fire(folding, 'animationend');
    await link.drop();
    expect(p.folding()).toBeNull();
    expect(p.container.querySelector('[inert]')).toBeNull();
    expect(p.container.querySelector('[data-given]')).toBeNull();
    expect(p.answered()).toBeUndefined();
    expect(p.options()).toHaveLength(5);
    await p.click(p.option('No'));
    expect(p.answers).toEqual(['yes', 'no']);
  });

  it('under Reduce Motion, holds the bar on the pick until the engine has the answer, then shows it at once', async () => {
    win.matching.add(REDUCE_MOTION);
    const p = await page(approval());
    await p.fire(p.options()[3], 'mousemove');
    await p.click(p.option('Yes'));
    expect(p.answered()).toBeUndefined();
    expect(p.bar()).toBe(0);
    expect(p.option('Yes').hasAttribute('data-given')).toBe(true);
    expect(p.folding()?.hasAttribute('inert')).toBe(true);
    await p.render(approval({ answer: 'yes' }));
    expect(p.folding()).toBeNull();
    expect(p.answered()).toBe('✓ Allowed');
  });

  it('answered elsewhere, shows the answer with no blink', async () => {
    const p = await page(approval());
    await p.render(approval({ answer: 'yes' }));
    expect(p.folding()).toBeNull();
    expect(p.answered()).toBe('✓ Allowed');
  });
});
