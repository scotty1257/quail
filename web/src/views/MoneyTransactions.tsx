import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Selector } from '@astryxdesign/core/Selector';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { MONEY_LIMITS } from '../../../src/engine/protocol/version';
import { countingIn, UNCATEGORISED } from '../../../src/money/figures';
import { type Account, CATEGORIES, type Rule, type Transaction } from '../../../src/money/types';
import { countOf } from '../../../src/util/count';
import { type MethodResult, untilAnswered } from '../connection';
import { useFocusAfter, useFocusAfterRow } from '../focus';
import { dayText, money, monthTitle, type Shown, shownName } from '../money';
import { acceptedEdits, filterOf, monthChoices, type TransactionParams, transactionsCsv } from '../moneyimport';
import type { MoneyRoute } from '../router';
import { rowAction, rowSubjects } from '../rowname';
import { useWidth } from '../usewidth';
import { type AccountDeeds, FormEnd, useFirstField, useSave } from './MoneyAccounts';
import type { Imports } from './MoneyImport';
import { ImportList } from './MoneyImports';
import { OF_THE_MESSAGE, useStatus } from './MoneyStatus';
import { ErrorLine, Loading, type Request, ResultLine, RowForm, usePending } from './page';

/*
 * The Transactions tab: a search with filters, the list, which is edited one by one or as selected, the rules and the
 * export. Only rows that are on the page under the filter shown can be selected, so no edit reaches one out of sight.
 */

type Filter = Omit<TransactionParams, 'before'>;

/** Two transactions that were a move between your own accounts until the owner said otherwise. */
interface Split {
  id: number;
  with: number;
}

/** What the filter `key` finds, as far as it was asked for. */
interface Found {
  key: string;
  rows: Transaction[];
  total: number;
  next?: TransactionParams['before'];
}

/** The filter's rows from the start, page after page, until there are `atLeast` of them or no more. */
async function readPages(
  request: Request,
  filter: Filter,
  atLeast: number,
  isWanted: () => boolean = () => true,
): Promise<Omit<Found, 'key'>> {
  const rows: Transaction[] = [];
  let [total, next]: [number, Found['next']] = [0, undefined];
  do {
    const page: MethodResult<'money.transactions'> = await request('money.transactions', {
      ...filter,
      ...(next && { before: next }),
    });
    rows.push(...page.rows);
    ({ total, next } = page);
  } while (next && rows.length < atLeast && isWanted());
  return { rows, total, next };
}

/**
 * The transactions a filter finds. They are read again with each `version`, as many as were shown. An answer for a
 * filter that has since changed is dropped; until the new one's is there `isStale` says that `found` is the old one's.
 */
function useTransactions(request: Request, filter: Filter, version: number) {
  const key = JSON.stringify(filter);
  const [found, setFound] = useState<Found>();
  const [error, setError] = useState<string>();
  const [isLoadingMore, setLoadingMore] = useState(false);
  /** The list is being read from its start, so more of it would be added to rows that are about to go. */
  const [isReading, setReading] = useState(false);
  /** Counts the times the list was asked for, so that only the latest answer is taken. */
  const run = useRef(0);
  const shown = useRef(0);
  shown.current = found?.key === key ? found.rows.length : 0;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the key stands for the filter.
  useEffect(() => {
    const mine = ++run.current;
    const isWanted = () => run.current === mine;
    const read = async () => {
      try {
        const pages = await untilAnswered(() => readPages(request, filter, shown.current, isWanted));
        if (!isWanted()) return;
        setFound({ key, ...pages });
        setError(undefined);
      } catch (e) {
        if (isWanted()) setError((e as Error).message);
      } finally {
        if (isWanted()) setReading(false);
      }
    };
    setLoadingMore(false);
    setReading(true);
    void read();
    return () => {
      run.current++;
    };
  }, [request, key, version]);

  const more = async () => {
    if (!found?.next || isLoadingMore || isReading) return;
    const mine = run.current;
    setLoadingMore(true);
    try {
      const page = await request('money.transactions', { ...filter, before: found.next });
      if (run.current !== mine) return;
      setFound((now) => ({ key, rows: [...(now?.rows ?? []), ...page.rows], total: page.total, next: page.next }));
      setError(undefined);
    } catch (e) {
      if (run.current === mine) setError((e as Error).message);
    } finally {
      if (run.current === mine) setLoadingMore(false);
    }
  };
  return { found, isStale: found !== undefined && found.key !== key, key, error, more, isReading, isLoadingMore };
}

/** The filter's value for all of them, which no account, category or month has. */
const ALL = 'all';

const CATEGORY_OPTIONS = CATEGORIES.map((c) => ({ value: c, label: c }));

export function MoneyTransactions({
  o,
  route,
  version,
  deeds,
  onUndo,
  onReplace,
}: {
  o: Shown;
  route: MoneyRoute;
  version: number;
  deeds: AccountDeeds;
  onUndo: Imports['undo'];
  onReplace: (route: MoneyRoute) => void;
}): ReactNode {
  const { request, onChanged } = deeds;
  const { category, month } = route;
  const [words, setWords] = useState('');
  const [accountId, setAccountId] = useState<number>();
  const filter = filterOf({ words, accountId, category, month });
  const isFiltered = Object.keys(filter).length > 0;
  const { found, isStale, key, error, more, isReading, isLoadingMore } = useTransactions(request, filter, version);
  const [picked, setPicked] = useState<{ key: string; ids: ReadonlySet<number> }>({ key, ids: new Set() });
  const { status, say } = useStatus<Split>();
  const [showsRules, setShowsRules] = useState(false);
  const [showsImports, setShowsImports] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  // A change of the filter forgets what was selected, also when the filter is changed back.
  useEffect(() => setPicked({ key, ids: new Set() }), [key]);
  const rows = found?.rows ?? [];
  const selected = !isStale && picked.key === key ? rows.filter((t) => picked.ids.has(t.id)) : [];
  const select = (ids: Iterable<number>) => setPicked({ key, ids: new Set(ids) });
  const toggle = (id: number, isOn: boolean) => {
    const others = selected.map((t) => t.id).filter((other) => other !== id);
    select(isOn ? [...others, id] : others);
  };

  const filterBy = (to: Pick<MoneyRoute, 'category' | 'month'>) =>
    onReplace({
      page: 'money',
      tab: 'transactions',
      ...(to.category && { category: to.category }),
      ...(to.month && { month: to.month }),
    });
  const clear = () => {
    setWords('');
    setAccountId(undefined);
    filterBy({});
    search.current?.focus();
  };
  const changed = (text: string, split?: Split) => {
    say(text, split);
    onChanged();
  };

  return (
    <div ref={list} className="money-board" data-columns={useWidth(list) < 560 ? 1 : 2}>
      <div className="money-form money-filters">
        <TextInput ref={search} type="search" label="Search" value={words} onChange={setWords} />
        <Selector
          label="Account"
          options={[{ value: ALL, label: 'All accounts' }, ...accountNames(o.accounts)]}
          value={accountId === undefined ? ALL : String(accountId)}
          onChange={(to) => setAccountId(to === ALL ? undefined : Number(to))}
        />
        <Selector
          label="Category"
          options={[
            { value: ALL, label: 'All categories' },
            ...CATEGORY_OPTIONS,
            { value: UNCATEGORISED, label: UNCATEGORISED },
          ]}
          value={category ?? ALL}
          onChange={(to) => filterBy({ month, category: to === ALL ? undefined : to })}
        />
        <Selector
          label="Month"
          options={[
            { value: ALL, label: 'All months' },
            ...monthChoices(o.knownFrom, o.today, month).map((m) => ({ value: m, label: monthTitle(m) })),
          ]}
          value={month ?? ALL}
          onChange={(to) => filterBy({ category, month: to === ALL ? undefined : to })}
        />
      </div>
      <div className="money-controls">
        <span aria-live="polite">{found && !isStale ? countOf(found.total, 'transaction') : ''}</span>
        <div className="row-actions">
          <SuggestButton request={request} say={say} onSuggested={changed} />
          <Button size="sm" label="Rules" aria-expanded={showsRules} onClick={() => setShowsRules(!showsRules)} />
          <Button
            size="sm"
            label="Imports"
            aria-expanded={showsImports}
            onClick={() => setShowsImports(!showsImports)}
          />
          <ExportButton request={request} filter={filter} accounts={o.accounts} say={say} />
        </div>
      </div>
      <ResultLine text={status.text} nth={status.nth} />
      {status.about && (
        <UndoSplit
          key={status.nth}
          split={status.about}
          request={request}
          onDone={changed}
          next={() => search.current}
        />
      )}
      {showsRules && <Rules request={request} version={version} say={say} />}
      {showsImports && <ImportList o={o} request={request} version={version} say={say} onUndo={onUndo} />}
      <ErrorLine text={error} />
      {!found && !error && <Loading text="Loading transactions…" />}
      {selected.length > 0 && (
        <SelectedBar
          selected={selected}
          deeds={deeds}
          onClear={() => select([])}
          onDone={(text) => {
            select([]);
            changed(text);
          }}
          next={() => list.current?.querySelector('[data-list]')?.querySelector<HTMLElement>('input') ?? search.current}
        />
      )}
      {found && rows.length === 0 && !isStale && <NothingFound isFiltered={isFiltered} onClear={clear} />}
      {found && rows.length > 0 && (
        <TransactionList
          rows={rows}
          total={found.total}
          isStale={isStale}
          selected={new Set(selected.map((t) => t.id))}
          o={o}
          deeds={deeds}
          onSelect={toggle}
          onSelectAll={(isOn) => select(isOn ? rows.map((t) => t.id) : [])}
          onChanged={changed}
          last={() => search.current}
        />
      )}
      {found?.next && !isStale && (
        <Button
          label={isLoadingMore ? 'Loading…' : 'Show more'}
          isDisabled={isLoadingMore || isReading}
          onClick={() => void more()}
        />
      )}
    </div>
  );
}

const accountNames = (accounts: Account[]) => {
  const names = rowSubjects(accounts.map((a) => ({ name: shownName(a.name) })));
  return accounts.map((a, i) => ({ value: String(a.id), label: names[i] }));
};

function NothingFound({ isFiltered, onClear }: { isFiltered: boolean; onClear: () => void }): ReactNode {
  if (!isFiltered)
    return <p className="money-empty">No transactions yet. Import a statement from your bank to see them here.</p>;
  return (
    <>
      <p className="money-empty">No transactions match these filters.</p>
      <div className="row-actions">
        <Button size="sm" label="Clear filters" onClick={onClear} />
      </div>
    </>
  );
}

// ── changing categories ─────────────────────────────────────────────────────

const NO_CATEGORY = 'none';

/** What an edit of the category did, in a sentence. */
const categorised = (count: number, category: string | null): string =>
  category === null
    ? `${countOf(count, 'transaction')} ${count === 1 ? 'has' : 'have'} no category now.`
    : `${countOf(count, 'transaction')} ${count === 1 ? 'is' : 'are'} ${category} now.`;

/** Gives the transactions a category, in as many requests as the engine wants. Says how many changed. */
async function categorise(request: Request, ids: number[], category: string | null): Promise<number> {
  let changed = 0;
  for (let at = 0; at < ids.length; at += MONEY_LIMITS.ids)
    changed += (await request('money.edit', { ids: ids.slice(at, at + MONEY_LIMITS.ids), category })).changed;
  return changed;
}

/** What can be done with the transactions that are selected. */
function SelectedBar({
  selected,
  deeds,
  onClear,
  onDone,
  next,
}: {
  selected: Transaction[];
  deeds: AccountDeeds;
  onClear: () => void;
  onDone: (text: string) => void;
  next: () => HTMLElement | null;
}): ReactNode {
  const { request, onChanged } = deeds;
  const [category, setCategory] = useState<string>();
  const [pending, run] = usePending();
  const [error, setError] = useState({ text: '', nth: 0 });
  const bar = useRef<HTMLDivElement>(null);
  useFocusAfter(bar, next);
  const suggested = selected.filter((t) => t.suggested && t.category);
  const fail = (text: string) => setError((last) => ({ text, nth: last.nth + 1 }));
  /** The rows are those selected as the button is pressed, whatever is selected by the time it is done. */
  const start = (edit: () => Promise<string>) =>
    void run(edit).then(
      (text) => text && onDone(text),
      (e: Error) => {
        fail(e.message);
        // Some of them may have changed before it failed.
        onChanged();
      },
    );
  const set = () => {
    if (!category) return fail('Choose a category first.');
    const to = category === NO_CATEGORY ? null : category;
    start(async () => categorised(await categorise(request, idsOf(selected), to), to));
  };
  const accept = () =>
    start(async () => {
      let accepted = 0;
      try {
        for (const edit of acceptedEdits(suggested)) accepted += await categorise(request, edit.ids, edit.category);
      } catch (e) {
        if (accepted === 0) throw e;
        throw new Error(`${accepted} of ${suggested.length} accepted. ${(e as Error).message}`);
      }
      return `${countOf(accepted, 'suggestion')} accepted.`;
    });
  return (
    <div ref={bar} className="money-widget money-selected">
      <p className="money-selected-count" aria-live="polite">
        {selected.length} selected
      </p>
      <div className="money-form">
        <Selector
          label="New category"
          options={[...CATEGORY_OPTIONS, { value: NO_CATEGORY, label: 'No category' }]}
          placeholder="Choose a category"
          value={category}
          isDisabled={pending}
          onChange={(to) => to && setCategory(to)}
        />
      </div>
      <div className="row-actions">
        <Button variant="primary" label={pending ? 'Saving…' : 'Set category'} isDisabled={pending} onClick={set} />
        {suggested.length > 0 && (
          <Button label={`Accept ${countOf(suggested.length, 'suggestion')}`} isDisabled={pending} onClick={accept} />
        )}
        <Button variant="ghost" label="Clear selection" isDisabled={pending} onClick={onClear} />
      </div>
      <ResultLine text={error.text} nth={error.nth} />
    </div>
  );
}

const idsOf = (rows: Transaction[]): number[] => rows.map((t) => t.id);

/** Changes one transaction's category or note, and makes the category its merchant's when asked to. */
function TransactionForm({
  t,
  deeds,
  opener,
  onClose,
  onChanged,
}: {
  t: Transaction;
  deeds: AccountDeeds;
  opener: RefObject<HTMLElement | null>;
  onClose: () => void;
  onChanged: (text: string) => void;
}): ReactNode {
  const [category, setCategory] = useState(t.category ?? NO_CATEGORY);
  const [note, setNote] = useState(t.note ?? '');
  const [isAlways, setAlways] = useState(false);
  const fields = useFirstField();
  const merchant = shownName(t.merchant);
  const hasCategory = category !== NO_CATEGORY;
  const always = isAlways && hasCategory;
  const isMoved = category !== (t.category ?? NO_CATEGORY);
  const isNoted = note.trim() !== (t.note ?? '');
  const save = useSave(
    async () => {
      if (!isMoved && !isNoted && !always) return;
      const { changed } = await deeds.request('money.edit', {
        ids: [t.id],
        // Only what was changed: sending a suggested category would accept it.
        ...((isMoved || always) && { category: hasCategory ? category : null }),
        ...(isNoted && { note: note.trim() || null }),
        ...(always && { always: true }),
      });
      if (changed === 0) throw new Error('That transaction is no longer there.');
    },
    () => {
      onClose();
      if (always) onChanged(`${merchant} is ${category} from now on.`);
      else if (isMoved) onChanged(categorised(1, hasCategory ? category : null));
      else if (isNoted) onChanged(note.trim() ? 'The note is saved.' : 'The note is removed.');
    },
  );
  return (
    <RowForm opener={opener} onSave={save.start} onCancel={onClose}>
      <div ref={fields} className="money-form">
        <Selector
          label="Category"
          options={[{ value: NO_CATEGORY, label: 'No category' }, ...CATEGORY_OPTIONS]}
          value={category}
          onChange={(to) => to && setCategory(to)}
        />
        <TextInput label="Note" value={note} onChange={setNote} />
      </div>
      {hasCategory && (
        <div className="money-always">
          <CheckboxInput
            label={`Always use this category for ${merchant}`}
            description="It is used for new transactions too, and for those that have none or only a suggested one."
            value={isAlways}
            onChange={setAlways}
          />
        </div>
      )}
      <FormEnd save={save} onCancel={onClose} />
    </RowForm>
  );
}

// ── the list ────────────────────────────────────────────────────────────────

function TransactionList({
  rows,
  total,
  isStale,
  selected,
  o,
  deeds,
  onSelect,
  onSelectAll,
  onChanged,
  last,
}: {
  rows: Transaction[];
  total: number;
  /** The rows are another filter's, and stay until this one's are there. None of them can be used meanwhile. */
  isStale: boolean;
  selected: ReadonlySet<number>;
  o: Shown;
  deeds: AccountDeeds;
  onSelect: (id: number, isOn: boolean) => void;
  onSelectAll: (isOn: boolean) => void;
  onChanged: (text: string, split?: Split) => void;
  /** Takes the focus when the last row goes. */
  last: () => HTMLElement | null;
}): ReactNode {
  const subjects = rowSubjects(rows.map((t) => ({ name: shownName(t.merchant), more: dayText(t.on) })));
  const accounts = new Map(o.accounts.map((a) => [a.id, shownName(a.name)]));
  const countsAs = countingIn(o.accounts);
  const state = selected.size === 0 ? false : selected.size === rows.length ? true : 'indeterminate';
  return (
    <div className="money-widget money-list" data-list="transactions" inert={isStale} aria-busy={isStale}>
      <CheckboxInput
        label={`Select all ${rows.length} shown`}
        size="sm"
        value={state}
        onChange={() => onSelectAll(state !== true)}
      />
      <ul className="money-rows">
        {rows.map((t, i) => (
          <TransactionRow
            key={t.id}
            t={t}
            subject={subjects[i]}
            account={o.accounts.length > 1 ? accounts.get(t.accountId) : undefined}
            currency={o.currency}
            isCounted={countsAs(t) !== 'neither'}
            isSelected={selected.has(t.id)}
            deeds={deeds}
            onSelect={(isOn) => onSelect(t.id, isOn)}
            onChanged={onChanged}
            last={last}
          />
        ))}
      </ul>
      {rows.length < total && (
        <p className="money-note">
          {rows.length} of {total} shown
        </p>
      )}
    </div>
  );
}

/** What stands under a transaction's name: its day, its account, and the bank's own words where they say more. */
function aboutOf(t: Transaction, account: string | undefined): string {
  const isSame = t.description.toLowerCase() === t.merchant.toLowerCase();
  return [dayText(t.on), account, !isSame && shownName(t.description)].filter(Boolean).join(' · ');
}

/**
 * The category as its row shows it: suggested or accepted. A move between your own accounts counts under none, and
 * money that came into a card or a loan counts once it has one.
 */
function stateOf({ category, suggested, transferId }: Transaction, isCounted: boolean): string {
  if (transferId !== undefined) return 'Between your own accounts, so not counted';
  if (!category) return isCounted ? 'No category' : 'No category, so not counted';
  return suggested ? `Suggested: ${category}` : category;
}

function TransactionRow({
  t,
  subject,
  account,
  currency,
  isCounted,
  isSelected,
  deeds,
  onSelect,
  onChanged,
  last,
}: {
  t: Transaction;
  subject: string;
  account?: string;
  currency: string;
  isCounted: boolean;
  isSelected: boolean;
  deeds: AccountDeeds;
  onSelect: (isOn: boolean) => void;
  onChanged: (text: string, split?: Split) => void;
  last: () => HTMLElement | null;
}): ReactNode {
  const { request } = deeds;
  const [isOpen, setOpen] = useState(false);
  const [pending, run] = usePending();
  const [error, setError] = useState({ text: '', nth: 0 });
  const row = useRef<HTMLLIElement>(null);
  const edit = useRef<HTMLButtonElement>(null);
  useFocusAfterRow(row, last);
  const action = (label: string) => ({ label, 'aria-label': rowAction(label, subject), isDisabled: pending });
  const start = (deed: () => Promise<{ text: string; split?: Split }>) =>
    void run(deed).then(
      (done) => done && onChanged(done.text, done.split),
      (e: Error) => setError((before) => ({ text: e.message, nth: before.nth + 1 })),
    );
  const { category, transferId } = t;
  const isTransfer = transferId !== undefined;
  const isSuggested = t.suggested && category !== undefined && !isTransfer;
  return (
    <li ref={row} className="money-row" data-row="transaction">
      <CheckboxInput label={`Select ${subject}`} isLabelHidden size="sm" value={isSelected} onChange={onSelect} />
      <div className="money-row-words">
        <span className="money-row-name">{shownName(t.merchant)}</span>
        <span className="money-row-note">{aboutOf(t, account)}</span>
        {t.note && <span className="money-row-note">Note: {t.note}</span>}
        <span className="money-row-note" data-suggested={isSuggested ? '' : undefined}>
          {stateOf(t, isCounted)}
        </span>
      </div>
      <span className="money-row-amount">{money(t.cents, currency)}</span>
      {!isOpen && (
        <div className="row-actions money-row-actions">
          {isSuggested && (
            <HandedButton
              {...action('Accept')}
              next={edit}
              onClick={() =>
                start(async () => ({ text: categorised(await categorise(request, [t.id], category), category) }))
              }
            />
          )}
          {isTransfer && (
            <HandedButton
              {...action('Not a transfer')}
              next={edit}
              onClick={() =>
                start(async () => {
                  const { done } = await request('money.unpair', { id: t.id });
                  return done
                    ? {
                        text: 'Not a transfer any more. Each side is a transaction of its own.',
                        split: { id: t.id, with: transferId },
                      }
                    : { text: 'It was no transfer between your accounts any more.' };
                })
              }
            />
          )}
          <Button ref={edit} size="sm" variant="ghost" {...action('Edit')} onClick={() => setOpen(true)} />
        </div>
      )}
      {isOpen && (
        <div className="money-row-form">
          <TransactionForm t={t} deeds={deeds} opener={edit} onClose={() => setOpen(false)} onChanged={onChanged} />
        </div>
      )}
      <ResultLine text={error.text} nth={error.nth} />
    </li>
  );
}

/** Pairs the two sides again that were just split. It is there as long as the message about them. */
function UndoSplit({
  split,
  request,
  onDone,
  next,
}: {
  split: Split;
  request: Request;
  onDone: (text: string) => void;
  /** Takes the focus once the button has gone. */
  next: () => HTMLElement | null;
}): ReactNode {
  const [pending, run] = usePending();
  const [error, setError] = useState({ text: '', nth: 0 });
  const box = useRef<HTMLDivElement>(null);
  useFocusAfter(box, next);
  const undo = () =>
    void run(() => request('money.pair', { ...split })).then(
      (reply) => {
        if (!reply) return;
        onDone(
          reply.done
            ? 'A move between your own accounts again, so neither side counts.'
            : 'The two can’t be paired again, since one of them has changed.',
        );
      },
      (e: Error) => setError((last) => ({ text: e.message, nth: last.nth + 1 })),
    );
  return (
    <div ref={box} className="money-lead" {...OF_THE_MESSAGE}>
      <Button size="sm" label={pending ? 'Undoing…' : 'Undo'} isDisabled={pending} onClick={undo} />
      <ResultLine text={error.text} nth={error.nth} />
    </div>
  );
}

/** A row's button that goes once it has worked, and hands the focus to `next`, which stays. */
function HandedButton({
  next,
  ...button
}: {
  label: string;
  'aria-label': string;
  isDisabled: boolean;
  next: RefObject<HTMLElement | null>;
  onClick: () => void;
}): ReactNode {
  const own = useRef<HTMLButtonElement>(null);
  useFocusAfter(own, () => next.current);
  return <Button ref={own} size="sm" {...button} />;
}

// ── suggestions, rules and the export ───────────────────────────────────────

function SuggestButton({
  request,
  say,
  onSuggested,
}: {
  request: Request;
  say: (text: string) => void;
  onSuggested: (text: string) => void;
}): ReactNode {
  const [pending, run] = usePending();
  const suggest = () =>
    void run(() => request('money.suggest', {})).then(
      (reply) => {
        if (!reply) return;
        // Your rules are used first, so the list can have changed also when the model was not asked.
        if ('refused' in reply) onSuggested(reply.refused);
        else if (reply.suggested === 0) onSuggested('There was nothing to suggest a category for.');
        else
          onSuggested(
            `${countOf(reply.suggested, 'transaction')} ${reply.suggested === 1 ? 'has' : 'have'} a suggested category. Accept or change ${reply.suggested === 1 ? 'it' : 'each'}.`,
          );
      },
      (e: Error) => say(e.message),
    );
  return (
    <Button size="sm" label={pending ? 'Suggesting…' : 'Suggest categories'} isDisabled={pending} onClick={suggest} />
  );
}

/** The categories that are always used for a merchant, each with a way to remove it. */
function Rules({
  request,
  version,
  say,
}: {
  request: Request;
  version: number;
  say: (text: string) => void;
}): ReactNode {
  const [rules, setRules] = useState<Rule[]>();
  const [error, setError] = useState<string>();
  const title = useRef<HTMLHeadingElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change on the page can have made a rule.
  useEffect(() => {
    let isWanted = true;
    untilAnswered(() => request('money.rules', {})).then(
      (reply) => {
        if (!isWanted) return;
        setRules(reply.rules);
        setError(undefined);
      },
      (e: Error) => isWanted && setError(e.message),
    );
    return () => {
      isWanted = false;
    };
  }, [request, version]);
  return (
    <section className="money-widget money-rules" aria-labelledby="money-rules-title">
      <h2 ref={title} id="money-rules-title" tabIndex={-1} className="money-widget-name">
        Rules
      </h2>
      <p className="money-note">
        A rule gives a merchant’s transactions their category. Removing one leaves the categories that it gave.
      </p>
      <ErrorLine text={error} />
      {rules?.length === 0 && (
        <p className="money-empty">No rules yet. Edit a transaction and choose Always use this category to make one.</p>
      )}
      <ul className="money-rows">
        {rules?.map((rule) => (
          <RuleRow
            key={rule.id}
            rule={rule}
            request={request}
            last={() => title.current}
            onRemoved={(left) => {
              setRules(left);
              say(`Removed the rule for ${shownName(rule.merchant)}.`);
            }}
          />
        ))}
      </ul>
    </section>
  );
}

function RuleRow({
  rule,
  request,
  last,
  onRemoved,
}: {
  rule: Rule;
  request: Request;
  last: () => HTMLElement | null;
  onRemoved: (left: Rule[]) => void;
}): ReactNode {
  const [pending, run] = usePending();
  const [error, setError] = useState({ text: '', nth: 0 });
  const row = useRef<HTMLLIElement>(null);
  useFocusAfterRow(row, last);
  const remove = () =>
    void run(() => request('money.rule.remove', { id: rule.id })).then(
      (reply) => reply && onRemoved(reply.rules),
      (e: Error) => setError((before) => ({ text: e.message, nth: before.nth + 1 })),
    );
  const label = pending ? 'Removing…' : 'Remove';
  return (
    <li ref={row} className="money-row" data-row="rule">
      <div className="money-row-words">
        <span className="money-row-name">{shownName(rule.merchant)}</span>
        <span className="money-row-note">{rule.category}</span>
      </div>
      <Button
        size="sm"
        variant="ghost"
        label={label}
        aria-label={rowAction(label, shownName(rule.merchant))}
        isDisabled={pending}
        onClick={remove}
      />
      <ResultLine text={error.text} nth={error.nth} />
    </li>
  );
}

/** Saves every transaction that the filter finds as a file, also those that the page doesn't show yet. */
function ExportButton({
  request,
  filter,
  accounts,
  say,
}: {
  request: Request;
  filter: Filter;
  accounts: Account[];
  say: (text: string) => void;
}): ReactNode {
  const [pending, run] = usePending();
  const save = () =>
    void run(() => readPages(request, filter, Number.POSITIVE_INFINITY)).then(
      (all) => {
        if (!all) return;
        downloadCsv(transactionsCsv(all.rows, accounts));
        say(`${countOf(all.rows.length, 'transaction')} exported.`);
      },
      (e: Error) => say(`Nothing was exported. ${e.message}`),
    );
  return <Button size="sm" label={pending ? 'Exporting…' : 'Export as CSV'} isDisabled={pending} onClick={save} />;
}

function downloadCsv(text: string): void {
  // The mark at the start tells a spreadsheet that it is UTF-8.
  const url = URL.createObjectURL(new Blob(['\ufeff', text], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'quail-transactions.csv';
  link.click();
  URL.revokeObjectURL(url);
}
