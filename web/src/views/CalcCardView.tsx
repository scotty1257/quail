import { type ReactNode, useMemo } from 'react';
import type { MergedCalcCard } from '../../../src/interaction/card';
import { calcView } from '../cards';
import { MathView } from '../math';
import { CardFrame, type CardSlot, LeftOut } from './CardFrame';

/** One calculation, or the several that followed one another, typeset: each expression, then what it came to. */
export function CalcCardView({ card, slot }: { card: MergedCalcCard; slot: CardSlot }): ReactNode {
  const view = useMemo(() => calcView(card), [card]);
  return (
    <CardFrame name={view.name} slot={slot} foot={view.left && <LeftOut text={view.left} />}>
      <ol className="card-calc" data-many={view.lines.length > 1 ? '' : undefined}>
        {view.lines.map((line, i) => (
          <li key={i} className="card-calc-line">
            <span className="card-calc-expression">
              <MathView tex={line.expression} display={false} />
            </span>
            <span className="card-calc-result">
              <MathView tex={line.result} display={false} />
            </span>
          </li>
        ))}
      </ol>
    </CardFrame>
  );
}
