import { Button } from '@astryxdesign/core/Button';
import { type ReactNode, type RefObject, useRef, useState } from 'react';
import { withGlyph } from '../../../src/interaction/financewords';
import { addMonths } from '../../../src/money/dates';
import type { Portfolio, WidgetId } from '../../../src/money/types';
import { countOf } from '../../../src/util/count';
import { useFocusAfter } from '../focus';
import {
  type Change,
  changeOf,
  type DayValue,
  daysLeft,
  dayText,
  isKnown,
  isUnderWay,
  isUnknown,
  joinedOver,
  type MoneyReply,
  money,
  monthName,
  monthTitle,
  NET_WORTH_RANGES,
  type NetWorthRange,
  netWorthPoints,
  paceWords,
  percentText,
  rankedRows,
  roseText,
  type Shown,
  type StatId,
  shownName,
  sparkOf,
  statText,
  tableOf,
  unknownText,
  unusualRows,
  unusualWords,
  weekdayText,
  withoutBalance,
} from '../money';
import type { MoneyRoute } from '../router';
import { FinanceTabs } from './FinanceParts';
import { type AccountDeeds, AccountList, BalanceForm } from './MoneyAccounts';
import {
  BarButtons,
  CashFlowChart,
  HeatMap,
  HoldingsBar,
  Legend,
  Meters,
  NetWorthChart,
  PaceChart,
  RankedBars,
  Spark,
  Summary,
} from './MoneyCharts';

/* What each widget of the Money page holds under its name: a figure, a chart or a list, or why there is none. */

/** What a widget is drawn from. */
export interface WidgetProps {
  o: Shown;
  usual: MoneyReply['usual'];
  range: NetWorthRange;
  onRange: (range: NetWorthRange) => void;
  onGo: (route: MoneyRoute) => void;
  deeds: AccountDeeds;
}

/** Why a widget has nothing to draw. */
function Empty({ children }: { children: ReactNode }): ReactNode {
  return <p className="money-empty">{children}</p>;
}

/** A widget's figure, in the size of a tile. */
function Stat({ children }: { children: ReactNode }): ReactNode {
  return <p className="money-stat">{children}</p>;
}

/** A change with its arrow, in its colour, and what it is against. */
export function ChangeText({ change }: { change: Change }): ReactNode {
  const { tone, text, when, isGood } = change;
  return (
    <p className="money-note">
      {isGood === undefined ? (
        text
      ) : (
        <b className="money-change" data-good={isGood}>
          {withGlyph(tone, text)}
        </b>
      )}{' '}
      {when}
    </p>
  );
}

/** How a value moved over a time, with its share of what it was where that says something. */
export function movedOver(from: number, to: number, currency: string, when: string): Change {
  const moved = to - from;
  if (Math.round(moved / 100) === 0) return { tone: 'flat', text: `No change ${when}`, when: '' };
  const share = from > 0 ? ` (${percentText(Math.abs(moved) / from)})` : '';
  return {
    tone: moved > 0 ? 'up' : 'down',
    text: `${money(Math.abs(moved), currency, { short: true })}${share}`,
    when,
    isGood: moved > 0,
  };
}

/**
 * Opens the form for one missing balance. It goes once that balance is known, and hands the focus to what the Net worth
 * widget has then: the next missing balance, or the line's own controls.
 */
function MissingButton({
  name,
  button,
  onOpen,
}: {
  name: string;
  button?: RefObject<HTMLButtonElement | null>;
  onOpen: () => void;
}): ReactNode {
  const own = useRef<HTMLButtonElement>(null);
  const ref = button ?? own;
  useFocusAfter(ref, () => document.querySelector('[data-widget="networth"]')?.querySelector<HTMLElement>('button'));
  return <Button ref={ref} size="sm" label={`Type the balance of ${name}`} onClick={onOpen} />;
}

/** Why net worth can't be worked out, with a way to type each balance that is missing. Nothing when none is. */
function MissingBalances({ o, deeds }: { o: Shown; deeds: AccountDeeds }): ReactNode {
  const { typed, unpriced } = withoutBalance(o);
  const [asked, setAsked] = useState<number>();
  const [isOpen, setOpen] = useState(false);
  // The button of the account asked for, which is a new one each time the form closes.
  const opener = useRef<HTMLButtonElement>(null);
  const open = isOpen ? typed.find((a) => a.id === asked) : undefined;
  return (
    <>
      {unpriced.length > 0 && (
        <Empty>
          Net worth can’t be worked out while a holding in {unpriced.map((a) => shownName(a.name)).join(' and ')} has no
          price.
        </Empty>
      )}
      {typed.length > 0 && (
        <>
          <Empty>
            Net worth needs the balance of every account. {typed.length === 1 ? 'One is' : `${typed.length} are`}{' '}
            missing.
          </Empty>
          <div className="row-actions">
            {typed
              .filter((a) => a !== open)
              .map((a) => (
                <MissingButton
                  // Another button once it is the one asked for, since its ref is another.
                  key={a.id === asked ? 'asked' : a.id}
                  name={shownName(a.name)}
                  button={a.id === asked ? opener : undefined}
                  onOpen={() => {
                    setAsked(a.id);
                    setOpen(true);
                  }}
                />
              ))}
          </div>
        </>
      )}
      {open && (
        <div className="money-row-form">
          <p className="money-row-name">{shownName(open.name)}</p>
          <BalanceForm
            key={open.id}
            account={open}
            currency={o.currency}
            deeds={deeds}
            opener={opener}
            onClose={() => setOpen(false)}
          />
        </div>
      )}
    </>
  );
}

function NetWorth({ o, range, onRange, deeds }: WidgetProps): ReactNode {
  const points: DayValue[] = netWorthPoints(o.netWorth, range);
  const [first, last] = [points[0], points.at(-1)];
  if (!first || !last) {
    const { typed, unpriced } = withoutBalance(o);
    if (typed.length + unpriced.length > 0) return <MissingBalances o={o} deeds={deeds} />;
    return <Empty>There is no day on which every balance is known.</Empty>;
  }
  // The newest day every account is known may be some days back: the figure is that day's, so it says so.
  const isToday = last.on === o.today;
  const joined = joinedOver(o, points);
  return (
    <>
      <div className="money-hero-row">
        <div>
          <p className="money-hero">{money(last.cents, o.currency, { short: true })}</p>
          {!isToday && <p className="money-note">On {dayText(last.on)}, the last day it is known for</p>}
          {isToday && !isUnderWay(o) && <p className="money-note">Today’s figure, not that of {monthTitle(o.month)}</p>}
          {points.length > 1 && (
            <ChangeText
              change={movedOver(first.cents, last.cents - joined.cents, o.currency, `since ${dayText(first.on)}`)}
            />
          )}
        </div>
        <FinanceTabs label="Range" tabs={NET_WORTH_RANGES} chosen={range} onChoose={onRange} />
      </div>
      {joined.notes.map((note) => (
        <p key={note} className="money-note">
          {note}
        </p>
      ))}
      {points.length > 1 ? (
        <NetWorthChart points={points} known={o.netWorth} range={range} currency={o.currency} />
      ) : (
        <Empty>The line starts once there is a second day to draw.</Empty>
      )}
      {!isToday && <MissingBalances o={o} deeds={deeds} />}
    </>
  );
}

/** What a tile says when it has no figure to compare. */
function rateNote(o: Shown): string {
  if (o.rate) return 'of what came in';
  return isUnderWay(o) ? 'No income yet this month' : `No income in ${monthName(o.month)}`;
}

function Tile({ id, o }: WidgetProps & { id: StatId }): ReactNode {
  const figure = o[id];
  const change = changeOf(id, o);
  const months = sparkOf(id, o);
  return (
    <>
      <Stat>{figure ? statText(id, figure.now, o.currency, true) : <span aria-hidden="true">—</span>}</Stat>
      {change ? <ChangeText change={change} /> : id === 'rate' && <p className="money-note">{rateNote(o)}</p>}
      <Spark id={id} o={o} />
      {months.length > 1 && <p className="money-note">Last {countOf(months.length, 'full month')}</p>}
    </>
  );
}

function CashFlow({ o }: WidgetProps): ReactNode {
  if (o.months.every((m) => m.in === 0 && m.out === 0))
    return <Empty>Nothing came in or went out in these 12 months.</Empty>;
  return (
    <>
      <Legend
        items={[
          { series: 'in', label: 'In' },
          { series: 'out', label: 'Out' },
        ]}
      />
      <CashFlowChart o={o} />
    </>
  );
}

function Pace({ o }: WidgetProps): ReactNode {
  const { now, before } = o.pace;
  if ([...now, ...before].every((cents) => cents === 0))
    return <Empty>Nothing was spent {isUnderWay(o) ? 'this month yet' : `in ${monthName(o.month)}`}.</Empty>;
  const { amount, rest } = paceWords(o);
  return (
    <>
      <p className="money-note">
        {amount && <b className="money-strong">{amount}</b>} {rest}
      </p>
      {before.length > 0 && (
        <Legend
          items={[
            { series: 'now', label: monthTitle(o.month) },
            { series: 'before', label: monthTitle(addMonths(o.month, -1)) },
          ]}
        />
      )}
      <PaceChart o={o} />
    </>
  );
}

/** "Nothing was spent in December." */
const NothingSpent = ({ o }: { o: Shown }) => <Empty>Nothing was spent in {monthName(o.month)}.</Empty>;

/** Opens the transactions of a category in the month shown. */
const openCategory =
  ({ o, onGo }: WidgetProps) =>
  (category: string) =>
    onGo({ page: 'money', tab: 'transactions', category, month: o.month });

function Categories(props: WidgetProps): ReactNode {
  const { o } = props;
  if (o.categories.length === 0) return <NothingSpent o={o} />;
  return <BarButtons label="Spending by category" rows={rankedRows('categories', o)} onOpen={openCategory(props)} />;
}

function Merchants({ o }: WidgetProps): ReactNode {
  if (o.merchants.length === 0) return <NothingSpent o={o} />;
  return <RankedBars label="Spending by merchant" rows={rankedRows('merchants', o)} />;
}

function Budgets({ o, onGo }: WidgetProps): ReactNode {
  if (o.budgets.length === 0)
    return (
      <>
        <Empty>No budgets yet. A budget is the most you want to spend on a category in a month.</Empty>
        <Button size="sm" label="Open Budgets" onClick={() => onGo({ page: 'money', tab: 'budgets' })} />
      </>
    );
  const left = daysLeft(o);
  return (
    <>
      <Meters o={o} />
      {isUnderWay(o) && (
        <p className="money-note">
          {left > 0 ? `${countOf(left, 'day')} left in the month` : 'The last day of the month'}
        </p>
      )}
    </>
  );
}

function Upcoming({ o }: WidgetProps): ReactNode {
  if (o.upcoming.length === 0)
    return (
      <Empty>Nothing that repeats is expected in the next 30 days. A bill shows here once it was paid 3 times.</Empty>
    );
  return (
    <>
      <ul className="money-rows">
        {o.upcoming.map((bill) => {
          const rose = roseText(bill, o.currency);
          return (
            <li key={`${bill.merchant} ${bill.on}`} className="money-row">
              <div className="money-row-words">
                <span className="money-row-name">{shownName(bill.merchant)}</span>
                <span className="money-row-note">
                  {bill.on < o.today ? `Was expected ${weekdayText(bill.on)}` : weekdayText(bill.on)}
                </span>
              </div>
              <div className="money-row-words money-row-end">
                <span className="money-row-amount">{money(bill.cents, o.currency)}</span>
                {rose && <span className="money-rose">{withGlyph('up', rose)}</span>}
              </div>
            </li>
          );
        })}
      </ul>
      <p className="money-note">Expected in the next 30 days, from what repeats</p>
    </>
  );
}

function Calendar({ o }: WidgetProps): ReactNode {
  return (
    <>
      <HeatMap o={o} />
      {o.days.every((d) => d.cents === 0) && <NothingSpent o={o} />}
    </>
  );
}

/** Why no category stands out. */
function noneUnusual(o: Shown, usual: MoneyReply['usual']): string {
  if (usual.length > 0) return 'Every category is at its usual spending.';
  return isKnown(o, addMonths(o.month, -3))
    ? `Nothing was spent in ${monthName(o.month)} or in the three months before.`
    : 'This compares a month with the three whole months before it, and there are not three yet.';
}

function Unusual(props: WidgetProps): ReactNode {
  const { o, usual } = props;
  if (o.unusual.length === 0) return <Empty>{noneUnusual(o, usual)}</Empty>;
  return (
    <>
      <Legend
        items={[
          { series: 'less', label: 'Less than usual' },
          { series: 'more', label: 'More than usual' },
        ]}
      />
      <BarButtons
        label="Spending against the usual by category"
        rows={unusualRows(o)}
        isAround
        onOpen={openCategory(props)}
      />
      <p className="money-note">{unusualWords(o)}</p>
    </>
  );
}

const Accounts = ({ o, deeds }: WidgetProps): ReactNode => <AccountList o={o} deeds={deeds} />;

/** The names of holdings in a sentence: "A", "A and B" or "A, B and 3 others". */
function holdingNames(names: string[]): string {
  const shown = names.slice(0, 3).map(shownName);
  if (names.length > 3) shown.push(countOf(names.length - 3, 'other'));
  return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
}

/** Which holdings have no price, or only an old one, so the figures leave them out or may be off. */
export function UnsurePrices({ investments: { holdings } }: { investments: Portfolio }): ReactNode {
  const unpriced = holdings.filter((h) => h.cents === undefined).map((h) => h.name);
  const stale = holdings.filter((h) => h.cents !== undefined && h.stale).map((h) => h.name);
  const isPriced = unpriced.length < holdings.length;
  return (
    <>
      {unpriced.length > 0 && (
        <Empty>
          Quail has no price for {holdingNames(unpriced)}
          {isPriced ? `, so the figures above leave ${unpriced.length === 1 ? 'it' : 'them'} out` : ''}.
        </Empty>
      )}
      {stale.length > 0 && <Empty>Quail could only use an old price for {holdingNames(stale)}.</Empty>}
    </>
  );
}

function Investments({ o, onGo }: WidgetProps): ReactNode {
  const { investments, currency } = o;
  if (!investments?.holdings.length)
    return (
      <>
        <Empty>No holdings yet. Add what you own to see its value and gain here.</Empty>
        <Button size="sm" label="Open Investments" onClick={() => onGo({ page: 'money', tab: 'investments' })} />
      </>
    );
  const { holdings, cents, costCents } = investments;
  const isPriced = holdings.some((h) => h.cents !== undefined);
  return (
    <>
      {isPriced && (
        <>
          <Stat>{money(cents, currency, { short: true })}</Stat>
          <ChangeText change={movedOver(costCents, cents, currency, 'over what you paid')} />
          <HoldingsBar investments={investments} currency={currency} />
        </>
      )}
      <UnsurePrices investments={investments} />
    </>
  );
}

const BODIES: Record<WidgetId, (props: WidgetProps) => ReactNode> = {
  networth: NetWorth,
  in: (props) => <Tile id="in" {...props} />,
  out: (props) => <Tile id="out" {...props} />,
  left: (props) => <Tile id="left" {...props} />,
  rate: (props) => <Tile id="rate" {...props} />,
  cashflow: CashFlow,
  pace: Pace,
  categories: Categories,
  budgets: Budgets,
  upcoming: Upcoming,
  calendar: Calendar,
  merchants: Merchants,
  unusual: Unusual,
  accounts: Accounts,
  investments: Investments,
};

/** The widgets that are lists already, so a table would say the same again. */
const LISTS = new Set<WidgetId>(['upcoming', 'accounts']);

/** A widget's figures as a table: for net worth the points its line is drawn through. */
export function widgetTable(id: WidgetId, o: Shown, range: NetWorthRange): ReturnType<typeof tableOf> | undefined {
  if (LISTS.has(id)) return undefined;
  const table = tableOf(id, id === 'networth' ? { ...o, netWorth: netWorthPoints(o.netWorth, range) } : o);
  return table.rows.length > 0 ? table : undefined;
}

/** What a widget shows under its name. */
export function WidgetBody({ id, ...props }: WidgetProps & { id: WidgetId }): ReactNode {
  const Body = BODIES[id];
  // Without a budget the widget is about making one, whatever the month.
  const needsBudget = id === 'budgets' && props.o.budgets.length === 0;
  if (isUnknown(id, props.o) && !needsBudget) return <Empty>{unknownText(props.o)}</Empty>;
  return (
    <>
      <Summary
        id={id}
        o={id === 'networth' ? { ...props.o, netWorth: netWorthPoints(props.o.netWorth, props.range) } : props.o}
      />
      <Body {...props} />
    </>
  );
}
