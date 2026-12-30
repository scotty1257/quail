import { Button } from '@astryxdesign/core/Button';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { localDay } from '../../../src/money/dates';
import type { ImportRecord } from '../../../src/money/types';
import { countOf } from '../../../src/util/count';
import { untilAnswered } from '../connection';
import { useFocusAfterRow } from '../focus';
import { dayText, type Shown, shownName } from '../money';
import { rowAction, rowSubjects } from '../rowname';
import { timeOfDay } from '../sessions';
import { Confirm, useConfirmedDelete } from './Confirm';
import type { Imports } from './MoneyImport';
import { ErrorLine, type Request, ResultLine } from './page';

/*
 * The statements imported lately, each with an Undo. The engine keeps the list, so an import can be undone long after
 * its result has gone from the page (MoneyImport.tsx), and one that finished after the page was left is in it too.
 */

/** "20 Dec 2026, 2:05 PM" */
const whenText = (at: number): string => `${dayText(localDay(at))}, ${timeOfDay(at)}`;

/** What the import brought: its transactions, or the balance alone when they were all there before. */
const broughtText = ({ added, balanceOn }: ImportRecord): string =>
  added === 0 && balanceOn ? `Balance of ${dayText(balanceOn)}` : countOf(added, 'transaction');

/** What undoing the import takes away, what goes back and what stays, before it is done. */
function undoQuestion({ added, removes, balanceOn }: ImportRecord, account: string): string {
  const isOne = removes === 1;
  const goes = `${countOf(removes, 'transaction')} ${isOne ? 'goes' : 'go'} from ${account}`;
  const theirs = isOne ? 'its category and note' : 'their categories and notes';
  const balance = removes > 0 ? 'Its balance' : `The balance of ${account}`;
  const stays = added - removes;
  const staying = removes > 0 ? String(stays) : countOf(stays, 'transaction');
  return [
    'Undo this import?',
    removes > 0 && `${goes}, with ${theirs}.`,
    balanceOn && `${balance} on ${dayText(balanceOn)} goes back to what it was before.`,
    stays > 0 &&
      `${staying} ${stays === 1 ? 'stays' : 'stay'}, because another import has ${stays === 1 ? 'it' : 'them'} too.`,
  ]
    .filter(Boolean)
    .join(' ');
}

const undoneText = (removed: number, account: string): string =>
  removed > 0 ? `${countOf(removed, 'transaction')} removed from ${account}.` : `The import into ${account} is undone.`;

export function ImportList({
  o,
  request,
  version,
  say,
  onUndo,
}: {
  o: Shown;
  request: Request;
  version: number;
  say: (text: string) => void;
  onUndo: Imports['undo'];
}): ReactNode {
  const [imports, setImports] = useState<ImportRecord[]>();
  const [error, setError] = useState<string>();
  const title = useRef<HTMLHeadingElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change on the page can have made or undone one.
  useEffect(() => {
    let isWanted = true;
    untilAnswered(() => request('money.imports', {})).then(
      (reply) => {
        if (!isWanted) return;
        setImports(reply.imports);
        setError(undefined);
      },
      (e: Error) => isWanted && setError(e.message),
    );
    return () => {
      isWanted = false;
    };
  }, [request, version]);
  const names = new Map(o.accounts.map((a) => [a.id, shownName(a.name)]));
  const nameOf = ({ accountId }: ImportRecord) => names.get(accountId) ?? 'the account';
  const subjects = rowSubjects((imports ?? []).map((i) => ({ name: nameOf(i), more: whenText(i.at) })));
  return (
    <section className="money-widget money-rules" aria-labelledby="money-imports-title">
      <h2 ref={title} id="money-imports-title" tabIndex={-1} className="money-widget-name">
        Imports
      </h2>
      <p className="money-note">The statements you imported last. Undo takes back what only that import brought.</p>
      <ErrorLine text={error} />
      {imports?.length === 0 && <p className="money-empty">No imports to undo.</p>}
      <ul className="money-rows">
        {imports?.map((record, i) => (
          <ImportRow
            key={record.id}
            record={record}
            account={nameOf(record)}
            subject={subjects[i]}
            onUndo={onUndo}
            onUndone={(removed) => {
              setImports((all) => all?.filter(({ id }) => id !== record.id));
              say(undoneText(removed, nameOf(record)));
            }}
            last={() => title.current}
          />
        ))}
      </ul>
    </section>
  );
}

function ImportRow({
  record,
  account,
  subject,
  onUndo,
  onUndone,
  last,
}: {
  record: ImportRecord;
  account: string;
  subject: string;
  onUndo: Imports['undo'];
  onUndone: (removed: number) => void;
  /** Takes the focus when the last row goes. */
  last: () => HTMLElement | null;
}): ReactNode {
  const row = useRef<HTMLLIElement>(null);
  const removed = useRef(0);
  const [error, setError] = useState({ text: '', nth: 0 });
  useFocusAfterRow(row, last);
  const undoing = useConfirmedDelete(
    async () => {
      removed.current = await onUndo(record.id);
    },
    () => onUndone(removed.current),
    (text) => setError((before) => ({ text, nth: before.nth + 1 })),
  );
  return (
    <li ref={row} className="money-row" data-row="import">
      <div className="money-row-words">
        <span className="money-row-name">{account}</span>
        <span className="money-row-note">
          {broughtText(record)} · {whenText(record.at)}
        </span>
      </div>
      {undoing.confirming ? (
        <Confirm
          question={undoQuestion(record, account)}
          action="Undo"
          doing="Undoing…"
          subject={subject}
          confirm={undoing}
        />
      ) : (
        <Button
          ref={undoing.askRef}
          size="sm"
          label="Undo"
          aria-label={rowAction('Undo', subject)}
          onClick={undoing.ask}
        />
      )}
      <ResultLine text={error.text} nth={error.nth} />
    </li>
  );
}
