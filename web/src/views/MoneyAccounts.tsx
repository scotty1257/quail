import { Button } from '@astryxdesign/core/Button';
import { DateInput } from '@astryxdesign/core/DateInput';
import { Selector } from '@astryxdesign/core/Selector';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { localDay } from '../../../src/money/dates';
import type { Overview } from '../../../src/money/figures';
import { type Account, type AccountKind, FIRST_BALANCE_DAY } from '../../../src/money/types';
import { type Next, useFocusAfterRow } from '../focus';
import {
  amountHelp,
  dayText,
  isOwed,
  KIND_NAMES,
  money,
  parseAmount,
  shownName,
  storedBalance,
  typedBalance,
} from '../money';
import { rowAction, rowSubjects } from '../rowname';
import { Confirm, useConfirmedDelete } from './Confirm';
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

/** What is wrong with an account's name, if anything. */
function nameProblem(name: string): string | undefined {
  if (name.trim() === '') return 'Give the account a name.';
  return name.trim().length > NAME_CHARS ? `Use a name of ${NAME_CHARS} characters or fewer.` : undefined;
}

/** Runs a form's save: once at a time, with the engine's sentence kept to show when it refuses. */
function useSave(save: () => Promise<void>, done: () => void) {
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

function DayField({ value, onChange, today }: { value: string; onChange: (on: string) => void; today: string }) {
  type Day = NonNullable<Parameters<typeof DateInput>[0]['value']>;
  return (
    <DateInput
      label="On"
      value={value as Day}
      min={FIRST_BALANCE_DAY as Day}
      max={today as Day}
      onChange={(on) => {
        if (on) onChange(on);
      }}
    />
  );
}

/** A form's last row: Save, Cancel, and what went wrong. */
function FormEnd({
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

/** Puts the caret in the form's first field as it opens: the owner asked for the form, and types next. */
function useFirstField() {
  const fields = useRef<HTMLDivElement>(null);
  useEffect(() => fields.current?.querySelector('input')?.focus(), []);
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
  const [on, setOn] = useState(today);
  const fields = useFirstField();
  const cents = parseAmount(amount, currency);
  const save = useSave(
    async () => {
      await request('money.balance', { accountId: account.id, cents: storedBalance(account.kind, cents ?? 0), on });
    },
    () => {
      onClose();
      onChanged();
    },
  );
  return (
    <RowForm
      opener={opener}
      onSave={() => (cents === undefined ? save.fail(amountHelp(currency)) : save.start())}
      onCancel={onClose}
    >
      <div ref={fields} className="money-form">
        <TextInput label={balanceLabel(account.kind)} value={amount} onChange={setAmount} />
        <DayField value={on} onChange={setOn} today={today} />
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
  deeds,
  opener,
  onClose,
}: {
  currency?: string;
  deeds: AccountDeeds;
  opener: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}): ReactNode {
  const { request, onChanged, now } = deeds;
  const today = localDay(now());
  const [name, setName] = useState('');
  const [kind, setKind] = useState<AccountKind>('checking');
  const [chosen, setChosen] = useState<string>();
  const [amount, setAmount] = useState('');
  const [on, setOn] = useState(today);
  // Kept when the balance after it is refused, so that pressing Save again doesn't add a second account.
  const [added, setAdded] = useState<number>();
  const fields = useFirstField();
  const counted = currency ?? chosen;
  const cents = amount.trim() === '' || !counted ? undefined : parseAmount(amount, counted);
  const save = useSave(
    async () => {
      const { account } = await request('money.account.save', {
        ...(added !== undefined && { id: added }),
        name: name.trim(),
        kind,
        ...(currency === undefined && added === undefined && { currency: chosen }),
      });
      setAdded(account.id);
      if (cents !== undefined)
        await request('money.balance', { accountId: account.id, cents: storedBalance(kind, cents), on });
    },
    () => {
      onClose();
      onChanged();
    },
  );
  /** Cancel after the account was added and its balance refused: it is there, so the page shows it. */
  const cancel = () => {
    onClose();
    if (added !== undefined) onChanged();
  };
  const submit = () => {
    const problem = nameProblem(name);
    if (problem) save.fail(problem);
    else if (!counted) save.fail('Choose a currency for your accounts.');
    else if (amount.trim() !== '' && cents === undefined) save.fail(amountHelp(counted));
    else save.start();
  };
  return (
    <RowForm opener={opener} onSave={submit} onCancel={cancel}>
      <div ref={fields} className="money-form">
        <TextInput label="Name" value={name} onChange={setName} />
        <Selector label="Kind" options={KINDS} value={kind} onChange={(to) => to && setKind(to as AccountKind)} />
        {currency === undefined && (
          <Selector
            label="Currency"
            options={currencies()}
            hasSearch
            placeholder="Choose a currency"
            isDisabled={added !== undefined}
            value={chosen}
            onChange={(to) => to && setChosen(to)}
          />
        )}
        <TextInput label={`${balanceLabel(kind)} (optional)`} value={amount} onChange={setAmount} />
        <DayField value={on} onChange={setOn} today={today} />
      </div>
      {currency === undefined && (
        <p className="money-note">All your accounts are in one currency, which can’t be changed later.</p>
      )}
      <FormEnd save={save} label="Add account" onCancel={cancel} />
    </RowForm>
  );
}

/**
 * Changes an account's name and kind, or removes it after a question that says what goes with it. A kind on the other
 * side, of what you own or of what you owe, makes the balance count the other way: then it is asked for again.
 */
function AccountForm({
  account,
  isHeld,
  currency,
  deeds,
  opener,
  onClose,
}: {
  account: Account;
  isHeld: boolean;
  currency: string;
  deeds: AccountDeeds;
  opener: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}): ReactNode {
  const { request, onChanged, now } = deeds;
  const today = localDay(now());
  const [name, setName] = useState(account.name);
  const [kind, setKind] = useState(account.kind);
  const [amount, setAmount] = useState('');
  const [on, setOn] = useState(today);
  const needsBalance = account.balance !== undefined && !isHeld && isOwed(kind) !== isOwed(account.kind);
  const cents = parseAmount(amount, currency);
  const fields = useFirstField();
  const done = () => {
    onClose();
    onChanged();
  };
  const save = useSave(async () => {
    const { id } = account;
    await request('money.account.save', { id, name: name.trim(), kind });
    if (!needsBalance || cents === undefined) return;
    try {
      await request('money.balance', { accountId: id, cents: storedBalance(kind, cents), on });
    } catch (e) {
      // The new kind with the old balance would count what is owed as owned.
      await request('money.account.save', { id, name: account.name, kind: account.kind });
      throw e;
    }
  }, done);
  const submit = () => {
    const problem = nameProblem(name);
    if (problem) save.fail(problem);
    else if (needsBalance && amount.trim() === '')
      save.fail(`Type ${isOwed(kind) ? 'what you owe' : 'the balance'}, since it counts the other way now.`);
    else if (needsBalance && cents === undefined) save.fail(amountHelp(currency));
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
        {needsBalance && (
          <>
            <TextInput label={balanceLabel(kind)} value={amount} onChange={setAmount} />
            <DayField value={on} onChange={setOn} today={today} />
          </>
        )}
      </div>
      {removal.confirming ? (
        <Confirm
          question={`Remove ${shownName(account.name)}? Its transactions, balances and holdings go with it. This can’t be undone.`}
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
}: {
  account: Account;
  subject: string;
  /** Its value is that of its holdings, so a typed balance would not count. */
  isHeld: boolean;
  currency: string;
  deeds: AccountDeeds;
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
  const addButton = useRef<HTMLButtonElement>(null);
  const held = new Set(o.investments?.holdings.map((h) => h.accountId));
  const subjects = rowSubjects(o.accounts.map((a) => ({ name: a.name, more: KIND_NAMES[a.kind] })));
  return (
    <>
      <ul className="money-rows">
        {o.accounts.map((account, i) => (
          <AccountRow
            key={account.id}
            account={account}
            subject={subjects[i]}
            isHeld={held.has(account.id)}
            currency={o.currency}
            deeds={deeds}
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
