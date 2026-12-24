import { type ReactNode, useMemo } from 'react';
import type { MatchesCard } from '../../../src/interaction/card';
import { matchesView } from '../cards';
import { MarkedInOrder } from '../inorder';
import { CardFrame, CardPath, type CardSlot, type FileOpener, LeftOut, LIST_ROLE } from './CardFrame';

/** What a search found: each file, then its lines by number with what matched marked in them. */
export function MatchesCardView({
  card,
  slot,
  openerFor,
}: {
  card: MatchesCard;
  slot: CardSlot;
  openerFor?: FileOpener;
}): ReactNode {
  const view = useMemo(() => matchesView(card), [card]);
  return (
    <CardFrame
      name={view.name}
      slot={slot}
      foot={view.left.length > 0 && view.left.map((text) => <LeftOut key={text} text={text} />)}
    >
      {view.files.map((file, f) => (
        <div key={f} className="card-match-file">
          <p className="card-match-head">
            <CardPath text={file.path} onOpen={openerFor?.(file.path)} />
            <span className="tool-card-quiet">{file.count}</span>
          </p>
          <ol className="card-match-lines" role={LIST_ROLE}>
            {file.lines.map(({ line, parts }, i) => (
              <li key={i} className="card-match-line">
                <span className="card-match-number">{line}</span>
                <span className="card-match-text">
                  <MarkedInOrder parts={parts} />
                </span>
              </li>
            ))}
          </ol>
        </div>
      ))}
    </CardFrame>
  );
}
