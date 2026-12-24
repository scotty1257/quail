import { act, createElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import type { Answer } from '../web/src/views/ApprovalCard';
import { FakeEvent, FakeNode, installFakeWindow } from './fake-dom';

/*
 * The approval's buttons in a running page: React's client renderer on a fake document, with a composer that has the
 * focus as the card arrives. The approval is the human gate, so these hold the lead's rulings: the card never takes
 * the focus by itself, keys typed in the composer never answer, a card sends one answer (a double click, a More item
 * and then a key), and Edit first and the note open their forms without answering. Astryx's menu is a stand-in that
 * draws its trigger and, always, its items as buttons in a `role="menu"` list, as if open, so a test presses an item
 * with a click and presses keys on one.
 */

vi.mock('@astryxdesign/core/DropdownMenu', async () => {
  const { createElement, Fragment } = await import('react');
  type Item = { type?: 'divider'; label?: string; onClick?: () => void };
  const trigger = { id: 'menu', ref: () => {}, 'aria-haspopup': 'menu', 'aria-expanded': false, 'aria-controls': 'm' };
  return {
    DropdownMenu: ({ items, renderTrigger }: { items: Item[]; renderTrigger: (t: object) => ReactNode }) =>
      createElement(
        Fragment,
        null,
        renderTrigger(trigger),
        createElement(
          'div',
          { role: 'menu' },
          items.map((item, i) =>
            item.type === 'divider'
              ? createElement('hr', { key: i })
              : createElement(
                  'button',
                  { key: i, type: 'button', role: 'menuitem', onClick: item.onClick },
                  item.label,
                ),
          ),
        ),
      ),
  };
});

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
  rule: 'run_command(rm -rf build)',
  choices: ['yes', 'always', 'project', 'edit', 'feedback', 'no'],
  command: 'rm -rf build',
  ...over,
});

const win = installFakeWindow();
// Astryx's buttons ask whether a key's target is a button or an input that Space presses; the fake has neither.
vi.stubGlobal('HTMLButtonElement', class {});
vi.stubGlobal('HTMLInputElement', class {});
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
  /** The card's buttons: its answers and the More menu's trigger, and Back and the submit in a form. */
  const buttons = () => container.querySelectorAll('button').filter((b) => b.getAttribute('role') !== 'menuitem');
  /** A button by its accessible name: its aria-label, or its words without the key hint. */
  const button = (name: string) => {
    const found = buttons().find((b) => (b.getAttribute('aria-label') ?? wordsOf(b)) === name);
    if (!found)
      throw new Error(`no button ${name} in ${buttons().map((b) => b.getAttribute('aria-label') ?? wordsOf(b))}`);
    return found;
  };
  /** An item in the More menu, by its words. */
  const item = (label: string) => {
    const items = container.querySelectorAll('[role="menuitem"]');
    const found = items.find((i) => i.textContent === label);
    if (!found) throw new Error(`no menu item ${label} in ${items.map((i) => i.textContent)}`);
    return found;
  };
  /** An answer by its name: a button in the row, or else an item in the More menu. */
  const choice = (name: string) =>
    buttons().some((b) => (b.getAttribute('aria-label') ?? wordsOf(b)) === name) ? button(name) : item(name);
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
    item,
    choice,
    /** The row of answer buttons, while it shows. */
    actions: () => container.querySelectorAll('.approval-actions'),
    hints: () => container.querySelectorAll('.approval-key').map((h) => h.textContent),
    focused: () => win.document.activeElement,
    fire,
    /** Clicks a control once the card has been read. */
    click: async (node: FakeNode) => fire(node, 'click', { timeStamp: await win.read() }),
    /** Focuses `node`, as a Tab or a click on it would. */
    focus: (node: FakeNode) => act(async () => node.focus()),
    /** Presses a key where the browser sends it: on the element with the focus. */
    key: async (key: string, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) => {
      const timeStamp = await win.read();
      const at = win.document.activeElement;
      if (!at) throw new Error('nothing has the focus');
      return fire(at, 'keydown', { key, timeStamp, ...mods });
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

/** A button's words without its key hint, as a screen reader names it (the hint is aria-hidden). */
const wordsOf = (node: FakeNode) =>
  node.textContent.slice(0, node.textContent.length - (node.querySelector('.approval-key')?.textContent.length ?? 0));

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

const RUN = 'Allow once';
const DONT = 'No';
const ALWAYS = 'Always allow';
const EDIT = 'Edit first';
const PROJECT = 'Yes, and always allow rm -rf build in this project';
const NOTE = 'No, tell Quail what to do instead';

describe('the approval card never takes the focus', () => {
  it('leaves the focus in the composer as a card arrives, as the turn moves on, and once it is answered', async () => {
    for (const autoFocus of [true, false]) {
      const p = await page(approval(), { autoFocus });
      expect(p.actions()).toHaveLength(1);
      expect(p.focused(), `autoFocus ${autoFocus}`).toBe(p.composer);
      // The next approval, in a new turn, takes this card's place.
      await p.render(approval({ id: 'u:4', turnId: 'u', decisionId: 'd2', label: 'ls' }));
      expect(p.focused()).toBe(p.composer);
      await p.render(approval({ id: 'u:4', turnId: 'u', decisionId: 'd2', answer: 'yes' }));
      expect(p.focused()).toBe(p.composer);
    }
  });
});

describe('the key hints', () => {
  it('name the window’s keys on the card that owns them, in the words the keyboard prints', async () => {
    for (const [platform, allow] of [
      ['MacIntel', '⌘↩'],
      ['Linux x86_64', 'Ctrl+Enter'],
    ]) {
      vi.stubGlobal('navigator', { platform });
      const owner = await page(approval());
      expect(owner.hints(), platform).toEqual([allow, 'Esc']);
      const other = await page(approval({ decisionId: 'd2' }), { autoFocus: false });
      expect(other.hints(), platform).toEqual([]);
    }
  });
});

describe('keys typed in the composer', () => {
  it('never answer: not Enter, not Space, not the arrows', async () => {
    const p = await page(approval());
    for (const key of ['Enter', ' ', 'ArrowDown', 'ArrowUp', 'a']) await p.key(key);
    expect(p.answers).toEqual([]);
    expect(p.focused()).toBe(p.composer);
    // Ctrl+Enter still allows once from there.
    await p.key('Enter', { ctrlKey: true });
    expect(p.answers).toEqual(['yes']);
  });
});

describe('a card sends one answer', () => {
  it('for a double click', async () => {
    const p = await page(approval());
    const run = p.button(RUN);
    // Both clicks land before React has drawn the first answer, as a fast double click can.
    await act(async () => {
      run.dispatchEvent(new FakeEvent('click'));
      run.dispatchEvent(new FakeEvent('click'));
    });
    await p.click(run);
    expect(p.answers).toEqual(['yes']);
  });

  it('for a click on Allow once then a quick one on No, and for the window’s keys during the fold', async () => {
    const p = await page(approval());
    const dont = p.button(DONT);
    await p.click(p.button(RUN));
    await p.click(dont);
    expect(p.focused()).toBe(p.composer);
    await p.key('Escape');
    await p.key('Enter', { ctrlKey: true });
    expect(p.answers).toEqual(['yes']);
  });

  it('for a More item and then a key, a second item or a button', async () => {
    const p = await page(approval());
    await p.click(p.item(PROJECT));
    await p.key('Enter', { ctrlKey: true });
    await p.key('Escape');
    await p.click(p.item(PROJECT));
    await p.click(p.button(ALWAYS));
    expect(p.answers).toEqual(['project']);
  });

  it('for Always allow, then a double press', async () => {
    const p = await page(approval());
    await p.click(p.button(ALWAYS));
    await p.click(p.button(ALWAYS));
    await p.key('Enter', { ctrlKey: true });
    expect(p.answers).toEqual(['always']);
  });

  it('asks again when the answer did not reach the engine', async () => {
    let reached = false;
    const p = await page(approval(), { send: async () => reached });
    await p.click(p.button(RUN));
    // The conversation shows the error; the card offers its buttons again, with nothing folding.
    expect(p.folding()).toBeNull();
    expect(p.actions()).toHaveLength(1);
    reached = true;
    await p.click(p.button(DONT));
    await p.click(p.button(RUN));
    expect(p.answers).toEqual(['yes', 'no']);
    // A sender that fails outright counts as one that did not get there.
    const failed = await page(approval(), { send: () => Promise.reject(new Error('The connection closed.')) });
    await failed.click(failed.button(RUN));
    expect(failed.folding()).toBeNull();
    await failed.click(failed.button(DONT));
    expect(failed.answers).toEqual(['yes', 'no']);
  });
});

describe('the window’s keys', () => {
  it('decline once on Escape with the focus on one of the card’s buttons', async () => {
    const p = await page(approval());
    await p.focus(p.button(RUN));
    const e = await p.key('Escape');
    await p.key('Escape');
    expect(e.defaultPrevented).toBe(true);
    expect(p.answers).toEqual(['no']);
  });

  it('allow once on Ctrl or Cmd+Enter, even with the focus on No', async () => {
    for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
      const p = await page(approval());
      await p.focus(p.button(DONT));
      const e = await p.key('Enter', mods);
      // Taken in the capture phase, the key never reaches the focused button as well.
      expect(e.stopped).toBe(true);
      expect(p.answers).toEqual(['yes']);
    }
  });

  it('leave Escape in an open menu to the menu: it closes it and declines nothing; a second, on Allow once, declines once', async () => {
    const p = await page(approval());
    await p.focus(p.item(PROJECT));
    const inMenu = await p.key('Escape');
    expect(inMenu.defaultPrevented).toBe(false);
    expect(inMenu.stopped).toBe(false);
    expect(p.answers).toEqual([]);
    expect(p.actions()).toHaveLength(1);
    // The menu closed, the focus goes back to its button: there Escape is the card's.
    await p.focus(p.button(RUN));
    await p.key('Escape');
    await p.key('Escape');
    expect(p.answers).toEqual(['no']);
  });

  it('leave Escape to whatever is open over the page, with the focus left in the message box, and decline on the next', async () => {
    // Opened with the pointer, More leaves the focus in the message box: Escape there declined the edit.
    const open: [name: string, tag: string, attrs: Record<string, string>][] = [
      ['a menu, the model picker or a tooltip', 'div', { popover: 'auto', popoverOpen: '' }],
      ['a dialog element', 'dialog', { open: '' }],
      ['a command’s question', 'div', { role: 'dialog' }],
    ];
    for (const [name, tag, attrs] of open) {
      const p = await page(approval());
      const layer = win.document.createElement(tag);
      for (const [key, value] of Object.entries(attrs)) layer.setAttribute(key, value);
      win.document.body.appendChild(layer);
      const first = await p.key('Escape');
      expect(first.defaultPrevented, name).toBe(false);
      expect(p.answers, name).toEqual([]);
      win.document.body.removeChild(layer);
      await p.key('Escape');
      expect(p.answers, name).toEqual(['no']);
    }
  });

  it('decline on Escape past what is only shut, or fading out', async () => {
    const shut: [name: string, tag: string, attrs: Record<string, string>][] = [
      ['a shut popover', 'div', { popover: 'auto', role: 'dialog' }],
      ['a shut dialog element', 'dialog', { role: 'dialog' }],
      ['the copy a popover fades out as', 'div', { popover: 'manual', popoverOpen: '', inert: '', role: 'dialog' }],
    ];
    for (const [name, tag, attrs] of shut) {
      const p = await page(approval());
      const layer = win.document.createElement(tag);
      for (const [key, value] of Object.entries(attrs)) layer.setAttribute(key, value);
      const inside = win.document.createElement('div');
      inside.setAttribute('role', 'dialog');
      layer.appendChild(inside);
      win.document.body.appendChild(layer);
      await p.key('Escape');
      win.document.body.removeChild(layer);
      expect(p.answers, name).toEqual(['no']);
    }
  });

  it('still allow once on Ctrl+Enter with a menu open, and ignore an Escape that only repeats while held', async () => {
    const p = await page(approval());
    const layer = win.document.createElement('div');
    layer.setAttribute('popoverOpen', '');
    win.document.body.appendChild(layer);
    await p.key('Enter', { ctrlKey: true });
    win.document.body.removeChild(layer);
    expect(p.answers).toEqual(['yes']);
    const held = await page(approval());
    const e = new FakeEvent('keydown', { key: 'Escape' });
    Object.assign(e, { repeat: true });
    await act(async () => void held.composer.dispatchEvent(e));
    expect(held.answers).toEqual([]);
  });

  it('keep a second Ctrl or Cmd+Enter once this card has sent its answer, and leave Escape alone, until it is lost', async () => {
    const link = pending();
    const p = await page(approval(), { send: link.send });
    await p.click(p.button(RUN));
    // The engine's frame has not come yet. Passed on, the key would send the draft in the message box, and the app's
    // menu, whose Allow Once is the same key, would allow another approval that waits.
    for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
      const e = await p.key('Enter', mods);
      expect(e.defaultPrevented).toBe(true);
      expect(e.stopped).toBe(true);
    }
    const passed = await p.key('Escape');
    expect(passed.defaultPrevented).toBe(false);
    expect(passed.stopped).toBe(false);
    expect(p.answers).toEqual(['yes']);
    // Lost, the card asks again, and owns its keys again.
    await link.drop();
    const declined = await p.key('Escape');
    expect(declined.defaultPrevented).toBe(true);
    expect(p.answers).toEqual(['yes', 'no']);
  });

  it('leave Ctrl+Enter and Escape alone in a card that does not own them; its buttons still answer', async () => {
    const p = await page(approval(), { autoFocus: false });
    await p.focus(p.button(RUN));
    await p.key('Enter', { ctrlKey: true });
    await p.key('Escape');
    expect(p.answers).toEqual([]);
    await p.click(p.button(RUN));
    expect(p.answers).toEqual(['yes']);
  });
});

describe('answers that need words', () => {
  it('never allow on Ctrl or Cmd+Enter while the Edit or the note form is open; with none open, it allows once', async () => {
    for (const label of [EDIT, NOTE]) {
      const p = await page(approval());
      await p.click(p.choice(label));
      const field = p.field();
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
        for (const mods of [{ metaKey: true }, { ctrlKey: true }]) {
          const e = await p.key('Enter', mods);
          expect(e.defaultPrevented, label).toBe(true);
          // Nor the message box, which would send the draft in it.
          expect(e.stopped, label).toBe(true);
        }
      }
      // Back to the buttons, Ctrl+Enter allows once again.
      await p.click(p.button('Back'));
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
    await older.click(older.button(EDIT));
    const field = older.field();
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

  it('put the focus in the box the owner opened to type in, for the Edit form and for the note', async () => {
    for (const label of [EDIT, NOTE]) {
      const p = await page(approval());
      expect(p.focused(), label).toBe(p.composer);
      await p.click(p.choice(label));
      // Compared by identity: a mismatch would print both nodes, fibers and all.
      expect(p.field(), label).not.toBeNull();
      expect(p.focused() === p.field(), label).toBe(true);
    }
  });

  it('open the Edit form at the end of the command, in view when it is longer than the box, as the terminal does', async () => {
    const command = `git log --oneline ${'path/to/file.ts '.repeat(40)}`.trim();
    const p = await page(approval({ command, preview: command }));
    // The page here lays nothing out, so the box is told how tall its text is.
    Object.defineProperty(FakeNode.prototype, 'scrollHeight', { value: 180, configurable: true });
    try {
      // Opened again after Back too.
      for (let opened = 0; opened < 2; opened++) {
        await p.click(p.button(EDIT));
        const { value, selectionStart, selectionEnd, scrollTop } = p.field() as unknown as HTMLTextAreaElement;
        expect({ value, selectionStart, selectionEnd, scrollTop }).toEqual({
          value: command,
          selectionStart: command.length,
          selectionEnd: command.length,
          scrollTop: 180,
        });
        await p.click(p.button('Back'));
      }
    } finally {
      Reflect.deleteProperty(FakeNode.prototype, 'scrollHeight');
    }
  });

  it('open the Edit form without answering or folding, and send once when it is submitted', async () => {
    const p = await page(approval());
    await p.click(p.button(EDIT));
    expect(p.answers).toEqual([]);
    expect(p.folding()).toBeNull();
    const form = p.form();
    expect(p.field()).not.toBeNull();
    expect(p.actions()).toHaveLength(0);
    if (!form) throw new Error('no form');
    await p.fire(form, 'submit');
    await p.fire(form, 'submit');
    expect(p.answers).toEqual([{ edit: { command: 'rm -rf build' } }]);
  });

  it('say which characters an edited command holds or has lost, and send it as it stands in the form', async () => {
    const command = 'echo a\recho b\u00a0';
    const p = await page(approval({ command, preview: command }));
    await p.click(p.button(EDIT));
    const [field, form] = [p.field(), p.form()];
    if (!field || !form) throw new Error('no form');
    const note = () => p.container.querySelector('.approval-unseen')?.textContent;
    expect(note()).toBe('This command holds characters that don’t show: \\u000d, \\u00a0');
    // A text box gives a carriage return back as a line break.
    await p.type(field, 'echo a\necho b\u00a0');
    expect(note()).toContain('This command holds characters that don’t show: \\u00a0');
    expect(note()).toContain('Characters that don’t show were taken out: \\u000d');
    await p.fire(form, 'submit');
    expect(p.answers).toEqual([{ edit: { command: 'echo a\necho b\u00a0' } }]);
  });

  it('open a form with a held Enter without typing its repeats there, and take a new Enter as a line', async () => {
    for (const label of [EDIT, NOTE]) {
      const p = await page(approval());
      await p.click(p.choice(label));
      const field = p.field();
      if (!field) throw new Error(`no form for ${label}`);
      const enter = async (repeat: boolean) =>
        (await p.fire(field, 'keydown', { key: 'Enter', repeat })).defaultPrevented;
      expect([await enter(true), await enter(true)], label).toEqual([true, true]);
      expect([await enter(false), await enter(true)], label).toEqual([false, false]);
    }
  });

  it('bring the form back, words kept, when its answer is lost, and send nothing again by themselves', async () => {
    const cases = [
      { label: EDIT, words: 'rm -rf build/cache', sent: { edit: { command: 'rm -rf build/cache' } } },
      { label: NOTE, words: 'Use the trash', sent: { feedback: 'Use the trash' } },
    ];
    for (const { label, words, sent } of cases) {
      const link = pending();
      const p = await page(approval(), { send: link.send });
      await p.click(p.choice(label));
      const field = p.field();
      const form = p.form();
      if (!field || !form) throw new Error(`no form for ${label}`);
      await p.type(field, words);
      await p.fire(form, 'submit');
      expect(p.answers, label).toEqual([sent]);
      expect(p.folding()?.getAttribute('data-folding'), label).toBe('form');
      await link.drop();
      // The form is back and live, with the owner's words in it; nothing was sent again.
      expect(p.folding(), label).toBeNull();
      expect(p.field()?.value, label).toBe(words);
      expect(p.answered(), label).toBeUndefined();
      expect(p.answers, label).toEqual([sent]);
      // The owner sends it again.
      await p.fire(form, 'submit');
      expect(p.answers, label).toEqual([sent, sent]);
    }
  });

  it('open the note form from the More menu, and Back returns to the buttons with nothing sent', async () => {
    const p = await page(approval());
    await p.click(p.item(NOTE));
    expect(p.answers).toEqual([]);
    expect(p.folding()).toBeNull();
    await p.click(p.button('Back'));
    expect(p.actions()).toHaveLength(1);
    await p.click(p.button(DONT));
    expect(p.answers).toEqual(['no']);
  });
});

describe('an answer given here', () => {
  it('folds the buttons away at once, then shows the answered line', async () => {
    const p = await page(approval());
    await p.click(p.button(DONT));
    expect(p.answers).toEqual(['no']);
    // No blink first: the fold starts at once, and the buttons take no more presses.
    expect(p.container.querySelector('[data-given]')).toBeNull();
    expect(p.folding()?.getAttribute('data-folding')).toBe('actions');
    expect(p.folding()?.hasAttribute('inert')).toBe(true);
    expect(p.answered()).toBeUndefined();
    // The engine's answer arrives mid-fold: the fold still plays out.
    await p.render(approval({ answer: 'no' }));
    expect(p.folding()).not.toBeNull();
    // An animation inside the fold ending is not the fold ending.
    await p.fire(p.button(RUN), 'animationend');
    expect(p.answered()).toBeUndefined();
    const folding = p.folding();
    if (!folding) throw new Error('not folding');
    await p.fire(folding, 'animationend');
    expect(p.folding()).toBeNull();
    expect(p.actions()).toHaveLength(0);
    expect(p.answered()).toBe('✗ Declined');
  });

  it('takes a fold cut short (Reduce Motion turned on mid-fold) as one that ended', async () => {
    const p = await page(approval());
    await p.click(p.button(DONT));
    await p.render(approval({ answer: 'no' }));
    await p.fire(p.button(RUN), 'animationcancel');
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
    await p.click(p.button(RUN));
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

  it('brings the buttons back, live, when the answer is lost after the fold has shut', async () => {
    const link = pending();
    const p = await page(approval(), { send: link.send });
    await p.click(p.button(RUN));
    const folding = p.folding();
    if (!folding) throw new Error('not folding');
    await p.fire(folding, 'animationend');
    await link.drop();
    expect(p.folding()).toBeNull();
    expect(p.container.querySelector('[inert]')).toBeNull();
    expect(p.answered()).toBeUndefined();
    expect(p.actions()).toHaveLength(1);
    await p.click(p.button(DONT));
    expect(p.answers).toEqual(['yes', 'no']);
  });

  it('under Reduce Motion, holds the buttons until the engine has the answer, then shows it at once', async () => {
    win.matching.add(REDUCE_MOTION);
    const p = await page(approval());
    await p.click(p.button(ALWAYS));
    expect(p.answered()).toBeUndefined();
    expect(p.folding()?.hasAttribute('inert')).toBe(true);
    await p.render(approval({ answer: 'always' }));
    expect(p.folding()).toBeNull();
    expect(p.answered()).toBe('✓ Allowed for this session');
  });

  it('answered elsewhere, shows the answer at once', async () => {
    const p = await page(approval());
    await p.render(approval({ answer: 'yes' }));
    expect(p.folding()).toBeNull();
    expect(p.answered()).toBe('✓ Allowed');
  });
});
