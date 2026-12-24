import { type ReactNode, useMemo } from 'react';
import type { ClockCard } from '../../../src/interaction/card';
import { clockView } from '../cards';
import type { CardClock } from '../weather';
import { CardFrame, type CardSlot, LIST_ROLE } from './CardFrame';

/** The moment quail looked, on the reader's clock and on the one he asked about, side by side. It does not tick. */
export function ClockCardView({ card, slot, clock }: { card: ClockCard; slot: CardSlot; clock: CardClock }): ReactNode {
  const view = useMemo(() => clockView(card, clock), [card, clock]);
  return (
    <CardFrame name={view.name} slot={slot}>
      <ul className="card-clock" role={LIST_ROLE}>
        {view.zones.map((zone, i) => (
          <li key={i} className="card-clock-zone">
            <span className="card-clock-place">{zone.label}</span>
            <time className="card-clock-time" dateTime={new Date(card.at).toISOString()}>
              {zone.time}
            </time>
            <p className="card-clock-day">
              {zone.day}
              {zone.tag && <span className="card-clock-tag">{zone.tag}</span>}
            </p>
            {zone.apart && <p className="tool-card-quiet">{zone.apart}</p>}
          </li>
        ))}
      </ul>
      {view.age && <p className="card-clock-age">{view.age}</p>}
    </CardFrame>
  );
}
