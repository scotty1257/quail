import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Selector } from '@astryxdesign/core/Selector';
import { type FormEvent, type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { UPLOAD_LIMITS } from '../../../src/engine/protocol/version';
import { largest } from '../../../src/money/extremes';
import type { Account, CsvMapping, StatementRow } from '../../../src/money/types';
import { countOf } from '../../../src/util/count';
import { connectionDropped } from '../connection';
import { useFocusAfter } from '../focus';
import { dayText, KIND_NAMES, money, shownName } from '../money';
import {
  columnName,
  type DateOrder,
  decodeStatement,
  mappingLines,
  type OrderChoice,
  orderChoices,
  orderMatters,
  type PreviewReply,
  previewCounts,
  type Question,
  rowTotals,
  sampleColumn,
  statementHeader,
  TOO_LARGE_TEXT,
  unreadable,
  uploadParts,
} from '../moneyimport';
import { rowAction, rowSubjects } from '../rowname';
import { type AccountDeeds, NewAccountForm } from './MoneyAccounts';
import { ErrorLine, Loading, onEscape, type Request, ResultLine, usePending } from './page';

/*
 * Importing statements on the Money page: one file after another, each with its account, a question where the file
 * leaves a doubt, a preview, and the result with Undo. Nothing is added before Import. The files are read here and go to
 * the engine alone. What is worked out about them is in ../moneyimport.ts.
 */

interface ImportFile {
  id: number;
  file: File;
}

/** What came of a file that was imported. */
interface ImportResult {
  id: number;
  name: string;
  account: string;
  added: number;
  /** Absent when nothing was added, so there is nothing to undo. */
  importId?: number;
}

/** The files to import, in their order, and what came of those before. */
export interface Imports {
  files: ImportFile[];
  /** Which of `files` it is the turn of; past the last one when all are done. */
  at: number;
  results: ImportResult[];
  add: (files: File[]) => void;
  /** Goes on to the next file, with what came of this one if it was imported. */
  next: (result?: Omit<ImportResult, 'id'>) => void;
  /** Puts the results away. */
  close: () => void;
}

export const isImporting = ({ files, at, results }: Imports): boolean => at < files.length || results.length > 0;

/** Ids for files and for their uploads, which only have to differ within this page. */
let lastId = 0;

export function useImports(): Imports {
  const [{ files, at }, setQueue] = useState<Pick<Imports, 'files' | 'at'>>({ files: [], at: 0 });
  const [results, setResults] = useState<ImportResult[]>([]);
  return {
    files,
    at,
    results,
    add: (added) => {
      const more = added.map((file) => ({ id: ++lastId, file }));
      setQueue((queue) =>
        queue.at < queue.files.length ? { ...queue, files: [...queue.files, ...more] } : { files: more, at: 0 },
      );
    },
    next: (result) => {
      if (result) setResults((all) => [...all, { ...result, id: ++lastId }]);
      setQueue((queue) => ({ ...queue, at: queue.at + 1 }));
    },
    close: () => setResults([]),
  };
}

/** The accounts to choose from, with one that was just added and that the page's figures don't have yet. */
function useAccounts(known: { accounts: Account[]; currency?: string } | undefined) {
  const [added, setAdded] = useState<{ account: Account; currency: string }>();
  const isKnown = known?.accounts.some((a) => a.id === added?.account.id) ?? false;
  // Once the figures have it they alone say whether it is still there.
  useEffect(() => {
    if (isKnown) setAdded(undefined);
  }, [isKnown]);
  const accounts = known && (added && !isKnown ? [...known.accounts, added.account] : known.accounts);
  return {
    accounts,
    currency: known?.currency ?? added?.currency,
    onAdded: (account: Account, currency: string) => setAdded({ account, currency }),
  };
}

/** The panel over the page's tabs: the file whose turn it is, and the results of those before. */
export function MoneyImport({
  imports,
  known,
  deeds,
}: {
  imports: Imports;
  /** The accounts and their currency; absent until they are loaded, and without a currency before the first account. */
  known?: { accounts: Account[]; currency?: string };
  deeds: AccountDeeds;
}): ReactNode {
  const { files, at, results, next, close } = imports;
  const { accounts, currency, onAdded } = useAccounts(known);
  const [note, setNote] = useState({ text: '', nth: 0 });
  const panel = useRef<HTMLElement>(null);
  const say = (text: string) => setNote((last) => ({ text, nth: last.nth + 1 }));
  useFocusAfter(panel, () => document.querySelector<HTMLElement>('[data-import]'));
  const current = files[at];
  return (
    <section ref={panel} className="money-widget money-import" aria-label="Import a statement">
      <p className="sr-only" role="status">
        <span key={note.nth}>{note.text}</span>
      </p>
      {results.length > 0 && (
        <Results results={results} deeds={deeds} say={say} onDone={current ? undefined : close} isLast={!current} />
      )}
      {current && (
        <FileImport
          // Another file is another component, so an answer about the one before has nowhere to go.
          key={current.id}
          file={current.file}
          place={files.length > 1 ? `File ${at + 1} of ${files.length}` : undefined}
          isLast={at === files.length - 1}
          accounts={accounts}
          currency={currency}
          deeds={deeds}
          onAdded={onAdded}
          say={say}
          onLeave={() => next()}
          onImported={(result) => {
            say(resultText(result));
            next(result);
            deeds.onChanged();
          }}
        />
      )}
    </section>
  );
}

// ── the results ─────────────────────────────────────────────────────────────

function resultText({ name, account, added, importId }: Omit<ImportResult, 'id'>): string {
  if (importId === undefined) return `Nothing was added: ${account} has everything in ${name} already.`;
  if (added === 0) return `${name} had no new transaction, but its balance is now in ${account}.`;
  return `${countOf(added, 'transaction')} from ${name} added to ${account}.`;
}

function undoneText({ name, added }: ImportResult, removed: number): string {
  if (removed > 0) return `${countOf(removed, 'transaction')} from ${name} removed again.`;
  return added === 0 ? `The balance from ${name} is taken back.` : `There was nothing left of ${name} to remove.`;
}

function Results({
  results,
  deeds,
  say,
  onDone,
  isLast,
}: {
  results: ImportResult[];
  deeds: AccountDeeds;
  say: (text: string) => void;
  onDone?: () => void;
  /** No file is left, so the focus comes here. */
  isLast: boolean;
}): ReactNode {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (isLast) title.current?.focus();
  }, [isLast]);
  const subjects = rowSubjects(results.map(({ name }) => ({ name })));
  return (
    <div className="money-import-results">
      <h2 ref={title} tabIndex={-1} className="money-widget-name">
        Imported
      </h2>
      <ul className="money-rows">
        {results.map((result, i) => (
          <ResultRow key={result.id} result={result} subject={subjects[i]} deeds={deeds} say={say} title={title} />
        ))}
      </ul>
      {onDone && <Button size="sm" label="Done" onClick={onDone} />}
    </div>
  );
}

function ResultRow({
  result,
  subject,
  deeds,
  say,
  title,
}: {
  result: ImportResult;
  subject: string;
  deeds: AccountDeeds;
  say: (text: string) => void;
  title: RefObject<HTMLElement | null>;
}): ReactNode {
  const [undone, setUndone] = useState<string>();
  const [error, setError] = useState({ text: '', nth: 0 });
  const [pending, run] = usePending();
  const { importId } = result;
  const undo = (id: number) =>
    run(() => deeds.request('money.undo', { importId: id })).then(
      (reply) => {
        if (!reply) return;
        const text = undoneText(result, reply.removed);
        setUndone(text);
        setError({ text: '', nth: 0 });
        say(text);
        deeds.onChanged();
      },
      (e: Error) => setError((last) => ({ text: e.message, nth: last.nth + 1 })),
    );
  return (
    <li className="money-row">
      <span className="money-row-words">{undone ?? resultText(result)}</span>
      {importId !== undefined && undone === undefined && (
        <UndoButton pending={pending} subject={subject} title={title} onUndo={() => void undo(importId)} />
      )}
      <ResultLine text={error.text} nth={error.nth} />
    </li>
  );
}

function UndoButton(p: {
  pending: boolean;
  subject: string;
  title: RefObject<HTMLElement | null>;
  onUndo: () => void;
}): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  useFocusAfter(button, () => p.title.current);
  const label = p.pending ? 'Undoing…' : 'Undo';
  return (
    <Button
      ref={button}
      size="sm"
      label={label}
      aria-label={rowAction(label, p.subject)}
      isDisabled={p.pending}
      onClick={p.onUndo}
    />
  );
}

// ── one file ────────────────────────────────────────────────────────────────

/** The file's text, or a sentence that says why it can't be used. */
async function textOf(file: File): Promise<string> {
  if (file.size > UPLOAD_LIMITS.bytes) throw new Error(TOO_LARGE_TEXT);
  const bytes = await file.arrayBuffer().catch(() => {
    throw new Error('Quail couldn’t open this file. Check that it is still there and that you may read it.');
  });
  const text = decodeStatement(new Uint8Array(bytes));
  const problem = unreadable(text);
  if (problem) throw new Error(problem);
  return text;
}

/** What the engine is asked about a file: into which account, and how to read it when the owner has said so. */
interface Asked {
  accountId: number;
  mapping?: CsvMapping;
}

/** The engine's answer to `to`, for the upload it was given about; or why there is none. */
type Answer = { to: Asked } & ({ upload: string; preview: PreviewReply } | { error: string });

/**
 * Sends the file once, and asks for a preview each time `asked` is another object. Only the answer to the latest is
 * given back, so a preview is never shown for an account or for columns that it isn't about.
 */
function usePreview(file: File, request: Request, asked: Asked | undefined) {
  const [answer, setAnswer] = useState<Answer>();
  const [header, setHeader] = useState<string[]>([]);
  const isOpen = useRef(true);
  const sent = useRef<Promise<string>>(undefined);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);

  /** Uploads the file and says under which name. Stops between two parts when the page was left. */
  const send = async (): Promise<string> => {
    const text = await textOf(file);
    const upload = `statement-${++lastId}`;
    const parts = uploadParts(text);
    for (const [i, part] of parts.entries()) {
      if (!isOpen.current) throw new Error('The page was left.');
      await request('money.upload', { upload, part: i + 1, parts: parts.length, text: part });
    }
    if (isOpen.current) setHeader(statementHeader(text));
    return upload;
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: `asked` alone says when to ask; `send` is new each time.
  useEffect(() => {
    if (!asked) return;
    let isWanted = true;
    const ask = async () => {
      while (isWanted) {
        sent.current ??= send();
        const mine = sent.current;
        try {
          const upload = await mine;
          if (!isWanted) return;
          const preview = await request('money.preview', { upload, ...asked });
          if (isWanted) setAnswer({ to: asked, upload, preview });
          return;
        } catch (e) {
          // The engine lets go of a file after a while, and when the connection drops. So it is sent again.
          if (sent.current === mine) sent.current = undefined;
          if (!isWanted) return;
          if (!connectionDropped(e)) {
            setAnswer({ to: asked, error: (e as Error).message });
            return;
          }
        }
      }
    };
    void ask();
    return () => {
      isWanted = false;
    };
  }, [asked]);

  return {
    answer: answer?.to === asked ? answer : undefined,
    header,
    /** Makes the next question send the file again. */
    forget: () => {
      sent.current = undefined;
    },
  };
}

/** The value in the list of accounts that adds one. */
const NEW_ACCOUNT = 'new';

function FileImport({
  file,
  place,
  isLast,
  accounts,
  currency,
  deeds,
  onAdded,
  say,
  onLeave,
  onImported,
}: {
  file: File;
  place?: string;
  isLast: boolean;
  accounts?: Account[];
  currency?: string;
  deeds: AccountDeeds;
  onAdded: (account: Account, currency: string) => void;
  say: (text: string) => void;
  onLeave: () => void;
  onImported: (result: Omit<ImportResult, 'id'>) => void;
}): ReactNode {
  const { request, onChanged } = deeds;
  const name = shownName(file.name);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  const [asked, setAsked] = useState<Asked>();
  const [isAdding, setAdding] = useState(false);
  /** The latest question the engine had about the file, whose columns can be changed again after a preview. */
  const [lastQuestion, setLastQuestion] = useState<Question>();
  const [isChanging, setChanging] = useState(false);
  const [pending, run] = usePending();
  const [failed, setFailed] = useState({ text: '', nth: 0 });
  const { answer, header, forget } = usePreview(file, request, asked);

  const chooseAccount = (accountId: number) => {
    // How a file's signs were read can depend on the kind of its account, so nothing is kept from the one before.
    setAsked({ accountId });
    setChanging(false);
    setFailed({ text: '', nth: 0 });
  };
  // With one account there is nothing to choose; with several, a wrong guess would go unnoticed.
  const only = accounts?.length === 1 ? accounts[0].id : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only while none was chosen.
  useEffect(() => {
    if (only !== undefined && !asked) chooseAccount(only);
  }, [only]);

  const read = answer && 'preview' in answer ? answer.preview.read : undefined;
  const asks = read?.kind === 'ask' ? read : undefined;
  useEffect(() => {
    if (asks) setLastQuestion(asks);
  }, [asks]);
  const question = asks ?? lastQuestion;

  const account = accounts?.find((a) => a.id === asked?.accountId);
  const accountName = account ? shownName(account.name) : 'the account';
  const isFirstAccount = accounts?.length === 0;
  const wasAdded = useRef(false);
  const answerWith = (mapping: CsvMapping) => {
    if (!asked) return;
    setChanging(false);
    setAsked({ accountId: asked.accountId, mapping });
  };
  const again = () => {
    forget();
    if (asked) setAsked({ ...asked });
  };
  const importNow = () => {
    if (!answer || !('preview' in answer)) return;
    setFailed({ text: '', nth: 0 });
    // What was asked for the preview, to the letter: it was shown for this account and these columns.
    void run(() => request('money.import', { upload: answer.upload, ...answer.to })).then(
      (reply) => reply && onImported({ name, account: accountName, ...reply }),
      (e: Error) => {
        setFailed((last) => ({ text: e.message, nth: last.nth + 1 }));
        // It may have gone in all the same: a new preview and new figures say so.
        again();
        onChanged();
      },
    );
  };

  /** What the columns can be chosen from: the engine's question, or the header alone where it had none. */
  const mapping = read?.kind === 'rows' ? read.mapping : asked?.mapping;
  const columns: Question | undefined =
    question || header.length > 0
      ? {
          kind: 'ask',
          about: 'columns',
          header: question?.header ?? header,
          sample: question?.sample ?? [],
          guess: mapping ?? question?.guess ?? {},
        }
      : undefined;
  // It stands beside the other buttons of the part that shows, and alone while there is none.
  const leave = (
    <Button variant="ghost" label={isLast ? 'Cancel' : 'Skip this file'} isDisabled={pending} onClick={onLeave} />
  );
  const showsPart = answer !== undefined && currency !== undefined;
  const change = columns && (read?.kind !== 'rows' || read.mapping) ? () => setChanging(true) : undefined;

  return (
    <div className="money-import-file">
      <div className="money-widget-head">
        <h2 ref={title} tabIndex={-1} className="money-widget-name money-import-name">
          {name}
        </h2>
        {place && <span className="money-note">{place}</span>}
      </div>
      {accounts === undefined && <Loading text="Loading your accounts…" />}
      {isFirstAccount && <p className="money-note">First, add the account that this statement is from.</p>}
      {accounts && !isFirstAccount && !isAdding && (
        <>
          {!asked && <p className="money-note">Which account is this statement from?</p>}
          <div className="money-form">
            <Selector
              label="Account"
              options={accountOptions(accounts)}
              placeholder="Choose an account"
              value={account && String(account.id)}
              isDisabled={pending}
              onChange={(to) => (to === NEW_ACCOUNT ? setAdding(true) : to && chooseAccount(Number(to)))}
            />
          </div>
        </>
      )}
      {(isFirstAccount || isAdding) && (
        <NewAccountForm
          currency={currency}
          deeds={deeds}
          opener={title}
          onClose={() => {
            setAdding(false);
            // Without any account the file has nowhere to go.
            if (isFirstAccount && !wasAdded.current) onLeave();
          }}
          onAdded={(added, inCurrency) => {
            wasAdded.current = true;
            onAdded(added, inCurrency);
            chooseAccount(added.id);
          }}
        />
      )}
      <ErrorLine key={failed.nth} text={failed.text} />
      {!isAdding && asked && !answer && <Loading text={`Reading ${name}…`} />}
      {!isAdding && answer && 'error' in answer && !isChanging && (
        <Refused error={answer.error} title={title} leave={leave} onAgain={again} onChange={change} />
      )}
      {!isAdding && asks?.about === 'dateOrder' && !isChanging && (
        <DateQuestion key="dates" question={asks} title={title} leave={leave} onAnswer={answerWith} />
      )}
      {!isAdding && answer && columns && (isChanging || asks?.about === 'columns') && (
        <ColumnsQuestion
          key="columns"
          question={columns}
          title={title}
          leave={leave}
          onAnswer={answerWith}
          onBack={isChanging ? () => setChanging(false) : undefined}
        />
      )}
      {!isAdding && answer && 'preview' in answer && read?.kind === 'rows' && !isChanging && currency && (
        <PreviewOf
          preview={answer.preview}
          header={question?.header ?? header}
          account={accountName}
          currency={currency}
          title={title}
          leave={leave}
          name={name}
          say={say}
          pending={pending}
          onImport={importNow}
          onChange={change}
        />
      )}
      {!isFirstAccount && !isAdding && !showsPart && <div className="row-actions money-import-leave">{leave}</div>}
    </div>
  );
}

function accountOptions(accounts: Account[]): { value: string; label: string }[] {
  const labels = rowSubjects(accounts.map((a) => ({ name: shownName(a.name), more: KIND_NAMES[a.kind] })));
  return [
    ...accounts.map((a, i) => ({ value: String(a.id), label: labels[i] })),
    { value: NEW_ACCOUNT, label: 'Add another account…' },
  ];
}

/** A file that the engine or the page can't take, with its reason, and the ways on. */
function Refused({
  error,
  title,
  leave,
  onAgain,
  onChange,
}: {
  error: string;
  title: RefObject<HTMLElement | null>;
  /** The button that leaves the file. */
  leave: ReactNode;
  onAgain: () => void;
  onChange?: () => void;
}): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  useFocusAfter(box, () => title.current);
  return (
    <div ref={box} className="money-import-part">
      <Banner status="error" role="alert" title={error} collapsible={false} />
      <div className="row-actions">
        <Button size="sm" label="Try again" onClick={onAgain} />
        {onChange && <Button size="sm" variant="ghost" label="Choose the columns" onClick={onChange} />}
        {leave}
      </div>
    </div>
  );
}

// ── the questions ───────────────────────────────────────────────────────────

/** A question's form: Continue, and what is still missing. The focus goes on to the file's name as it closes. */
function QuestionForm({
  title,
  leave,
  problem,
  onContinue,
  onBack,
  children,
}: {
  title: RefObject<HTMLElement | null>;
  leave: ReactNode;
  /** What is still missing, or nothing. */
  problem: () => string | undefined;
  onContinue: () => void;
  /** Back to what the form was opened from, with nothing changed. Escape does it too. */
  onBack?: () => void;
  children: ReactNode;
}): ReactNode {
  const form = useRef<HTMLFormElement>(null);
  const [error, setError] = useState({ text: '', nth: 0 });
  useFocusAfter(form, () => title.current);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = problem();
    if (text) setError((last) => ({ text, nth: last.nth + 1 }));
    else onContinue();
  };
  return (
    <form ref={form} className="money-import-part" onSubmit={submit} onKeyDown={onBack && onEscape(onBack)}>
      {children}
      <div className="row-actions">
        <Button variant="primary" type="submit" label="Continue" />
        {onBack && <Button variant="ghost" label="Back" onClick={onBack} />}
        {leave}
      </div>
      <ResultLine text={error.text} nth={error.nth} />
    </form>
  );
}

const ORDER_MISSING = 'Choose which comes first.';

function OrderChoices({
  choices,
  value,
  onChange,
}: {
  choices: OrderChoice[];
  value?: DateOrder;
  onChange: (order: DateOrder) => void;
}): ReactNode {
  return (
    <RadioList
      label="Which comes first, the day or the month?"
      value={value ?? ''}
      onChange={(to) => onChange(to as DateOrder)}
    >
      {choices.map(({ order, label, reading }) => (
        <RadioListItem key={order} value={order} label={label} aria-label={label} description={reading} />
      ))}
    </RadioList>
  );
}

function DateQuestion({
  question,
  title,
  leave,
  onAnswer,
}: {
  question: Question;
  title: RefObject<HTMLElement | null>;
  leave: ReactNode;
  onAnswer: (mapping: CsvMapping) => void;
}): ReactNode {
  const [order, setOrder] = useState<DateOrder>();
  const { guess } = question;
  return (
    <QuestionForm
      title={title}
      leave={leave}
      problem={() => (order ? undefined : ORDER_MISSING)}
      // The engine asks about the order alone once it is sure of all the rest.
      onContinue={() => order && onAnswer({ ...(guess as CsvMapping), dateOrder: order })}
    >
      <p className="money-note">This file’s dates can be read in more than one way.</p>
      <OrderChoices choices={orderChoices(sampleColumn(question, guess.date))} value={order} onChange={setOrder} />
    </QuestionForm>
  );
}

/** What the form about the columns holds. A column is absent until one is chosen. */
interface ColumnChoice {
  date?: number;
  description?: number;
  isPair: boolean;
  amount?: number;
  flip: boolean;
  debit?: number;
  credit?: number;
  decimal?: '.' | ',';
  order?: DateOrder;
}

function choiceOf({ date, description, amount, decimal, dateOrder }: Partial<CsvMapping>): ColumnChoice {
  return {
    date,
    description: description?.[0],
    decimal,
    order: dateOrder,
    ...(amount && 'debit' in amount
      ? { isPair: true, flip: false, debit: amount.debit, credit: amount.credit }
      : { isPair: false, flip: amount?.flip ?? false, amount: amount?.column }),
  };
}

/** What is still missing from the choice, the first of it; undefined when it can be read. */
function missingFrom(c: ColumnChoice, asksOrder: boolean): string | undefined {
  if (c.date === undefined) return 'Choose the date column.';
  if (c.description === undefined) return 'Choose the description column.';
  if (!c.isPair && c.amount === undefined) return 'Choose the amount column.';
  if (c.isPair && c.debit === undefined) return 'Choose the money out column.';
  if (c.isPair && c.credit === undefined) return 'Choose the money in column.';
  const used = [c.date, c.description, ...(c.isPair ? [c.debit, c.credit] : [c.amount])];
  if (new Set(used).size < used.length) return 'Choose a different column for each.';
  if (asksOrder && !c.order) return ORDER_MISSING;
  return c.decimal ? undefined : 'Choose how decimals are written.';
}

const AMOUNT_FORMS = [
  { value: 'one', label: 'One column' },
  { value: 'two', label: 'Two columns, money out and money in' },
];
const DECIMALS = [
  { value: '.', label: 'After a point, like 1,234.56' },
  { value: ',', label: 'After a comma, like 1.234,56' },
];

function ColumnsQuestion({
  question,
  title,
  leave,
  onAnswer,
  onBack,
}: {
  question: Question;
  title: RefObject<HTMLElement | null>;
  leave: ReactNode;
  onAnswer: (mapping: CsvMapping) => void;
  onBack?: () => void;
}): ReactNode {
  const { header, sample, guess } = question;
  const [choice, setChoice] = useState(() => choiceOf(guess));
  const set = (part: Partial<ColumnChoice>) => setChoice((last) => ({ ...last, ...part }));
  const width = Math.max(header.length, largest(sample.map((cells) => cells.length)));
  const options = Array.from({ length: width }, (_, i) => ({ value: String(i), label: columnName(header, i) }));
  const dates = sampleColumn(question, choice.date);
  // Asked wherever the engine left it open, and where the dates of the column say that it matters.
  const asksOrder = orderMatters(dates) || (choice.date === guess.date && guess.dateOrder === undefined);
  const column = (label: string, key: 'date' | 'description' | 'amount' | 'debit' | 'credit') => (
    <Selector
      label={label}
      options={options}
      placeholder="Choose a column"
      value={choice[key] === undefined ? undefined : String(choice[key])}
      // Another column's dates may be written another way.
      onChange={(to) => to && set({ [key]: Number(to), ...(key === 'date' && { order: undefined }) })}
    />
  );
  const answer = () => {
    const { date, description, isPair, amount, flip, debit, credit, decimal, order } = choice;
    const amounts = isPair ? { debit, credit } : { column: amount, flip };
    onAnswer({
      date,
      description: [description],
      dateOrder: asksOrder ? order : 'ymd',
      decimal,
      amount: amounts,
    } as CsvMapping);
  };
  return (
    <QuestionForm
      title={title}
      leave={leave}
      problem={() => missingFrom(choice, asksOrder)}
      onContinue={answer}
      onBack={onBack}
    >
      <p className="money-note">
        Choose what each column holds. You see how the file is read before anything is added.
      </p>
      {sample.length > 0 && <SampleTable header={header} sample={sample} width={width} />}
      <div className="money-form">
        {column('Date', 'date')}
        {column('Description', 'description')}
        <Selector
          label="Amounts"
          options={AMOUNT_FORMS}
          value={choice.isPair ? 'two' : 'one'}
          onChange={(to) => set({ isPair: to === 'two' })}
        />
        {choice.isPair ? (
          <>
            {column('Money out', 'debit')}
            {column('Money in', 'credit')}
          </>
        ) : (
          column('Amount', 'amount')
        )}
        <Selector
          label="Decimals"
          options={DECIMALS}
          placeholder="Choose how they are written"
          value={choice.decimal}
          onChange={(to) => to && set({ decimal: to as '.' | ',' })}
        />
      </div>
      {!choice.isPair && (
        <CheckboxInput
          label="Purchases are written as positive amounts"
          description="Many credit card statements do this. Then money out has no minus in the file."
          value={choice.flip}
          onChange={(flip) => set({ flip })}
        />
      )}
      {asksOrder && (
        <OrderChoices choices={orderChoices(dates)} value={choice.order} onChange={(order) => set({ order })} />
      )}
    </QuestionForm>
  );
}

/** The first lines of the file as they are, under its header. */
function SampleTable({ header, sample, width }: { header: string[]; sample: string[][]; width: number }): ReactNode {
  const columns = Array.from({ length: width }, (_, i) => i);
  return (
    <div className="money-table-box">
      <table className="money-table money-sample">
        <caption className="sr-only">The first lines of the file</caption>
        <thead>
          <tr>
            {columns.map((i) => (
              <th key={i} scope="col">
                {header[i] || `Column ${i + 1}`}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sample.map((cells, line) => (
            <tr key={line}>
              {columns.map((i) => (
                <td key={i}>{shownName(cells[i] ?? '')}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── the preview ─────────────────────────────────────────────────────────────

function PreviewOf({
  preview,
  header,
  account,
  currency,
  title,
  leave,
  name,
  say,
  pending,
  onImport,
  onChange,
}: {
  preview: PreviewReply;
  header: string[];
  account: string;
  currency: string;
  title: RefObject<HTMLElement | null>;
  leave: ReactNode;
  name: string;
  say: (text: string) => void;
  pending: boolean;
  onImport: () => void;
  onChange?: () => void;
}): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  useFocusAfter(box, () => title.current);
  const { fresh, known, read, uneven } = preview;
  const counts = previewCounts(preview);
  const said = [
    `${fresh} new`,
    known > 0 && `${known} already in ${account}`,
    counts.skipped > 0 && `${countOf(counts.skipped, 'line')} left out`,
  ]
    .filter(Boolean)
    .join(', ');
  // biome-ignore lint/correctness/useExhaustiveDependencies: said once for each preview.
  useEffect(() => say(`${name}: ${said}.`), [preview]);
  if (read.kind !== 'rows') return null;
  const { rows, mapping, balance } = read;
  return (
    <div ref={box} className="money-import-part">
      {uneven && (
        <Banner
          status="warning"
          title="The lines in this file have different lengths. Check the amounts before you add them."
          collapsible={false}
        />
      )}
      <p className="money-strong">{said}</p>
      {fresh === 0 && <p className="money-note">{account} has all of these already.</p>}
      <Totals rows={rows} currency={currency} isPart={rows.length < counts.rows} hasSigns={mapping !== undefined} />
      {balance && (
        <p className="money-note">
          The balance of {money(balance.cents, currency)} on {dayText(balance.on)} comes with it.
        </p>
      )}
      <RowsTable rows={rows} first={Math.max(1, preview.sample.length)} all={counts.rows} currency={currency} />
      <Skipped preview={preview} all={counts.skipped} />
      {mapping && (
        <dl className="money-mapping">
          {mappingLines(mapping, header).map(([what, where]) => (
            <div key={what}>
              <dt>{what}</dt>
              <dd>{where}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="row-actions">
        <Button
          variant="primary"
          label={pending ? 'Importing…' : fresh > 0 ? `Import ${countOf(fresh, 'transaction')}` : 'Import'}
          isDisabled={pending}
          onClick={onImport}
        />
        {onChange && <Button label="Change how it’s read" isDisabled={pending} onClick={onChange} />}
        {leave}
      </div>
    </div>
  );
}

/** What goes out and comes in, so that signs read the wrong way round stand out before anything is added. */
function Totals({
  rows,
  currency,
  isPart,
  hasSigns,
}: {
  rows: StatementRow[];
  currency: string;
  /** The reply had no room for all rows, so these are the first ones'. */
  isPart: boolean;
  /** The signs come from columns that can be read another way. */
  hasSigns: boolean;
}): ReactNode {
  const { in: ins, out } = rowTotals(rows);
  const isOneWay = hasSigns && ins.count > 1 && out.count === 0;
  return (
    <>
      <p className="money-note">
        {isPart && `In the first ${rows.length}: `}Money out: {money(out.cents, currency)} in{' '}
        {countOf(out.count, 'transaction')}. Money in: {money(ins.cents, currency)} in{' '}
        {countOf(ins.count, 'transaction')}.
      </p>
      {isOneWay && (
        <p className="money-note">All of it is money in. If these are purchases, change how the file is read.</p>
      )}
    </>
  );
}

function RowsTable({
  rows,
  first,
  all,
  currency,
}: {
  rows: StatementRow[];
  first: number;
  /** How many the file has, with those that the reply had no room for. */
  all: number;
  currency: string;
}): ReactNode {
  const [isWhole, setWhole] = useState(false);
  const box = useRef<HTMLElement>(null);
  const shown = isWhole ? rows : rows.slice(0, first);
  const absent = all - rows.length;
  return (
    <>
      <section
        ref={box}
        className="money-table-box"
        // It scrolls once it is whole, which a keyboard can only do from inside it.
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a box that scrolls has to take the focus.
        tabIndex={0}
        aria-label="Transactions in the file"
      >
        <table className="money-table money-statement">
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Description</th>
              <th scope="col">Amount</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row, i) => (
              <tr key={i}>
                <td>{dayText(row.on)}</td>
                <td>{shownName(row.description)}</td>
                <td>{money(row.cents, currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {!isWhole && rows.length > first && <ShowRows onShow={() => setWhole(true)} box={box} />}
      {(isWhole || rows.length <= first) && absent > 0 && (
        <p className="money-note">
          {countOf(absent, 'more transaction')} {absent === 1 ? 'is' : 'are'} in the file, too many to show here.
        </p>
      )}
    </>
  );
}

function ShowRows({ onShow, box }: { onShow: () => void; box: RefObject<HTMLElement | null> }): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  useFocusAfter(button, () => box.current);
  return <Button ref={button} size="sm" variant="ghost" label="Show more rows" onClick={onShow} />;
}

/** The lines that are left out, each with its reason. Some are no transactions at all, such as a balance. */
function Skipped({ preview, all }: { preview: PreviewReply; all: number }): ReactNode {
  const { skipped, leftOut } = preview;
  if (all === 0) return null;
  return (
    <details className="money-skipped" open={skipped.length <= 5}>
      <summary>{countOf(all, 'line')} left out</summary>
      <ul>
        {skipped.map(({ line, why }, i) => (
          <li key={i}>
            Line {line}: {why}
          </li>
        ))}
        {leftOut && leftOut.skipped > 0 && <li>and {leftOut.skipped} more</li>}
      </ul>
    </details>
  );
}
