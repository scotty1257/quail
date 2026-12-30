import { Button } from '@astryxdesign/core/Button';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useRef, useState } from 'react';
import { CATEGORIES } from '../../../src/money/types';
import { countOf } from '../../../src/util/count';
import { WarningTriangle } from '../icons';
import {
  amountHelp,
  daysLeft,
  isUnderWay,
  type MoneyReply,
  meter,
  money,
  monthName,
  parseAmount,
  type Shown,
  typedAmount,
} from '../money';
import { rowAction } from '../rowname';
import { useWidth } from '../usewidth';
import { type AccountDeeds, FormEnd, useFirstField, useSave } from './MoneyAccounts';
import { ResultLine, RowForm } from './page';

/* The Budgets tab: every category with what it took in the month, its limit, and what it usually takes. */

interface BudgetLine {
  category: string;
  spent: number;
  /** Absent without a budget. */
  limit?: number;
}

/** A line for each category that money goes out on. Income has one only if it was given a limit. */
function budgetLines(o: Shown): BudgetLine[] {
  const limits = new Map(o.budgets.map((b) => [b.category, b]));
  const spent = new Map(o.categories.map((c) => [c.category, c.cents]));
  return CATEGORIES.filter((c) => c !== 'Income' || limits.has(c)).map((category) => {
    const budget = limits.get(category);
    return budget
      ? { category, spent: budget.spent, limit: budget.limit }
      : { category, spent: spent.get(category) ?? 0 };
  });
}

export function MoneyBudgets({
  o,
  usual,
  isWaiting,
  months,
  deeds,
}: {
  o: Shown;
  usual: MoneyReply['usual'];
  /** `o` is still another month's. */
  isWaiting: boolean;
  months: ReactNode;
  deeds: AccountDeeds;
}): ReactNode {
  const root = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState({ text: '', nth: 0 });
  const average = new Map(usual.map((u) => [u.category, u.cents]));
  const left = daysLeft(o);
  return (
    <div ref={root} className="money-board" data-columns={useWidth(root) < 560 ? 1 : 2}>
      <div className="money-controls">
        {months}
        {isUnderWay(o) && (
          <span className="money-note">
            {left > 0 ? `${countOf(left, 'day')} left in the month` : 'The last day of the month'}
          </span>
        )}
      </div>
      <ResultLine text={note.text} nth={note.nth} />
      {o.uncategorised > 0 && (
        <p className="money-note money-lead">
          {countOf(o.uncategorised, 'transaction')} in {monthName(o.month)}{' '}
          {o.uncategorised === 1 ? 'has no category, so it is' : 'have no category, so they are'} in none of these
          figures.
        </p>
      )}
      {usual.length === 0 && (
        <p className="money-note money-lead">
          What a category usually takes is shown once there are three whole months before this one.
        </p>
      )}
      <section className="money-widget money-list" aria-label="Budgets" aria-busy={isWaiting}>
        <ul className="money-rows">
          {budgetLines(o).map((line) => (
            <BudgetRow
              key={line.category}
              line={line}
              usual={usual.length > 0 ? (average.get(line.category) ?? 0) : undefined}
              currency={o.currency}
              deeds={deeds}
              onSaved={(text) => {
                setNote((last) => ({ text, nth: last.nth + 1 }));
                deeds.onChanged();
              }}
            />
          ))}
        </ul>
      </section>
    </div>
  );
}

function BudgetRow({
  line: { category, spent, limit },
  usual,
  currency,
  deeds,
  onSaved,
}: {
  line: BudgetLine;
  /** Absent when there are no three months to take an average of. */
  usual?: number;
  currency: string;
  deeds: AccountDeeds;
  onSaved: (text: string) => void;
}): ReactNode {
  const [isOpen, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const label = limit === undefined ? 'Set a limit' : 'Change';
  const full = limit === undefined ? undefined : meter(spent, limit, currency);
  const state = full?.over ? 'over' : full?.near ? 'near' : undefined;
  return (
    <li className="money-row" data-row="budget">
      <div className="money-row-words">
        <span className="money-row-name">{category}</span>
        {usual !== undefined && (
          <span className="money-row-note">
            {usual > 0 ? `Usually ${money(usual, currency)} a month` : 'Usually nothing'}
          </span>
        )}
      </div>
      <div className="money-budget money-meter" data-state={state}>
        <span>
          {limit === undefined
            ? `${money(spent, currency)} spent`
            : `${money(spent, currency)} of ${money(limit, currency)}`}
        </span>
        {full && (
          <>
            <span className="money-meter-rest">
              {state && <WarningTriangle />}
              {full.words}
            </span>
            <span className="money-meter-track">
              <span className="money-meter-fill" style={{ width: `${full.share * 100}%` }} />
            </span>
          </>
        )}
      </div>
      {!isOpen && (
        <div className="row-actions money-row-actions">
          <Button
            ref={button}
            size="sm"
            variant="ghost"
            label={label}
            aria-label={rowAction(label, category)}
            onClick={() => setOpen(true)}
          />
        </div>
      )}
      {isOpen && (
        <div className="money-row-form">
          <LimitForm
            category={category}
            limit={limit}
            currency={currency}
            deeds={deeds}
            opener={button}
            onClose={() => setOpen(false)}
            onSaved={onSaved}
          />
        </div>
      )}
    </li>
  );
}

/** Sets a category's limit for every month. An empty field removes it. */
function LimitForm({
  category,
  limit,
  currency,
  deeds,
  opener,
  onClose,
  onSaved,
}: {
  category: string;
  limit?: number;
  currency: string;
  deeds: AccountDeeds;
  opener: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onSaved: (text: string) => void;
}): ReactNode {
  const [amount, setAmount] = useState(limit === undefined ? '' : typedAmount(limit, currency));
  const fields = useFirstField();
  const isEmpty = amount.trim() === '';
  const cents = isEmpty ? null : parseAmount(amount, currency);
  const save = useSave(
    async () => {
      if (cents !== undefined && !(cents === null && limit === undefined))
        await deeds.request('money.budget', { category, cents });
    },
    () => {
      onClose();
      if (typeof cents === 'number') onSaved(`${category} has a limit of ${money(cents, currency)} a month.`);
      else if (limit !== undefined) onSaved(`${category} has no limit any more.`);
    },
  );
  const submit = () => {
    if (cents === undefined) save.fail(amountHelp(currency));
    else if (cents !== null && cents < 0) save.fail('A limit can’t be below zero.');
    else save.start();
  };
  return (
    <RowForm opener={opener} onSave={submit} onCancel={onClose}>
      <div ref={fields} className="money-form">
        <TextInput
          label="Limit a month"
          description={limit === undefined ? undefined : 'Clear it to remove the limit.'}
          value={amount}
          onChange={setAmount}
        />
      </div>
      <FormEnd save={save} onCancel={onClose} />
    </RowForm>
  );
}
