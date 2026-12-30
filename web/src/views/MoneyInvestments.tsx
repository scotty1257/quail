import { Button } from '@astryxdesign/core/Button';
import { Selector } from '@astryxdesign/core/Selector';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, type RefObject, useRef, useState } from 'react';
import { localDay } from '../../../src/money/dates';
import type { Account, Portfolio } from '../../../src/money/types';
import { useFocusAfter, useFocusAfterRow } from '../focus';
import {
  amountHelp,
  type DayValue,
  dayText,
  money,
  NET_WORTH_RANGES,
  type NetWorthRange,
  netWorthPoints,
  paidHelp,
  parseAmount,
  type Shown,
  shownName,
  typedAmount,
} from '../money';
import { rowAction, rowSubjects } from '../rowname';
import { timeOfDay } from '../sessions';
import { useWidth } from '../usewidth';
import { Confirm, useConfirmedDelete } from './Confirm';
import { FinanceTabs } from './FinanceParts';
import { type AccountDeeds, BalanceForm, FormEnd, NewAccountForm, useFirstField, useSave } from './MoneyAccounts';
import { FigureTable, HoldingsBar, NetWorthChart } from './MoneyCharts';
import { OF_THE_MESSAGE, useStatus } from './MoneyStatus';
import { ChangeText, movedOver, UnsurePrices } from './MoneyWidgets';
import { ResultLine, RowForm, usePending } from './page';

/*
 * The Investments tab: what the holdings are worth, how that went, and the holdings, which are added and changed here.
 */

type Held = Portfolio['holdings'][number];

/** A holding as the engine saved it, with the name it found for what was typed. */
interface Saved {
  id: number;
  accountId: number;
  symbol: string;
  name: string;
  /** It is new, so it can be taken back; a changed one has its own row for that. */
  isNew: boolean;
}

export function MoneyInvestments({
  o,
  invested,
  deeds,
}: {
  o: Shown;
  invested: DayValue[];
  deeds: AccountDeeds;
}): ReactNode {
  const root = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const [isAdding, setAdding] = useState(false);
  const { status, say } = useStatus<Saved>();
  const saved = status.about;
  /** The account whose last holding went, and whose balance is asked for. */
  const [emptied, setEmptied] = useState<number>();
  const holdings = o.investments?.holdings ?? [];
  const emptiedAccount = o.accounts.find((a) => a.id === emptied);

  /** Asks for the account's balance when no holding but `goneId` was in it: nothing else says what it is worth now. */
  const leftBy = (goneId: number, accountId: number) => {
    if (!holdings.some((h) => h.accountId === accountId && h.id !== goneId)) setEmptied(accountId);
  };
  const onSaved = (holding: Saved, from?: number) => {
    if (from !== undefined && from !== holding.accountId) leftBy(holding.id, from);
    setEmptied((id) => (id === holding.accountId ? undefined : id));
    say(`Saved as ${shownName(holding.name)} (${holding.symbol}).`, holding);
    deeds.onChanged();
  };
  const onRemoved = (id: number, accountId: number, name: string) => {
    leftBy(id, accountId);
    say(`Removed ${shownName(name)}.`);
    deeds.onChanged();
  };
  const next = () => addButton.current ?? root.current?.querySelector<HTMLElement>('input') ?? null;

  return (
    <div ref={root} className="money-board money-stack" data-columns={useWidth(root) < 560 ? 1 : 2}>
      {o.investments && holdings.length > 0 && <Worth investments={o.investments} currency={o.currency} />}
      {invested.length > 0 && <History invested={invested} o={o} />}
      <section className="money-widget" aria-labelledby="money-holdings-title">
        <div className="money-widget-head">
          <h2 id="money-holdings-title" className="money-widget-name">
            Holdings
          </h2>
        </div>
        <ResultLine text={status.text} nth={status.nth} />
        {saved?.isNew && (
          <TakeBack
            key={saved.id}
            saved={saved}
            deeds={deeds}
            next={next}
            onRemoved={() => onRemoved(saved.id, saved.accountId, saved.name)}
          />
        )}
        {emptiedAccount && (
          <div className="money-row-form">
            <p className="money-lead">
              {shownName(emptiedAccount.name)} holds nothing now. Type what is in it, so your net worth stays right.
            </p>
            <BalanceForm
              key={emptiedAccount.id}
              // What it was worth with its holdings is no longer what it is worth.
              account={{ ...emptiedAccount, balance: undefined }}
              currency={o.currency}
              deeds={deeds}
              opener={addButton}
              onClose={() => setEmptied(undefined)}
            />
          </div>
        )}
        <Holdings o={o} deeds={deeds} next={next} onSaved={onSaved} onRemoved={onRemoved} />
        <AddHolding o={o} deeds={deeds} button={addButton} isOpen={isAdding} onOpen={setAdding} onSaved={onSaved} />
      </section>
    </div>
  );
}

/** What all holdings are worth, the gain, and what each is of the whole. */
function Worth({ investments, currency }: { investments: Portfolio; currency: string }): ReactNode {
  const { holdings, cents, costCents, asOf } = investments;
  const isPriced = holdings.some((h) => h.cents !== undefined);
  return (
    <section className="money-widget" aria-label="What your investments are worth">
      {isPriced && (
        <>
          <p className="money-hero">{money(cents, currency, { short: true })}</p>
          <ChangeText change={movedOver(costCents, cents, currency, 'over what you paid')} />
          <HoldingsBar investments={investments} currency={currency} />
        </>
      )}
      <UnsurePrices investments={investments} />
      {asOf !== undefined && (
        <p className="money-note">
          Prices from {dayText(localDay(asOf))}, {timeOfDay(asOf)}
        </p>
      )}
    </section>
  );
}

const HISTORY = 'History';

/** What the holdings were worth by day. Days that nobody knows are left open. */
function History({ invested, o }: { invested: DayValue[]; o: Shown }): ReactNode {
  const [range, setRange] = useState<NetWorthRange>('1Y');
  const [isTable, setTable] = useState(false);
  const points = netWorthPoints(invested, range);
  const last = points[points.length - 1];
  return (
    <section className="money-widget" aria-labelledby="money-history-title">
      <div className="money-widget-head">
        <h2 id="money-history-title" className="money-widget-name">
          {HISTORY}
        </h2>
        <button
          type="button"
          className="money-table-button"
          aria-label={rowAction(isTable ? 'Show as chart' : 'Show as table', HISTORY)}
          onClick={() => setTable(!isTable)}
        >
          {isTable ? 'Show as chart' : 'Show as table'}
        </button>
      </div>
      <div className="money-hero-row">
        <p className="money-note">{last.on === o.today ? '' : `Last known on ${dayText(last.on)}`}</p>
        <FinanceTabs label="Range" tabs={NET_WORTH_RANGES} chosen={range} onChoose={setRange} />
      </div>
      {isTable ? (
        <FigureTable
          name={HISTORY}
          head={['Day', 'Worth']}
          rows={points.map((p) => [dayText(p.on), money(p.cents, o.currency)])}
        />
      ) : points.length > 1 ? (
        <NetWorthChart
          label="Value of your investments over time"
          points={points}
          known={invested}
          range={range}
          currency={o.currency}
        />
      ) : (
        <p className="money-empty">The line starts once there is a second day to draw.</p>
      )}
    </section>
  );
}

// ── the holdings ────────────────────────────────────────────────────────────

/** Takes back a holding that was just added: what was typed may have found another one than was meant. */
function TakeBack({
  saved,
  deeds,
  next,
  onRemoved,
}: {
  saved: Saved;
  deeds: AccountDeeds;
  next: () => HTMLElement | null;
  onRemoved: () => void;
}): ReactNode {
  const [pending, run] = usePending();
  const [error, setError] = useState({ text: '', nth: 0 });
  const box = useRef<HTMLDivElement>(null);
  useFocusAfter(box, next);
  const remove = () =>
    void run(() => deeds.request('money.holding.remove', { id: saved.id })).then(
      (reply) => reply && onRemoved(),
      (e: Error) => setError((last) => ({ text: e.message, nth: last.nth + 1 })),
    );
  return (
    <div ref={box} className="money-lead" {...OF_THE_MESSAGE}>
      <div className="row-actions">
        <span className="money-note">Not the one you meant?</span>
        <Button size="sm" label={pending ? 'Removing…' : 'Remove it'} isDisabled={pending} onClick={remove} />
      </div>
      <ResultLine text={error.text} nth={error.nth} />
    </div>
  );
}

function Holdings({
  o,
  deeds,
  next,
  onSaved,
  onRemoved,
}: {
  o: Shown;
  deeds: AccountDeeds;
  next: () => HTMLElement | null;
  onSaved: (holding: Saved, from: number) => void;
  onRemoved: (id: number, accountId: number, name: string) => void;
}): ReactNode {
  const holdings = o.investments?.holdings ?? [];
  if (holdings.length === 0)
    return (
      <p className="money-empty">No investments yet. Add a share or a fund that you own to see what it is worth.</p>
    );
  const accounts = new Map(o.accounts.map((a) => [a.id, shownName(a.name)]));
  const subjects = rowSubjects(holdings.map((h) => ({ name: shownName(h.name), more: accounts.get(h.accountId) })));
  return (
    <ul className="money-rows">
      {holdings.map((h, i) => (
        <HoldingRow
          key={h.id}
          h={h}
          subject={subjects[i]}
          account={accounts.get(h.accountId)}
          o={o}
          deeds={deeds}
          next={next}
          onSaved={(holding) => onSaved(holding, h.accountId)}
          onRemoved={() => onRemoved(h.id, h.accountId, h.name)}
        />
      ))}
    </ul>
  );
}

function HoldingRow({
  h,
  subject,
  account,
  o,
  deeds,
  next,
  onSaved,
  onRemoved,
}: {
  h: Held;
  subject: string;
  account?: string;
  o: Shown;
  deeds: AccountDeeds;
  next: () => HTMLElement | null;
  onSaved: (holding: Saved) => void;
  onRemoved: () => void;
}): ReactNode {
  const [isOpen, setOpen] = useState(false);
  const row = useRef<HTMLLIElement>(null);
  const edit = useRef<HTMLButtonElement>(null);
  useFocusAfterRow(row, next);
  return (
    <li ref={row} className="money-row" data-row="holding">
      <div className="money-row-words">
        <span className="money-row-name">{shownName(h.name)}</span>
        <span className="money-row-note">{[h.symbol, `${h.units} held`, account].filter(Boolean).join(' · ')}</span>
        <span className="money-row-note">Paid {money(h.costCents, o.currency)}</span>
      </div>
      <div className="money-row-words money-row-end">
        <span className="money-row-amount">{h.cents === undefined ? 'No price' : money(h.cents, o.currency)}</span>
        {h.cents !== undefined && h.stale && <span className="money-row-note">Old price</span>}
        {h.cents !== undefined && <ChangeText change={movedOver(h.costCents, h.cents, o.currency, '')} />}
      </div>
      {isOpen ? (
        <div className="money-row-form">
          <HoldingForm
            h={h}
            o={o}
            deeds={deeds}
            opener={edit}
            subject={subject}
            onClose={() => setOpen(false)}
            onSaved={onSaved}
            onRemoved={onRemoved}
          />
        </div>
      ) : (
        <div className="row-actions money-row-actions">
          <Button
            ref={edit}
            size="sm"
            variant="ghost"
            label="Edit"
            aria-label={rowAction('Edit', subject)}
            onClick={() => setOpen(true)}
          />
        </div>
      )}
    </li>
  );
}

/** The accounts that a holding can be in: those for investments, and the one that it is in. */
const accountsFor = (o: Shown, h?: Held): Account[] =>
  o.accounts.filter((a) => a.kind === 'investment' || a.id === h?.accountId);

/** Adds a holding, or changes or removes `h`. What was typed stays when the engine knows nothing by that name. */
function HoldingForm({
  h,
  o,
  deeds,
  opener,
  subject,
  onClose,
  onSaved,
  onRemoved,
}: {
  h?: Held;
  o: Shown;
  deeds: AccountDeeds;
  opener: RefObject<HTMLElement | null>;
  subject?: string;
  onClose: () => void;
  onSaved: (holding: Saved) => void;
  onRemoved?: () => void;
}): ReactNode {
  const { request } = deeds;
  const { currency } = o;
  const accounts = accountsFor(o, h);
  const [symbol, setSymbol] = useState(h?.symbol ?? '');
  const [units, setUnits] = useState(h?.units ?? '');
  const [cost, setCost] = useState(h ? typedAmount(h.costCents, currency) : '');
  const [accountId, setAccountId] = useState(h?.accountId ?? (accounts.length === 1 ? accounts[0].id : undefined));
  const fields = useFirstField();
  const costCents = parseAmount(cost, currency);
  const found = useRef<Saved>(undefined);
  const save = useSave(
    async () => {
      if (accountId === undefined || costCents === undefined) return;
      const holding = await request('money.holding.save', {
        ...(h && { id: h.id }),
        accountId,
        symbol: symbol.trim(),
        units: units.trim(),
        costCents,
      });
      found.current = { ...holding, isNew: h === undefined };
    },
    () => {
      onClose();
      if (found.current) onSaved(found.current);
    },
  );
  const submit = () => {
    if (symbol.trim() === '') save.fail('Type a ticker symbol, like AAPL, or a name.');
    else if (units.trim() === '') save.fail('Type how many you own.');
    else if (cost.trim() === '') save.fail('Type the total you paid.');
    else if (costCents === undefined) save.fail(amountHelp(currency));
    else if (costCents < 0) save.fail('The total you paid can’t be below zero.');
    else if (accountId === undefined) save.fail('Choose the account it is in.');
    else save.start();
  };
  const removal = useConfirmedDelete(
    async () => {
      if (h) await request('money.holding.remove', { id: h.id });
    },
    () => {
      onClose();
      onRemoved?.();
    },
    save.fail,
  );
  const names = rowSubjects(accounts.map((a) => ({ name: shownName(a.name) })));
  return (
    <RowForm opener={opener} onSave={submit} onCancel={onClose}>
      <div ref={fields} className="money-form">
        <TextInput
          label="Share or fund"
          description="Its ticker symbol, like AAPL, or its name."
          value={symbol}
          onChange={setSymbol}
        />
        <TextInput
          label="How many you own"
          description="Shares or units. Part of one is fine, like 2.5."
          value={units}
          onChange={setUnits}
        />
        <TextInput
          label="Total you paid"
          description={paidHelp(units, costCents, currency)}
          value={cost}
          onChange={setCost}
        />
        {accounts.length > 1 && (
          <Selector
            label="Account"
            description="The investment account it is in."
            options={accounts.map((a, i) => ({ value: String(a.id), label: names[i] }))}
            placeholder="Choose an account"
            value={accountId === undefined ? undefined : String(accountId)}
            onChange={(to) => to && setAccountId(Number(to))}
          />
        )}
      </div>
      {removal.confirming ? (
        <>
          <Confirm
            question={`Remove ${shownName(h?.name ?? '')}? This can’t be undone.`}
            action="Remove"
            doing="Removing…"
            subject={subject}
            confirm={removal}
          />
          <ResultLine text={save.error?.text} nth={save.error?.nth} />
        </>
      ) : (
        <div className={h && 'money-form-end'}>
          <FormEnd save={save} label={h ? 'Save' : 'Add investment'} onCancel={onClose} />
          {h && <Button ref={removal.askRef} variant="ghost" label="Remove…" onClick={removal.ask} />}
        </div>
      )}
    </RowForm>
  );
}

/** The button that adds a holding, or the account that one has to be in, and the form that it opens. */
function AddHolding({
  o,
  deeds,
  button,
  isOpen,
  onOpen,
  onSaved,
}: {
  o: Shown;
  deeds: AccountDeeds;
  button: RefObject<HTMLButtonElement | null>;
  isOpen: boolean;
  onOpen: (isOpen: boolean) => void;
  onSaved: (holding: Saved) => void;
}): ReactNode {
  const hasAccount = accountsFor(o).length > 0;
  const close = () => onOpen(false);
  if (isOpen && hasAccount)
    return (
      <div className="money-add">
        <HoldingForm o={o} deeds={deeds} opener={button} onClose={close} onSaved={onSaved} />
      </div>
    );
  if (isOpen)
    return (
      <div className="money-add">
        <NewAccountForm currency={o.currency} firstKind="investment" deeds={deeds} opener={button} onClose={close} />
      </div>
    );
  return (
    <div className="money-add">
      {!hasAccount && (
        <p className="money-note money-lead">
          First add the account your investments are in, like your broker. Then add what you own in it.
        </p>
      )}
      <Button
        ref={button}
        size="sm"
        label={hasAccount ? 'Add an investment' : 'Add an investment account'}
        onClick={() => onOpen(true)}
      />
    </div>
  );
}
