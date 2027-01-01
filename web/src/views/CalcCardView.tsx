import { type ReactNode, useMemo, useRef } from 'react';
import type { CalcCard } from '../../../src/interaction/card';
import { calcView } from '../cards';
import { MathView } from '../math';
import { useSidewaysRoom } from '../usemore';
import { CardFrame, type CardSlot, LeftOut, LIST_ROLE } from './CardFrame';

/**
 * What was worked out, or a graph's formula, on one line: one wider than its card scrolls, and then the keyboard can
 * reach it too.
 */
export function Expression({ tex }: { tex: string }): ReactNode {
  const box = useRef<HTMLElement>(null);
  const { wider, more } = useSidewaysRoom(box);
  return (
    <section
      className="card-calc-expression"
      ref={box}
      data-more={more ? '' : undefined}
      tabIndex={wider ? 0 : undefined}
      aria-label={wider ? 'Expression' : undefined}
    >
      <MathView tex={tex} display={false} />
    </section>
  );
}

/** One calculation, or the several that followed one another, typeset: each expression, then what it came to. */
export function CalcCardView({ card, slot }: { card: CalcCard; slot: CardSlot }): ReactNode {
  const view = useMemo(() => calcView(card), [card]);
  return (
    <CardFrame name={view.name} slot={slot} foot={view.left && <LeftOut text={view.left} />}>
      <ol className="card-calc" role={LIST_ROLE} data-many={view.lines.length > 1 ? '' : undefined}>
        {view.lines.map((line, i) => (
          <li key={i} className="card-calc-line">
            <Expression tex={line.expression} />
            <span className="card-calc-result">
              <MathView tex={line.result} display={false} />
            </span>
          </li>
        ))}
      </ol>
    </CardFrame>
  );
}
