import { type ReactNode, useMemo, useRef, useState } from 'react';
import { withGlyph } from '../../../src/interaction/financewords';
import type { PriceMove } from '../finance';
import { useWidth } from '../usewidth';
import type { CardClock } from '../weather';

/** What the quote and the company cards (QuoteView, CompanyView) share: their frame, clock, tabs and change. */

/** The card's width under which it stacks as on a phone. */
const NARROW_PX = 520;

/** What every finance view is given beside its result: the reader's clock, which a test passes. */
export type ReaderClock = Partial<CardClock>;

/** The reader's clock for a card, read once when it is drawn: it decides how old the prices are and if they are today's. */
export function useCardClock({ now, locale, timeZone }: ReaderClock): CardClock {
  const [mounted] = useState(Date.now);
  const at = now ?? mounted;
  return useMemo(() => ({ now: at, locale, timeZone }), [at, locale, timeZone]);
}

/** The frame every finance card shares: what a screen reader hears of its drawing, and the card, told when narrow. */
export function FinanceFigure({
  summary,
  children,
}: {
  summary: string;
  children: (narrow: boolean) => ReactNode;
}): ReactNode {
  const figure = useRef<HTMLElement>(null);
  const narrow = useWidth(figure) < NARROW_PX;
  return (
    <figure className="finance" ref={figure} data-narrow={narrow ? '' : undefined}>
      <figcaption className="sr-only">{summary}</figcaption>
      <div className="finance-card">{children(narrow)}</div>
    </figure>
  );
}

/** A move in price: its arrow and size in its colour, then what it is measured over. */
export function MoveText({ move }: { move: PriceMove }): ReactNode {
  return (
    <>
      <b className="finance-move" data-tone={move.tone}>
        {withGlyph(move.tone, move.text)}
      </b>{' '}
      {move.when}
    </>
  );
}

/** A row of buttons that choose one thing to show: a range, or years and quarters. */
export function FinanceTabs<T extends string>({
  label,
  tabs,
  chosen,
  onChoose,
}: {
  label: string;
  tabs: readonly { key: T; label: string; said?: string }[];
  chosen: T | undefined;
  onChoose: (key: T) => void;
}): ReactNode {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings a form's frame and legend to three buttons in a row.
    <div className="finance-tabs" role="group" aria-label={label}>
      {tabs.map((tab) => (
        <button
          type="button"
          key={tab.key}
          className="finance-tab-button"
          aria-pressed={tab.key === chosen}
          aria-label={tab.said}
          onClick={() => onChoose(tab.key)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}
