import { createElement, useState } from 'react';
import { afterAll, afterEach, beforeAll, vi } from 'vitest';
import type { MoneyRoute } from '../web/src/router';
import type { Request } from '../web/src/views/page';
import { FakeEvent } from './fake-dom';
import { fullReply, MONTH } from './money-page-fixture';
import { fakePage } from './mounted-page';

/*
 * The Money page on a fake document, for the tests that use it as its owner does: an engine that answers with made-up
 * figures and records what it was asked, the page on a route it follows, and typing and choosing in its forms.
 */

/**
 * In place of Astryx's Selector, whose list opens in the browser's top layer, which the fake document has none of: a
 * button with its options. A test file mocks the module with it, since vi.mock works for the file it is in.
 */
export const selectorMock = {
  Selector: (p: {
    label: string;
    value?: string;
    placeholder?: string;
    isDisabled?: boolean;
    options: { value: string; label: string }[];
    onChange: (to: string) => void;
  }) =>
    createElement(
      'div',
      null,
      createElement(
        'button',
        { type: 'button', 'aria-label': p.label, 'aria-disabled': p.isDisabled },
        p.options.find((o) => o.value === p.value)?.label ?? p.placeholder,
      ),
      p.options.map((o) =>
        createElement('div', { key: o.value, role: 'option', onClick: () => p.onChange(o.value) }, o.label),
      ),
    ),
};

export type Params = Record<string, unknown>;
export type Answers = Record<string, (params: Params) => unknown>;

/** An engine that answers by method name and records every call; an answer that throws is the engine refusing. */
export function engine(answers: Answers = {}) {
  const calls: [string, Params][] = [];
  const all: Answers = {
    'money.overview': (p) => fullReply((p.month as string) ?? MONTH),
    'money.layout': ({ layout }) => ({ layout }),
    ...answers,
  };
  const request = (async (method: string, params: Params) => {
    calls.push([method, params]);
    return all[method](params);
  }) as unknown as Request;
  return { request, calls, asked: (method: string) => calls.filter(([m]) => m === method).map(([, p]) => p) };
}

/** Noon of the fixture's today, on this machine's clock. */
export const NOW = new Date(2026, 11, 22, 12).getTime();

type MoneyPage = typeof import('../web/src/views/Money').MoneyPage;

/** The page on a route of its own, which it follows as the app does. */
function Followed(p: { Page: MoneyPage; request: Request; route: MoneyRoute; went: MoneyRoute[]; now: () => number }) {
  const [at, setAt] = useState(p.route);
  const goTo = (next: MoneyRoute) => {
    p.went.push(next);
    setAt(next);
  };
  return createElement(p.Page, { request: p.request, route: at, onGo: goTo, onReplace: goTo, now: p.now });
}

/** Installs the fake page and the hooks that load the Money page and clear up. Call it once, at the top of a file. */
export function moneyPage() {
  const page = fakePage();
  let Page: MoneyPage;
  beforeAll(async () => {
    // Astryx's tabs read the styles around them to scroll the chosen one into view.
    vi.stubGlobal('getComputedStyle', () => ({}));
    ({ MoneyPage: Page } = await import('../web/src/views/Money'));
  });
  afterEach(() => page.close());
  afterAll(() => vi.unstubAllGlobals());

  /** The fields with this name: a button can have it too. */
  const fields = (name: string) => page.controls(name).filter((c) => c.localName === 'input');

  return {
    page,
    fields,
    /** Opens the page and says where it went. */
    async open(request: Request, route: MoneyRoute = { page: 'money' }, now = () => NOW) {
      const went: MoneyRoute[] = [];
      await page.show(createElement(Followed, { Page, request, route, went, now }));
      return { went };
    },
    /** What a screen reader is told. */
    said: () =>
      page.win.document
        .querySelectorAll('[role="status"], [role="alert"]')
        .map((n) => n.textContent)
        .join(' '),
    /** Types into the field with this name. */
    async type(name: string, value: string) {
      const [field] = fields(name);
      field.focus();
      Object.assign(field, { value });
      field.dispatchEvent(new FakeEvent('input'));
      await page.key('Shift');
    },
    /** What the field with this name holds. */
    typed: (name: string) => (fields(name)[0] as unknown as { value?: string }).value,
    /** Presses the button that sends its form: the fake document sends none for a click. */
    async send(name: string) {
      page.controls(name)[0].focus();
      await page.submit();
    },
    /** Opens the list with this name (the `nth`, from 0) and takes one of its options. */
    async choose(list: string, option: string, nth = 0) {
      const box = page.controls(list)[nth]?.parentNode;
      const found = box?.querySelectorAll('[role="option"]').find((o) => o.textContent.includes(option));
      if (!found) throw new Error(`no option ${option}`);
      found.dispatchEvent(new FakeEvent('click'));
      await page.key('Shift');
    },
    /** Ticks or clears the box, or picks the radio button, with this name. */
    async tick(name: string, checked = true) {
      const [box] = fields(name);
      if (!box) throw new Error(`no box ${name}`);
      box.focus();
      Object.assign(box, { checked });
      box.dispatchEvent(new FakeEvent('click'));
      await page.key('Shift');
    },
  };
}
