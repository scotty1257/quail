import type { ReactNode } from 'react';
import type { MergedCard } from '../../../src/interaction/card';
import type { TickTodo } from '../ticks';
import { CalcCardView } from './CalcCardView';
import { CardFrame, type CardSlot, type FileOpener } from './CardFrame';
import { ClockCardView } from './ClockCardView';
import { type ReaderClock, useCardClock } from './FinanceParts';
import { JsonCardView } from './JsonCardView';
import { ListCardView } from './ListCardView';
import { MatchesCardView } from './MatchesCardView';
import { PageCardView } from './PageCardView';
import { ProblemsCardView } from './ProblemsCardView';
import { TableCardView } from './TableCardView';

/**
 * A tool result's card, by its kind. Everything in it came from outside (a web page, an MCP server, a command), so
 * the views draw it as text alone, and link only addresses that are http(s).
 */
export function CardView({
  card,
  slot,
  now,
  locale,
  timeZone,
  openerFor,
  onTick,
}: {
  card: MergedCard['card'];
  slot: CardSlot;
  /** Opens a path of a matches or problems card in the Changes pane, where this turn changed it. */
  openerFor?: FileOpener;
  onTick?: TickTodo;
} & ReaderClock): ReactNode {
  const clock = useCardClock({ now, locale, timeZone });
  switch (card.kind) {
    case 'table':
      return <TableCardView card={card} slot={slot} />;
    case 'calc':
      return <CalcCardView card={card} slot={slot} />;
    case 'page':
      return <PageCardView pages={[card]} slot={slot} locale={locale} />;
    case 'pages':
      return <PageCardView pages={card.pages} slot={slot} locale={locale} />;
    case 'list':
      return <ListCardView card={card} slot={slot} clock={clock} onTick={onTick} />;
    case 'matches':
      return <MatchesCardView card={card} slot={slot} openerFor={openerFor} />;
    case 'problems':
      return <ProblemsCardView card={card} slot={slot} openerFor={openerFor} />;
    case 'json':
      return <JsonCardView card={card} slot={slot} />;
    case 'clock':
      return <ClockCardView card={card} slot={slot} clock={clock} />;
    case 'graph':
      return (
        <CardFrame name="Graph" slot={slot}>
          <p>Graph of {card.formulas.join('; ')}</p>
        </CardFrame>
      );
  }
}
