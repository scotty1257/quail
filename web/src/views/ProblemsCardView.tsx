import { type ReactNode, useMemo } from 'react';
import type { ProblemsCard } from '../../../src/interaction/card';
import { problemsView } from '../cards';
import { WarningTriangle, XmarkCircle } from '../icons';
import { CardFrame, CardPath, type CardSlot, type FileOpener, LeftOut, LIST_ROLE } from './CardFrame';

/** What a compiler said: how much of it, then each error and warning with where it is. */
export function ProblemsCardView({
  card,
  slot,
  openerFor,
}: {
  card: ProblemsCard;
  slot: CardSlot;
  openerFor?: FileOpener;
}): ReactNode {
  const view = useMemo(() => problemsView(card), [card]);
  return (
    <CardFrame name="Problems" slot={slot} foot={view.left && <LeftOut text={view.left} />}>
      <p className="card-problems-count">{view.count}</p>
      <ol role={LIST_ROLE}>
        {view.items.map((item, i) => {
          const Glyph = item.severity === 'error' ? XmarkCircle : WarningTriangle;
          return (
            <li key={i} className="card-problem" data-severity={item.severity}>
              <Glyph aria-hidden="true" />
              <div>
                <p>
                  <span className="card-problem-word">{item.word}:</span> <bdi>{item.message}</bdi>
                </p>
                <p className="card-problem-where">
                  <CardPath text={item.where} onOpen={openerFor?.(item.file)} />
                  {item.code && <span>{item.code}</span>}
                </p>
              </div>
            </li>
          );
        })}
      </ol>
    </CardFrame>
  );
}
