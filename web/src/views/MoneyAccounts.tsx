import { Button } from '@astryxdesign/core/Button';
import { DateInput } from '@astryxdesign/core/DateInput';
import { Selector } from '@astryxdesign/core/Selector';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { localDay } from '../../../src/money/dates';
import type { Overview } from '../../../src/money/figures';
import { type Account, type AccountKind, balanceNeeded, FIRST_BALANCE_DAY, isOwed } from '../../../src/money/types';
import { countOf } from '../../../src/util/count';
import { type Next, useFocusAfterRow } from '../focus';
import { amountHelp, dayText, KIND_NAMES, money, parseAmount, shownName, storedBalance, typedBalance } from '../money';
import { rowAction, rowSubjects } from '../rowname';
import { Confirm, useConfirmedDelete } from './Confirm';
import { useStatus } from './MoneyStatus';
import { type Request, ResultLine, RowForm, usePending } from './page';

/* The accounts of the Money page: the Accounts widget's list, and the forms that add, change and remove one. */

/** What the forms need: how to ask the engine, and what to do once something changed. */
export interface AccountDeeds {
  request: Request;
  onChanged: () => void;
  /** The clock, which a test sets. */
  now: () => number;
}

const KINDS = Object.entries(KIND_NAMES).map(([value, label]) => ({ value, label }));

/** The label of a balance's field. What is owed is typed as it is on the bill, and stored below zero. */
const balanceLabel = (kind: AccountKind): string => (isOwed(kind) ? 'What you owe' : 'Balance');

/**
 * The page's button that adds an account, in the Accounts widget or on the page without accounts: where the focus goes
 * when an account or the form that had it is gone. Without that widget, the first control of the page's own.
 */
export const addAccountButton: Next = () =>
  document.querySelector<HTMLElement>('[data-add-account]') ??
  document.querySelector('.money-controls')?.querySelector<HTMLElement>('button');

const NAME_CHARS = 100;

/** An account as the Overview has it. */
type Listed = Overview['accounts'][number];

/**
 * What to do about the transactions of an account whose kind was wrong when they came in, once it is changed. Files that
 * say themselves which way money went are right already, and an Undo would lose the notes typed since.
 */
const signsKeptText = (name: string): string =>
  `${shownName(name)} is changed. Its imported transactions keep the sign they came in with. If money out shows as money in, go to Transactions: Undo their import under Imports, then import the file again.`;

/** What goes with an account, asked before it does. */
function removalQuestion({ name, moves }: Listed): string {
  return [
    `Remove ${shownName(name)}?`,
    'Its transactions, balances and holdings go with it.',
    moves && `${countOf(moves, 'move')} between it and your other accounts will count as money in or out.`,
    'This can’t be undone.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** What is wrong with an account's name, if anything. */
function nameProblem(name: string): string | undefined {
  if (name.trim() === '') return 'Give the account a name.';
  return name.trim().length > NAME_CHARS ? `Use a name of ${NAME_CHARS} characters or fewer.` : undefined;
}

/** Runs a form's save: once at a time, with the engine's sentence kept to show when it refuses. */
export function useSave(save: () => Promise<void>, done: () => void) {
  const [pending, run] = usePending();
  const [error, setError] = useState<{ text: string; nth: number }>();
  const fail = (text: string) => setError((last) => ({ text, nth: (last?.nth ?? 0) + 1 }));
  const start = () => {
    setError(undefined);
    run(async () => {
      await save();
      return true;
    }).then(
      (worked) => worked && done(),
      (e: Error) => fail(e.message),
    );
  };
  return { pending, error, start, fail };
}

/**
 * The day that a typed balance is from: `suggested` until one is chosen. `problem` is set while the field is empty or
 * shows a text that it can't take. The last good day must not be saved then, since the owner no longer sees it.
 */
export function useDay(suggested: string) {
  const [chosen, choose] = useState<string>();
  const [isRejected, setRejected] = useState(false);
  const on = chosen ?? suggested;
  const problem = isRejected || on === '' ? 'Check the day under “As of”. It can be today at the latest.' : undefined;
  return { on, problem, choose, setRejected };
}

export function DayField({ day, today }: { day: ReturnType<typeof useDay>; today: string }) {
  type Day = NonNullable<Parameters<typeof DateInput>[0]['value']>;
  const { on, choose, setRejected } = day;
  // A field that goes takes the text it could not take with it.
  useEffect(() => () => setRejected(false), [setRejected]);
  return (
    <DateInput
      label="As of"
      value={on === '' ? undefined : (on as Day)}
      min={FIRST_BALANCE_DAY as Day}
      max={today as Day}
      onChange={(to) => choose(to ?? '')}
      onEntryErrorChange={(error) => setRejected(error !== null)}
    />
  );
}

/** A form's last row: Save, Cancel, and what went wrong. */
export function FormEnd({
  save,
  label = 'Save',
  onCancel,
}: {
  save: ReturnType<typeof useSave>;
  label?: string;
  onCancel: () => void;
}): ReactNode {
  return (
    <>
      <div className="row-actions">
        <Button variant="primary" type="submit" label={save.pending ? 'Saving…' : label} isDisabled={save.pending} />
        <Button variant="ghost" label="Cancel" onClick={onCancel} />
      </div>
      <ResultLine text={save.error?.text} nth={save.error?.nth} />
    </>
  );
}

/** Puts the focus in the form's first field, or its first list, as it opens: the owner asked for the form. */
export function useFirstField() {
  const fields = useRef<HTMLDivElement>(null);
  useEffect(() => fields.current?.querySelector<HTMLElement>('input, button')?.focus(), []);
  return fields;
}

/** Types what an account holds, or what is owed on it, on a day. */
export function BalanceForm({
  account,
  currency,
  deeds,
  opener,
  onClose,
}: {
  account: Account;
  currency: string;
  deeds: AccountDeeds;
  opener: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}): ReactNode {
  const { request, onChanged, now } = deeds;
  const today = localDay(now());
  const [amount, setAmount] = useState(
    account.balance ? typedBalance(account.kind, account.balance.cents, currency) : '',
  );
  const day = useDay(today);
  const fields = useFirstField();
  const cents = parseAmount(amount, currency);
  const save = useSave(
    async () => {
      await request('money.balance', {
        accountId: account.id,
        cents: storedBalance(account.kind, cents ?? 0),
        on: day.on,
      });
    },
    () => {
      onClose();
      onChanged();
    },
  );
  const submit = () => {
    if (cents === undefined) save.fail(amountHelp(currency));
    else if (day.problem) save.fail(day.problem);
    else save.start();
  };
  return (
    <RowForm opener={opener} onSave={submit} onCancel={onClose}>
      <div ref={fields} className="money-form">
        <TextInput label={balanceLabel(account.kind)} value={amount} onChange={setAmount} />
        <DayField day={day} today={today} />
      </div>
      <FormEnd save={save} onCancel={onClose} />
    </RowForm>
  );
}

/** Every currency Intl knows, for the first account's choice, each by its code and name. */
function currencies(): { value: string; label: string }[] {
  const names = new Intl.DisplayNames('en', { type: 'currency' });
  return Intl.supportedValuesOf('currency').map((code) => ({ value: code, label: `${code}, ${names.of(code)}` }));
}

/**
 * Adds an account, with its balance when that is known. `currency` is the one the records are in; the first account
 * chooses it, since it can't be changed later.
 */
export function NewAccountForm({
  currency,
  firstKind = 'checking',
  deeds,
  opener,
  onClose,
  onAdded,
}: {
  currency?: string;
  /** The kind that is chosen as the form opens. */
  firstKind?: AccountKind;
  deeds: AccountDeeds;
  opener: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  /** Told of the account as it was saved, and of the currency, before the figures are asked for again. */
  onAdded?: (account: Account, currency: string) => void;
}): ReactNode {
  const { request, onChanged, now } = deeds;
  const today = localDay(now());
  const [name, setName] = useState('');
  const [kind, setKind] = useState(firstKind);
  const [chosen, setChosen] = useState<string>();
  const [amount, setAmount] = useState('');
  const day = useDay(today);
  const fields = useFirstField();
  const counted = currency ?? chosen;
  const cents = amount.trim() === '' || !counted ? undefined : parseAmount(amount, counted);
  const save = useSave(
    async () => {
      const { account } = await request('money.account.save', {
        name: name.trim(),
        kind,
        ...(currency === undefined && { currency: chosen }),
        ...(cents !== undefined && { balance: { cents: storedBalance(kind, cents), on: day.on } }),
      });
      if (counted) onAdded?.(account, counted);
    },
    () => {
      onClose();
      onChanged();
    },
  );
  const submit = () => {
    const problem = nameProblem(name);
    if (problem) save.fail(problem);
    else if (!counted) save.fail('Choose a currency for your accounts.');
    else if (amount.trim() !== '' && cents === undefined) save.fail(amountHelp(counted));
    else if (cents !== undefined && day.problem) save.fail(day.problem);
    else save.start();
  };
  return (
    <RowForm opener={opener} onSave={submit} onCancel={onClose}>
      <div ref={fields} className="money-form">
        <TextInput label="Name" value={name} onChange={setName} />
        <Selector label="Kind" options={KINDS} value={kind} onChange={(to) => to && setKind(to as AccountKind)} />
        {currency === undefined && (
          <Selector
            label="Currency"
            options={currencies()}
            hasSearch
            placeholder="Choose a currency"
            value={chosen}
            onChange={(to) => to && setChosen(to)}
          />
        )}
        <TextInput label={`${balanceLabel(kind)} (optional)`} value={amount} onChange={setAmount} />
        <DayField day={day} today={today} />
      </div>
      {kind === 'investment' && (
        <p className="money-note">Leave the balance empty if you will add the shares and funds in it.</p>
      )}
      {currency === undefined && (
        <p className="money-note">All your accounts are in one currency, which can’t be changed later.</p>
      )}
      <FormEnd save={save} label="Add account" onCancel={onClose} />
    </RowForm>
  );
}

/**
 * Changes an account's name and kind, or removes it after a question that says what goes with it. A kind on the other
 * side, of what you own or of what you owe, makes the balance count the other way: then it is asked for again, and the
 * engine removes those typed before.
 */
function AccountForm({
  account,
  isHeld,
  currency,
  deeds,
  opener,
  onClose,
  say,
}: {
  account: Listed;
  isHeld: boolean;
  currency: string;
  deeds: AccountDeeds;
  opener: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  say: (text: string) => void;
}): ReactNode {
  const { request, onChanged, now } = deeds;
  const today = localDay(now());
  const [name, setName] = useState(account.name);
  const [kind, setKind] = useState(account.kind);
  const [amount, setAmount] = useState('');
  const day = useDay(today);
  const isOtherSide = isOwed(kind) !== isOwed(account.kind);
  // One with holdings shows their value, so whether it has a typed balance as well only the engine knows.
  const needsBalance = isOtherSide && account.balance !== undefined && !isHeld;
  const cents = isOtherSide && amount.trim() !== '' ? parseAmount(amount, currency) : undefined;
  const fields = useFirstField();
  const done = () => {
    onClose();
    onChanged();
  };
  const save = useSave(async () => {
    const { signsKept } = await request('money.account.save', {
      id: account.id,
      name: name.trim(),
      kind,
      ...(cents !== undefined && { balance: { cents: storedBalance(kind, cents), on: day.on } }),
    });
    if (signsKept) say(signsKeptText(name));
  }, done);
  const submit = () => {
    const problem = nameProblem(name);
    if (problem) save.fail(problem);
    else if (needsBalance && amount.trim() === '') save.fail(balanceNeeded(kind));
    else if (isOtherSide && amount.trim() !== '' && cents === undefined) save.fail(amountHelp(currency));
    else if (cents !== undefined && day.problem) save.fail(day.problem);
    else save.start();
  };
  const removal = useConfirmedDelete(
    async () => {
      await request('money.account.remove', { id: account.id });
    },
    done,
    save.fail,
  );
  return (
    <RowForm opener={opener} onSave={submit} onCancel={onClose}>
      <div ref={fields} className="money-form">
        <TextInput label="Name" value={name} onChange={setName} />
        <Selector label="Kind" options={KINDS} value={kind} onChange={(to) => to && setKind(to as AccountKind)} />
        {isOtherSide && (
          <>
            <TextInput
              label={needsBalance ? balanceLabel(kind) : `${balanceLabel(kind)} (optional)`}
              value={amount}
              onChange={setAmount}
            />
            <DayField day={day} today={today} />
          </>
        )}
      </div>
      {isOtherSide && (account.balance !== undefined || isHeld) && (
        <p className="money-note">
          Balances you typed earlier for this account are removed, since they counted the other way. Those from a
          statement stay.
        </p>
      )}
      {removal.confirming ? (
        <Confirm
          question={removalQuestion(account)}
          action="Remove"
          doing="Removing…"
          subject={shownName(account.name)}
          confirm={removal}
        />
      ) : (
        <div className="money-form-end">
          <FormEnd save={save} onCancel={onClose} />
          <Button ref={removal.askRef} variant="ghost" label="Remove…" onClick={removal.ask} />
        </div>
      )}
      {removal.confirming && <ResultLine text={save.error?.text} nth={save.error?.nth} />}
    </RowForm>
  );
}

/** When a balance was last known, or why there is none. */
function balanceNote(account: Account, isHeld: boolean, today: string): string {
  if (!account.balance) return isHeld ? 'A holding has no price' : 'Balance not known';
  if (isHeld) return 'Worked out from its holdings';
  const { on } = account.balance;
  return on === today ? 'Balance given today' : `Worked out from ${dayText(on)}`;
}

function AccountRow({
  account,
  subject,
  isHeld,
  currency,
  deeds,
  say,
}: {
  account: Listed;
  subject: string;
  /** Its value is that of its holdings, so a typed balance would not count. */
  isHeld: boolean;
  currency: string;
  deeds: AccountDeeds;
  say: (text: string) => void;
}): ReactNode {
  const [form, setForm] = useState<'balance' | 'account'>();
  const [balanceButton, editButton] = [useRef<HTMLButtonElement>(null), useRef<HTMLButtonElement>(null)];
  const row = useRef<HTMLLIElement>(null);
  useFocusAfterRow(row, addAccountButton);
  const close = () => setForm(undefined);
  const action = (label: string) => ({ label, 'aria-label': rowAction(label, subject) });
  return (
    <li ref={row} className="money-row" data-row="account">
      <div className="money-row-words">
        <span className="money-row-name">{shownName(account.name)}</span>
        <span className="money-row-note">{balanceNote(account, isHeld, localDay(deeds.now()))}</span>
      </div>
      <span className="money-row-amount">{account.balance ? money(account.balance.cents, currency) : ''}</span>
      {form === undefined && (
        <div className="row-actions money-row-actions">
          {!isHeld && (
            <Button
              ref={balanceButton}
              size="sm"
              variant="ghost"
              {...action('Balance')}
              onClick={() => setForm('balance')}
            />
          )}
          <Button ref={editButton} size="sm" variant="ghost" {...action('Edit')} onClick={() => setForm('account')} />
        </div>
      )}
      {form && (
        <div className="money-row-form">
          {form === 'balance' ? (
            <BalanceForm account={account} currency={currency} deeds={deeds} opener={balanceButton} onClose={close} />
          ) : (
            <AccountForm
              account={account}
              isHeld={isHeld}
              currency={currency}
              deeds={deeds}
              opener={editButton}
              onClose={close}
              say={say}
            />
          )}
        </div>
      )}
    </li>
  );
}

/** Every account with its balance today, and the ways to add, change and remove one. */
export function AccountList({ o, deeds }: { o: Overview; deeds: AccountDeeds }): ReactNode {
  const [isAdding, setAdding] = useState(false);
  const { status, say } = useStatus();
  const addButton = useRef<HTMLButtonElement>(null);
  const held = new Set(o.investments?.holdings.map((h) => h.accountId));
  const subjects = rowSubjects(o.accounts.map((a) => ({ name: a.name, more: KIND_NAMES[a.kind] })));
  return (
    <>
      <ResultLine text={status.text} nth={status.nth} />
      <ul className="money-rows">
        {o.accounts.map((account, i) => (
          <AccountRow
            key={account.id}
            account={account}
            subject={subjects[i]}
            isHeld={held.has(account.id)}
            currency={o.currency}
            deeds={deeds}
            say={say}
          />
        ))}
      </ul>
      {isAdding ? (
        <NewAccountForm currency={o.currency} deeds={deeds} opener={addButton} onClose={() => setAdding(false)} />
      ) : (
        <Button ref={addButton} data-add-account="" size="sm" label="Add an account" onClick={() => setAdding(true)} />
      )}
    </>
  );
}
