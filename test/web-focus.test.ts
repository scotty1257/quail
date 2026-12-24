import { createElement, Fragment, type ReactNode, useRef, useState } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakePage } from './mounted-page';

/* The focus handed on by a part of the page that goes away (web/src/focus.ts), on parts made for these tests. */

const page = fakePage();
let focus: typeof import('../web/src/focus');
let ErrorLine: typeof import('../web/src/views/page').ErrorLine;
beforeAll(async () => {
  ({ ErrorLine } = await import('../web/src/views/page'));
  focus = await import('../web/src/focus');
  focus.keepHeldEnter(page.win as never);
});
afterEach(async () => {
  page.win.matching.delete('(pointer: coarse)');
  await page.close();
});
afterAll(() => vi.unstubAllGlobals());

const button = (name: string) => createElement('button', { key: name, type: 'button' }, name);
const field = (name: string, autoFocus = false) =>
  createElement('input', { key: name, 'aria-label': name, autoFocus, readOnly: true });

/** A part with a button in it that hands its focus to the control named `next`. */
function Part({ next, gone, inside = 'Inside' }: { next: string; gone?: boolean; inside?: string }): ReactNode {
  const part = useRef<HTMLDivElement>(null);
  focus.useFocusAfter(part, () => page.controls(next)[0] as never, gone);
  return createElement('div', { ref: part, inert: gone }, button(inside));
}

const show = (...parts: ReactNode[]) => page.show(createElement(Fragment, null, ...parts));
const part = (props: Parameters<typeof Part>[0]) => createElement(Part, { key: 'part', ...props });

describe('an Enter held down', () => {
  /** Whether a press of Enter where the focus is, or a repeat of one held down, does what the key does there. */
  const acts = async (repeat = false) => !(await page.key('Enter', repeat)).defaultPrevented;

  it('goes on in the control it was pressed on, and does nothing in the one that takes the focus', async () => {
    await show(part({ next: 'Next' }), field('Next'));
    page.controls('Inside')[0].focus();
    expect([await acts(), await acts(true)]).toEqual([true, true]);
    await show(null, field('Next'));
    expect(page.focused()).toBe('Next');
    expect([await acts(true), await acts(true)]).toEqual([false, false]);
    expect((await page.key('x', true)).defaultPrevented).toBe(false);
    // Pressed again, it is the field's own.
    expect([await acts(), await acts(true)]).toEqual([true, true]);
  });

  it('does not reach a handler that acts on Enter itself, as the model picker does', async () => {
    const picked = vi.fn();
    const list = createElement('input', {
      key: 'Filter',
      'aria-label': 'Filter',
      readOnly: true,
      onKeyDown: (e: { key: string }) => e.key === 'Enter' && picked(),
    });
    await show(part({ next: 'Filter' }), list);
    page.controls('Inside')[0].focus();
    await page.key('Enter');
    await show(null, list);
    expect(page.focused()).toBe('Filter');
    await page.key('Enter', true);
    expect(picked).not.toHaveBeenCalled();
    await page.key('Enter');
    expect(picked).toHaveBeenCalledOnce();
  });

  it('on Dismiss sends nothing from the field that takes the focus', async () => {
    const line = (text?: string) =>
      createElement(ErrorLine, {
        key: 'line',
        text,
        onDismiss: () => {},
        next: () => page.controls('Name')[0] as never,
      });
    await show(line('That name is taken.'), field('Name'));
    page.controls('Dismiss')[0].focus();
    expect(await acts()).toBe(true);
    await show(line(), field('Name'));
    expect(page.focused()).toBe('Name');
    expect(await acts(true)).toBe(false);
  });
});

describe('a part that goes away', () => {
  it('hands on the focus it held', async () => {
    await show(part({ next: 'Next' }), button('Next'));
    page.controls('Inside')[0].focus();
    await show(null, button('Next'));
    expect(page.focused()).toBe('Next');
  });

  it('leaves the focus where it is when it did not hold it', async () => {
    await show(part({ next: 'Next' }), button('Next'), button('Elsewhere'));
    page.controls('Elsewhere')[0].focus();
    await show(null, button('Next'), button('Elsewhere'));
    expect(page.focused()).toBe('Elsewhere');
    page.win.document.activeElement?.blur();
    await show(part({ next: 'Next' }), button('Next'), button('Elsewhere'));
    await show(null, button('Next'), button('Elsewhere'));
    expect(page.focused()).toBe('nothing');
  });

  it('leaves it to a field that took it in its place', async () => {
    await show(part({ next: 'Next' }), button('Next'));
    page.controls('Inside')[0].focus();
    await show(null, button('Next'), field('Form', true));
    expect(page.focused()).toBe('Form');
  });

  it('hands it on as it turns unusable, once, though its button is still drawn', async () => {
    await show(part({ next: 'Next' }), button('Next'), button('Elsewhere'));
    page.controls('Inside')[0].focus();
    await show(part({ next: 'Next', gone: true }), button('Next'), button('Elsewhere'));
    expect(page.focused()).toBe('Next');
    page.controls('Elsewhere')[0].focus();
    await show(null, button('Next'), button('Elsewhere'));
    expect(page.focused()).toBe('Elsewhere');
  });

  it('passes a text field over on a touch screen, where the keyboard would rise, but not a button', async () => {
    page.win.matching.add('(pointer: coarse)');
    await show(part({ next: 'Words' }), field('Words'), button('Next'));
    page.controls('Inside')[0].focus();
    await show(null, field('Words'), button('Next'));
    expect(page.focused()).toBe('nothing');
    await show(part({ next: 'Next' }), field('Words'), button('Next'));
    page.controls('Inside')[0].focus();
    await show(null, field('Words'), button('Next'));
    expect(page.focused()).toBe('Next');
  });
});

/** A row with a button, or an empty one, as a row being edited is. */
function Row({ name, bare }: { name: string; bare?: boolean }): ReactNode {
  const row = useRef<HTMLLIElement>(null);
  focus.useFocusAfterRow(row, () => page.controls('Add')[0] as never);
  return createElement('li', { ref: row, 'data-row': 'test' }, bare ? name : button(name));
}

describe('a row that is removed', () => {
  const rows = (names: string[], bare: string[] = []) =>
    show(button('Add'), ...names.map((name) => createElement(Row, { key: name, name, bare: bare.includes(name) })));

  it('hands the focus to the next row, else the one before, else to what is left', async () => {
    await rows(['One', 'Two', 'Three']);
    page.controls('Two')[0].focus();
    await rows(['One', 'Three']);
    expect(page.focused()).toBe('Three');
    await rows(['One']);
    expect(page.focused()).toBe('One');
    await rows([]);
    expect(page.focused()).toBe('Add');
  });

  it('passes over a row with nothing to press, and rows removed with it', async () => {
    await rows(['One', 'Two', 'Three', 'Four'], ['Three']);
    page.controls('Two')[0].focus();
    await rows(['One', 'Three', 'Four'], ['Three']);
    expect(page.focused()).toBe('Four');
    page.controls('One')[0].focus();
    await rows(['Four']);
    expect(page.focused()).toBe('Four');
  });
});

it('neighbours are the rows after, then back up', () => {
  expect(focus.neighbours(2, [0, 1, 2, 3, 4])).toEqual([3, 4, 1, 0]);
  expect(focus.neighbours(9, [0, 1])).toEqual([0, 1]);
});

/** An error line over a conversation's message box, as Conversation and Home draw them. */
function Line(): ReactNode {
  const [text, setText] = useState<string | undefined>('It broke');
  const box = createElement('textarea', { className: 'composer-text', 'aria-label': 'Message', readOnly: true });
  return createElement(
    Fragment,
    null,
    createElement(ErrorLine, { text, onDismiss: () => setText(undefined) }),
    button('Elsewhere'),
    box,
  );
}

describe('Dismiss on an error line', () => {
  it('gives the focus to the message box', async () => {
    await show(createElement(Line, { key: 'line' }));
    await page.press('Dismiss');
    expect(page.text()).not.toContain('It broke');
    expect(page.focused()).toBe('Message');
  });

  it('leaves it where it is when the line goes away by itself', async () => {
    const line = (text?: string) => createElement(ErrorLine, { key: 'line', text, onDismiss() {} });
    await show(line('It broke'), button('Elsewhere'));
    page.controls('Elsewhere')[0].focus();
    await show(line(), button('Elsewhere'));
    expect(page.focused()).toBe('Elsewhere');
  });
});
