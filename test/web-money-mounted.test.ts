import { createElement, useState } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LAYOUT, type WidgetId, type WidgetPlace } from '../src/money/types';
import { WIDGET_NAMES } from '../web/src/money';
import type { MoneyRoute } from '../web/src/router';
import * as widths from '../web/src/usewidth';
import type { Request } from '../web/src/views/page';
import { FakeEvent, type FakeNode } from './fake-dom';
import { DATA, emptyReply, firstReply, fullReply, MONTH, type MoneyReply, replyFor, TODAY } from './money-page-fixture';
import { fakePage } from './mounted-page';

/*
 * The Money page as its owner uses it, on a fake document and an engine that answers with made-up figures: the empty
 * page, each widget from a full and from a first month, another month, tables, edit mode and the accounts.
 */

vi.mock('../web/src/usewidth', { spy: true });

/** Astryx's list opens in the browser's top layer, which the fake document has none of: a button with its options. */
vi.mock('@astryxdesign/core/Selector', () => ({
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
}));

const page = fakePage();
let views: typeof import('../web/src/views/Money');
beforeAll(async () => {
  // Astryx's tabs read the styles around them to scroll the chosen one into view.
  vi.stubGlobal('getComputedStyle', () => ({}));
  views = await import('../web/src/views/Money');
});
afterEach(() => page.close());
afterAll(() => vi.unstubAllGlobals());

type Params = Record<string, unknown>;
type Answers = Record<string, (params: Params) => unknown>;

/** An engine that answers by method name and records every call; an answer that throws is the engine refusing. */
function engine(answers: Answers = {}) {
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
const NOW = new Date(2026, 11, 22, 12).getTime();

/** The page on a route of its own, which it follows as the app does. */
function Followed({
  request,
  route,
  went,
  now,
}: {
  request: Request;
  route: MoneyRoute;
  went: MoneyRoute[];
  now: () => number;
}) {
  const [at, setAt] = useState(route);
  const goTo = (next: MoneyRoute) => {
    went.push(next);
    setAt(next);
  };
  return createElement(views.MoneyPage, { request, route: at, onGo: goTo, onReplace: goTo, now });
}

/** Opens the page and says where it went. */
async function open(request: Request, route: MoneyRoute = { page: 'money' }, now = () => NOW) {
  const went: MoneyRoute[] = [];
  await page.show(createElement(Followed, { request, route, went, now }));
  return { went };
}

const widget = (id: WidgetId): FakeNode => {
  const node = page.win.document.querySelector(`[data-widget="${id}"]`);
  if (!node) throw new Error(`no widget ${id}`);
  return node;
};
const order = () => page.win.document.querySelectorAll('[data-widget]').map((w) => w.getAttribute('data-widget'));
const said = () =>
  page.win.document
    .querySelectorAll('[role="status"], [role="alert"]')
    .map((n) => n.textContent)
    .join(' ');

describe('the empty page', () => {
  it('asks for a statement, or an account by hand', async () => {
    const { request, asked } = engine({
      'money.overview': emptyReply,
      'money.account.save': (p) => ({ account: { id: 1, ...p } }),
    });
    await open(request);
    expect(page.text()).toContain('Drop a bank statement here');
    for (const name of ['Edit widgets', 'Import a statement', 'Budgets']) expect(page.controls(name)).toHaveLength(0);
    await page.press('Choose a file');
    expect(said()).toContain('statement');
    await page.press('Add an account by hand');
    for (const field of ['Name', 'Currency', 'Balance (optional)']) expect(page.controls(field), field).toHaveLength(1);
    await type('Name', 'Everyday');
    await page.submit();
    expect(asked('money.account.save')).toEqual([]);
    expect(said()).toContain('Choose a currency');
    await choose('Currency', 'USD, US Dollar');
    await page.submit();
    expect(asked('money.account.save')).toEqual([{ name: 'Everyday', kind: 'checking', currency: 'USD' }]);
    expect(asked('money.balance')).toEqual([]);
    expect(asked('money.overview')).toHaveLength(2);
  });

  it('stays open when Escape closed a list in it, and closes on the next one', async () => {
    await open(engine({ 'money.overview': emptyReply }).request);
    await page.press('Add an account by hand');
    const list = new FakeEvent('keydown', { key: 'Escape' });
    list.preventDefault();
    page.controls('Name')[0].dispatchEvent(list);
    await page.key('Shift');
    expect(page.controls('Name')).toHaveLength(1);
    await page.key('Escape');
    expect(page.controls('Name')).toHaveLength(0);
    expect(page.focused()).toBe('Add an account by hand');
  });

  it('sends the balance with the account, and the same again after a refusal', async () => {
    let refuse = true;
    const { request, calls } = engine({
      'money.overview': emptyReply,
      'money.account.save': (p) => {
        if (refuse) throw new Error('Your money records are in use. Try again in a moment.');
        return { account: { id: 7, ...p } };
      },
    });
    await open(request);
    await page.press('Add an account by hand');
    await type('Name', 'Visa');
    await choose('Kind', 'Credit card');
    await type('What you owe (optional)', '12.50');
    await choose('Currency', 'USD, US Dollar');
    await page.submit();
    expect(said()).toContain('Your money records are in use.');
    refuse = false;
    await page.submit();
    const sent = { name: 'Visa', kind: 'card', currency: 'USD', balance: { cents: -1250, on: TODAY } };
    expect(calls.filter(([m]) => m !== 'money.overview')).toEqual([
      ['money.account.save', sent],
      ['money.account.save', sent],
    ]);
  });
});

/** The fields with this name: a button can have it too. */
const fields = (name: string) => page.controls(name).filter((c) => c.localName === 'input');

/** Types into the field with this name. */
async function type(name: string, value: string) {
  const [field] = fields(name);
  field.focus();
  Object.assign(field, { value });
  field.dispatchEvent(new FakeEvent('input'));
  await page.key('Shift');
}

/** Opens the list with this name and takes one of its options. */
async function choose(list: string, option: string) {
  const box = page.controls(list)[0]?.parentNode;
  const found = box?.querySelectorAll('[role="option"]').find((o) => o.textContent.includes(option));
  if (!found) throw new Error(`no option ${option}`);
  found.dispatchEvent(new FakeEvent('click'));
  await page.key('Shift');
}

describe('the overview', () => {
  it('draws every widget from a full month', async () => {
    await open(engine().request);
    expect(order()).toEqual(DEFAULT_LAYOUT.map((w) => w.id));
    for (const { id } of DEFAULT_LAYOUT) {
      expect(widget(id).textContent, id).toContain(WIDGET_NAMES[id]);
      expect(widget(id).textContent, id).not.toMatch(/NaN|Infinity|undefined/);
    }
    for (const path of page.win.document.querySelectorAll('path, rect, circle, line'))
      for (const name of ['d', 'x', 'y', 'cx', 'cy', 'width', 'height', 'x1', 'x2', 'y1', 'y2'])
        expect(path.getAttribute(name) ?? '').not.toMatch(/NaN|Infinity|undefined|^-.*(?=height)/);
    expect(widget('budgets').textContent).toContain('£10.00 over');
    expect(widget('upcoming').textContent).toContain('was £14.99');
    expect(widget('investments').textContent).toContain('World index fund');
  });

  it('says in words what a first month can’t show, and draws no figure for it', async () => {
    await open(engine({ 'money.overview': () => firstReply() }).request);
    const words: [WidgetId, RegExp][] = [
      ['networth', /Everyday checking/],
      ['rate', /No income yet this month/],
      ['budgets', /No budgets yet/],
      ['upcoming', /Nothing that repeats/],
      ['unusual', /three (whole )?months/],
      ['investments', /No holdings yet/],
      ['accounts', /Balance not known/],
      ['pace', /spent so far/],
    ];
    for (const [id, text] of words) expect(widget(id).textContent, id).toMatch(text);
    expect(widget('pace').textContent).not.toContain('November');
    const flow = widget('cashflow').querySelector('[role="slider"]')!;
    flow.focus();
    await page.key('Home');
    expect(flow.getAttribute('aria-valuetext')).toBe('January 2026: Not known');
    expect(widget('cashflow').querySelector('.finance-tip')?.textContent).toBe('January 2026Not known');
    expect(widget('in').textContent).not.toMatch(/vs|Same as/);
    expect(page.text()).not.toMatch(/NaN|Infinity|undefined/);
  });

  it('says that nothing is known of a month before the first record, in every widget about it', async () => {
    await open(engine().request, { page: 'money', month: '2025-06' });
    const about = [
      'in',
      'out',
      'left',
      'rate',
      'cashflow',
      'pace',
      'categories',
      'budgets',
      'calendar',
      'merchants',
      'unusual',
    ];
    for (const id of about as WidgetId[]) {
      expect(widget(id).textContent, id).toBe(`${WIDGET_NAMES[id]}Nothing is known of June 2025 yet.`);
      expect(widget(id).querySelectorAll('[role="slider"], .money-table-button'), id).toHaveLength(0);
    }
    // These are about today.
    for (const id of ['networth', 'accounts', 'investments'] as const)
      expect(widget(id).textContent, id).toContain('£');
  });

  it('still asks for a budget in a month nothing is known of', async () => {
    await open(engine({ 'money.overview': (p) => firstReply(p.month as string) }).request, {
      page: 'money',
      month: '2026-05',
    });
    expect(widget('budgets').textContent).toContain('No budgets yet');
  });

  it('says so where a month has nothing in it', async () => {
    const nothing = { ...DATA, transactions: [{ ...DATA.transactions[0], on: '2024-03-01' }], budgets: [] };
    await open(engine({ 'money.overview': () => replyFor(nothing) }).request);
    for (const id of ['cashflow', 'pace', 'categories', 'calendar', 'merchants'] as const)
      expect(widget(id).textContent, id).toMatch(/Nothing (was|came)/);
    expect(widget('out').textContent).toContain('£0');
    expect(page.text()).not.toMatch(/NaN|Infinity|undefined/);
  });

  it('doesn’t call three known months without spending too few', async () => {
    const quiet = { ...DATA, transactions: DATA.transactions.filter((t) => t.on < '2026-08') };
    await open(engine({ 'money.overview': () => replyFor(quiet) }).request);
    expect(widget('unusual').textContent).toContain('Nothing was spent in December or in the three months before.');
  });

  it('names a holding without a price and one whose price is old', async () => {
    const [a, b, c] = DATA.investments!.holdings;
    const holdings = [a, { ...b, cents: undefined, price: undefined }, { ...c, stale: true as const }];
    const reply = replyFor({ ...DATA, investments: { ...DATA.investments!, holdings } });
    await open(engine({ 'money.overview': () => reply }).request);
    expect(widget('investments').textContent).toMatch(/no price for US total market/);
    expect(widget('investments').textContent).toMatch(/old price for Bond fund/);
    expect(widget('networth').textContent).toMatch(/Brokerage/);
    expect(widget('investments').textContent).toContain('leave it out');
  });

  it('says them of several holdings without a price', async () => {
    const [a, ...rest] = DATA.investments!.holdings;
    const holdings = [a, ...rest.map((h) => ({ ...h, cents: undefined, price: undefined }))];
    const reply = replyFor({ ...DATA, investments: { ...DATA.investments!, holdings } });
    await open(engine({ 'money.overview': () => reply }).request);
    expect(widget('investments').textContent).toContain(
      'US total market and Bond fund, so the figures above leave them out',
    );
  });

  it('loads again when the day changes, and never says that no day is known', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let at = NOW;
      const { request, asked } = engine();
      await open(request, { page: 'money' }, () => at);
      at += 86_400_000;
      expect(page.text()).not.toContain('no day on which');
      vi.advanceTimersByTime(60_000);
      await page.key('Shift');
      expect(asked('money.overview')).toHaveLength(2);
      // The fake engine still answers for the day before: every account has a balance, so none is asked for.
      expect(widget('networth').textContent).toContain('the last day it is known for');
      expect(page.text()).not.toContain('no day on which');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the widgets in place, marked busy, until another month is there', async () => {
    let answer = (_: MoneyReply) => {};
    const answers = (p: Params) =>
      p.month ? new Promise<MoneyReply>((resolve) => (answer = resolve)) : fullReply(p.month as string);
    await open(engine({ 'money.overview': answers }).request);
    const grid = () => page.win.document.querySelector('.money-grid')!;
    expect(grid().getAttribute('aria-busy')).not.toBe('true');
    const before = widget('pace');
    await page.press('Earlier month');
    expect(order()).toHaveLength(15);
    // The same one: not taken away and drawn again in between.
    expect(widget('pace') === before).toBe(true);
    expect(grid().getAttribute('aria-busy')).toBe('true');
    answer(fullReply('2026-11'));
    await page.key('Shift');
    expect(grid().getAttribute('aria-busy')).not.toBe('true');
    expect(widget('pace').textContent).toContain('October');
  });

  it('shows no figures under the name of a month that could not be loaded', async () => {
    const answers = (p: Params) => {
      if (p.month) throw new Error('Quail can’t read money.db.');
      return fullReply();
    };
    await open(engine({ 'money.overview': answers }).request);
    await page.press('Earlier month');
    expect(order()).toEqual([]);
    expect(said()).toContain('Quail can’t read money.db.');
    expect(page.controls('Later month')).toHaveLength(1);
  });

  it('asks again for another month, and not for one that has not come', async () => {
    const { request, asked } = engine();
    const { went } = await open(request);
    const [later] = page.controls('Later month');
    expect(later.getAttribute('aria-disabled')).toBe('true');
    await page.press('Earlier month');
    expect(went).toEqual([{ page: 'money', month: '2026-11' }]);
    expect(asked('money.overview')).toEqual([{}, { month: '2026-11' }]);
    expect(page.text()).toContain('November 2026');
    await page.press('Later month');
    expect(went.at(-1)).toEqual({ page: 'money' });
  });

  it('drops the answer for a month that was left', async () => {
    let late = (_: MoneyReply) => {};
    const answers = (p: Params) =>
      p.month === '2026-11' ? new Promise<MoneyReply>((resolve) => (late = resolve)) : fullReply(p.month as string);
    await open(engine({ 'money.overview': answers }).request);
    await page.press('Earlier month');
    await page.press('Earlier month');
    late(fullReply('2026-11'));
    await page.key('Shift');
    expect(page.text()).toContain('October 2026');
    expect(widget('pace').textContent).toContain('September');
  });

  it('shows a chart as a table and back, by a button that names it', async () => {
    await open(engine().request);
    await page.press('Show as table: Cash flow');
    expect(widget('cashflow').querySelectorAll('tr')).toHaveLength(13);
    const [cell] = widget('cashflow').querySelectorAll('th[scope="row"]');
    expect([cell.getAttribute('scope'), cell.textContent]).toEqual(['row', 'January 2026']);
    expect(page.focused()).toBe('Show as chart');
    await page.press('Show as chart: Cash flow');
    expect(widget('cashflow').querySelectorAll('tr')).toHaveLength(0);
  });

  it('gives every chart a name and a readout by keyboard', async () => {
    await open(engine().request);
    const charts = page.win.document.querySelectorAll('[role="slider"]');
    expect(charts.length).toBeGreaterThanOrEqual(11);
    for (const chart of charts) {
      expect(chart.getAttribute('aria-label')).toBeTruthy();
      const before = chart.getAttribute('aria-valuetext');
      expect(before).toBeTruthy();
      chart.focus();
      await page.key('Home');
      expect(chart.getAttribute('aria-valuenow')).toBe('0');
      expect(chart.getAttribute('aria-valuetext')).not.toMatch(/NaN|undefined/);
      expect(chart.querySelectorAll('.finance-tip')).toHaveLength(1);
      await page.key('Escape');
      expect(chart.querySelectorAll('.finance-tip')).toHaveLength(0);
    }
  });

  it('opens the transactions of a category of the month shown', async () => {
    const { went } = await open(engine().request, { page: 'money', month: '2026-11' });
    const [bar] = widget('categories').querySelectorAll('button[data-mark]');
    expect(bar.getAttribute('aria-label')).toMatch(/^Housing, £1,450\.00/);
    await page.press(bar.getAttribute('aria-label') ?? '');
    const at = { page: 'money', tab: 'transactions', category: 'Housing', month: '2026-11' };
    expect(went).toEqual([at]);
    expect(page.text()).toMatch(/Housing/);
  });

  it('shows the engine’s own sentence when it can’t read the records, and tries again', async () => {
    let broken = true;
    let held: Promise<void> | undefined;
    let release = () => {};
    const answer = () => {
      if (broken) throw new Error('Quail can’t read money.db.');
      return held ? held.then(() => fullReply()) : fullReply();
    };
    await open(engine({ 'money.overview': answer }).request);
    expect(said()).toContain('Quail can’t read money.db.');
    expect(said()).not.toMatch(/Couldn't load/);
    broken = false;
    const reply = new Promise<void>((resolve) => (release = resolve));
    held = reply;
    await page.press('Try again');
    expect(page.controls('Trying again…')).toHaveLength(1);
    release();
    await page.key('Shift');
    expect(order()).toHaveLength(15);
    expect(page.focused()).not.toBe('nothing');
  });
});

describe('edit mode', () => {
  it('moves a widget, keeps the focus on it, says so and saves', async () => {
    const { request, asked } = engine();
    await open(request);
    expect(page.controls('Move Money in later')).toHaveLength(0);
    await page.press('Edit widgets');
    await page.press('Move Money in later');
    expect(order().slice(0, 4)).toEqual(['networth', 'out', 'in', 'left']);
    expect(page.focused()).toBe('Move Money in later');
    expect(said()).toContain('Money in is now 3 of 15.');
    expect((asked('money.layout').at(-1)?.layout as WidgetPlace[] | undefined)?.map((w) => w.id)).toEqual(order());
    // At the first place the button that got it there can't be pressed again, so the other one has the focus.
    await page.press('Move Money in earlier');
    await page.press('Move Money in earlier');
    expect(order()[0]).toBe('in');
    expect(page.focused()).toBe('Move Money in later');
  });

  it('resizes, removes and adds back', async () => {
    const { request, asked } = engine();
    await open(request);
    await page.press('Edit widgets');
    const four = widget('pace')
      .querySelectorAll('button')
      .find((b) => b.getAttribute('aria-label') === '4 columns wide');
    four?.focus();
    four?.dispatchEvent(new FakeEvent('click'));
    await page.key('Shift');
    expect(asked('money.layout').at(-1)?.layout).toContainEqual({ id: 'pace', columns: 4 });
    expect(said()).toContain('Spending pace is 4 columns wide.');
    await page.press('Remove Spending pace');
    expect(order()).not.toContain('pace');
    expect(page.focused()).toBe('Add Spending pace');
    await page.press('Add Spending pace');
    expect(order().at(-1)).toBe('pace');
    expect(page.focused()).toMatch(/Spending pace/);
  });

  it('goes back to what is saved when the engine refuses, and says so', async () => {
    const refuse = () => {
      throw new Error('The disk is full.');
    };
    await open(engine({ 'money.layout': refuse }).request);
    await page.press('Edit widgets');
    await page.press('Remove Net worth');
    expect(order()).toEqual(DEFAULT_LAYOUT.map((w) => w.id));
    expect(said()).toContain('The disk is full.');
  });

  it('saves a change made while another is on its way after it', async () => {
    const answers: ((ok: boolean) => void)[] = [];
    const { request, asked } = engine({
      'money.layout': ({ layout }) =>
        new Promise((resolve, reject) =>
          answers.push((ok) => (ok ? resolve({ layout }) : reject(new Error('The disk is full.')))),
        ),
    });
    await open(request);
    await page.press('Edit widgets');
    await page.press('Remove Net worth');
    await page.press('Remove Money in');
    await page.press('Remove Money out');
    expect(asked('money.layout')).toHaveLength(1);
    answers[0](true);
    await page.key('Shift');
    // The two that waited go as one, since a layout is whole.
    expect(asked('money.layout')).toHaveLength(2);
    expect((asked('money.layout')[1].layout as WidgetPlace[]).map((w) => w.id)).toEqual(order());
    expect(order()[0]).toBe('left');
    // One that fails takes the one waiting with it, back to the last that was saved.
    await page.press('Remove Left over');
    answers[1](false);
    await page.key('Shift');
    expect(asked('money.layout')).toHaveLength(2);
    expect(order().slice(0, 2)).toEqual(['in', 'out']);
    expect(said()).toContain('The disk is full.');
    // And the next change is saved again.
    await page.press('Remove Money in');
    expect(asked('money.layout')).toHaveLength(3);
  });

  it('offers no widths where there is one column', async () => {
    const width = vi.spyOn(widths, 'useWidth').mockReturnValue(358);
    await open(engine().request);
    await page.press('Edit widgets');
    expect(page.controls('Remove Money in')).toHaveLength(1);
    expect(page.controls('4 columns wide')).toHaveLength(0);
    width.mockRestore();
  });

  it('puts a dragged widget where it is dropped', async () => {
    const { request, asked } = engine();
    await open(request);
    await page.press('Edit widgets');
    const drag = (type: string, id: WidgetId) => {
      const event = new FakeEvent(type);
      Object.assign(event, { dataTransfer: { setData: () => {}, types: [], effectAllowed: '', dropEffect: '' } });
      widget(id).dispatchEvent(event);
      return page.key('Shift');
    };
    await drag('dragstart', 'left');
    await drag('dragover', 'in');
    await drag('drop', 'in');
    expect(order().slice(0, 4)).toEqual(['networth', 'left', 'in', 'out']);
    expect(asked('money.layout')).toHaveLength(1);
  });
});

describe('the accounts', () => {
  it('store what is owed as less than nothing, and ask for the figures again', async () => {
    const { request, asked } = engine({ 'money.balance': () => ({ account: DATA.accounts[2] }) });
    await open(request);
    await page.press('Balance: Credit card');
    expect(page.controls('What you owe')).toHaveLength(1);
    await type('What you owe', 'lots');
    await page.submit();
    expect(asked('money.balance')).toEqual([]);
    expect(widget('accounts').textContent).toContain('Write the amount like 1234.56.');
    await type('What you owe', '700.50');
    await page.submit();
    expect(asked('money.balance')).toEqual([{ accountId: 3, cents: -70050, on: TODAY }]);
    expect(asked('money.overview')).toHaveLength(2);
    expect(page.focused()).toMatch(/^Balance/);
  });

  it('take a new name without asking for a currency again', async () => {
    const { request, asked } = engine({ 'money.account.save': () => ({ account: DATA.accounts[1] }) });
    await open(request);
    await page.press('Edit: Savings');
    expect(page.controls('Currency')).toHaveLength(0);
    await type('Name', 'Rainy day');
    await page.submit();
    expect(asked('money.account.save')).toEqual([{ id: 2, name: 'Rainy day', kind: 'savings' }]);
  });

  it('are removed only after a question that says what goes with one', async () => {
    const { request, asked } = engine({ 'money.account.remove': () => ({ removed: true }) });
    await open(request);
    await page.press('Edit: Savings');
    await page.press('Remove…');
    expect(widget('accounts').textContent).toMatch(/transactions, balances and holdings/);
    expect(asked('money.account.remove')).toEqual([]);
    await page.press('Remove: Savings');
    expect(asked('money.account.remove')).toEqual([{ id: 2 }]);
  });

  it('can be given a balance where net worth is missing it', async () => {
    const { request, asked } = engine({
      'money.overview': () => firstReply(),
      'money.balance': () => ({ account: DATA.accounts[0] }),
    });
    await open(request);
    const [button] = widget('networth').querySelectorAll('button');
    button.focus();
    button.dispatchEvent(new FakeEvent('click'));
    await page.key('Shift');
    await type('Balance', '1,200');
    await page.submit();
    expect(asked('money.balance')).toEqual([{ accountId: 1, cents: 120000, on: TODAY }]);
  });
});

describe('the focus', () => {
  const save = (p: Params) => ({ account: { id: 9, ...p } });

  it('goes back to Add an account after Escape and after Save', async () => {
    await open(engine({ 'money.account.save': save }).request);
    await page.press('Add an account');
    await page.key('Escape');
    expect(page.focused()).toBe('Add an account');
    await page.press('Add an account');
    await type('Name', 'Holiday fund');
    await page.submit();
    expect(page.controls('Name')).toHaveLength(0);
    expect(page.focused()).toBe('Add an account');
  });

  it('goes from the first account’s form to Add an account in the widgets it brings', async () => {
    let isAdded = false;
    const { request } = engine({
      'money.overview': () => (isAdded ? firstReply() : emptyReply()),
      'money.account.save': (p) => {
        isAdded = true;
        return save(p);
      },
    });
    await open(request);
    await page.press('Add an account by hand');
    await type('Name', 'Everyday');
    await choose('Currency', 'USD, US Dollar');
    page.controls('Name')[0].focus();
    await page.submit();
    expect(order()).toHaveLength(15);
    expect(page.focused()).toBe('Add an account');
  });

  it('goes to the next account once one is removed, and with none left to adding one', async () => {
    let accounts = DATA.accounts.slice(0, 2);
    const { request } = engine({
      'money.overview': () =>
        accounts.length ? replyFor({ ...DATA, accounts, investments: undefined, investmentValues: [] }) : emptyReply(),
      'money.account.remove': ({ id }) => {
        accounts = accounts.filter((a) => a.id !== id);
        return { removed: true };
      },
    });
    await open(request);
    await page.press('Edit: Everyday checking');
    await page.press('Remove…');
    await page.press('Remove: Everyday checking');
    expect(page.controls('Edit: Everyday checking')).toHaveLength(0);
    expect(page.win.document.activeElement?.getAttribute('aria-label')).toBe('Balance: Savings');
    await page.press('Edit: Savings');
    await page.press('Remove…');
    await page.press('Remove: Savings');
    expect(page.focused()).toBe('Add an account by hand');
  });

  it('goes back to the balance that was asked for, and stays in Net worth once it is saved', async () => {
    let isSaved = false;
    const { request } = engine({
      'money.overview': () => (isSaved ? fullReply() : firstReply()),
      'money.balance': () => {
        isSaved = true;
        return { account: DATA.accounts[0] };
      },
    });
    await open(request);
    await page.press('Type the balance of Everyday checking');
    expect(page.win.document.activeElement).toBe(page.controls('Balance')[0]);
    await page.key('Escape');
    expect(page.focused()).toBe('Type the balance of Everyday checking');
    await page.press('Type the balance of Everyday checking');
    await type('Balance', '12');
    await page.submit();
    expect(page.win.document.activeElement?.closest('[data-widget]')?.getAttribute('data-widget')).toBe('networth');
  });
});

describe('an account corrected from what you own to what you owe', () => {
  const saved = (p: Params) => ({ account: { ...DATA.accounts[0], ...p } });
  const REMOVED = 'Balances you typed earlier for this account are removed';

  it('asks for the balance again, says what goes, and saves both in one request once it is typed', async () => {
    const { request, calls } = engine({ 'money.account.save': saved });
    await open(request);
    await page.press('Edit: Everyday checking');
    expect(page.controls('What you owe')).toHaveLength(0);
    await choose('Kind', 'Savings');
    expect(fields('Balance')).toHaveLength(0);
    expect(widget('accounts').textContent).not.toContain(REMOVED);
    await choose('Kind', 'Credit card');
    expect(widget('accounts').textContent).toContain(REMOVED);
    const [owed] = page.controls('What you owe');
    expect(owed.getAttribute('value') ?? '').toBe('');
    owed.focus();
    await page.submit();
    expect(calls.filter(([m]) => m !== 'money.overview')).toEqual([]);
    expect(widget('accounts').textContent).toContain('Type what you owe, since it counts the other way now.');
    await type('What you owe', '500');
    await page.submit();
    expect(calls.filter(([m]) => m !== 'money.overview')).toEqual([
      ['money.account.save', { id: 1, name: 'Everyday checking', kind: 'card', balance: { cents: -50000, on: TODAY } }],
    ]);
  });

  it('keeps what was typed when the engine refuses it, and sends nothing after that', async () => {
    const { request, asked } = engine({
      'money.account.save': () => {
        throw new Error('The disk is full.');
      },
    });
    await open(request);
    await page.press('Edit: Credit card');
    await choose('Kind', 'Savings');
    await type('Balance', '10');
    await page.submit();
    expect(widget('accounts').textContent).toContain('The disk is full.');
    expect(asked('money.account.save')).toHaveLength(1);
    expect(fields('Balance')).toHaveLength(1);
  });

  it('needs none where none is known, or where the value is that of its holdings, but takes one', async () => {
    const { request, asked } = engine({ 'money.account.save': saved });
    await open(request);
    await page.press('Edit: Brokerage');
    await choose('Kind', 'Loan');
    // It can have one from before its holdings, which the page isn't told.
    expect(widget('accounts').textContent).toContain(REMOVED);
    expect(page.controls('What you owe (optional)')).toHaveLength(1);
    await page.submit();
    expect(asked('money.account.save')).toEqual([{ id: 4, name: 'Brokerage', kind: 'loan' }]);
    await page.close();
    await open(engine({ 'money.overview': () => firstReply() }).request);
    await page.press('Edit: Everyday checking');
    await choose('Kind', 'Loan');
    expect(page.controls('What you owe (optional)')).toHaveLength(1);
    expect(widget('accounts').textContent).not.toContain(REMOVED);
  });
});

describe('the other tabs', () => {
  it('say one plain sentence, and name the filter they were opened with', async () => {
    const { request, asked } = engine();
    const { went } = await open(request, {
      page: 'money',
      tab: 'transactions',
      category: 'Eating out',
      month: '2026-11',
    });
    expect(page.text()).toContain('Eating out');
    expect(page.text()).toContain('November 2026');
    expect(asked('money.overview')).toHaveLength(0);
    await page.press('Budgets');
    expect(went.at(-1)).toEqual({ page: 'money', tab: 'budgets', month: '2026-11' });
    await page.press('Overview');
    expect(went.at(-1)).toEqual({ page: 'money', month: '2026-11' });
  });
});
