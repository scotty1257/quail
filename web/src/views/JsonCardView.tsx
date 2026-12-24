import { Button } from '@astryxdesign/core/Button';
import { type ReactNode, useMemo, useRef, useState } from 'react';
import type { JsonCard } from '../../../src/interaction/card';
import { JSON_PAGE, type JsonNode, jsonTree } from '../cards';
import { NavArrowRight } from '../icons';
import { useSidewaysRoom } from '../usemore';
import { CardFrame, type CardSlot } from './CardFrame';

/**
 * A value's name, and the colon after it. An empty name shows its quotes, or the colon would stand alone. The name and
 * the value are each set apart (bdi): two Hebrew ones would change places, as one phrase.
 */
function Key({ name }: { name?: string }): ReactNode {
  if (name === undefined) return null;
  return (
    <>
      <bdi className="card-json-key">{name || '""'}</bdi>
      <span className="card-json-mark">:</span>{' '}
    </>
  );
}

/**
 * A list or an object, which opens to what it holds. Its children are first drawn when it opens, and then
 * JSON_PAGE at a time: the largest card holds tens of thousands of values, too many to draw at once.
 */
function Branch({ node, startsOpen = false }: { node: JsonNode; startsOpen?: boolean }): ReactNode {
  const [drawn, setDrawn] = useState(startsOpen);
  const [shown, setShown] = useState(JSON_PAGE);
  const total = node.children.length;
  const next = Math.min(JSON_PAGE, total - shown);
  return (
    <details open={startsOpen} onToggle={(e) => e.currentTarget.open && setDrawn(true)}>
      <summary className="card-json-branch">
        <NavArrowRight className="card-json-chevron" aria-hidden="true" />
        <Key name={node.key} />
        <span className="card-json-mark">{node.text}</span> <span className="card-json-size">{node.size}</span>
      </summary>
      {drawn && (
        <div className="card-json-inside">
          {node.children.slice(0, shown).map((child, i) => (
            <Value key={i} node={child} />
          ))}
          {total > JSON_PAGE && (
            // The same button once all are shown, so the focus on it has somewhere to stay.
            <Button
              size="sm"
              variant="ghost"
              label={next > 0 ? `Show ${next} more` : `Show the first ${JSON_PAGE}`}
              onClick={() => setShown(next > 0 ? shown + next : JSON_PAGE)}
            />
          )}
        </div>
      )}
    </details>
  );
}

function Value({ node, startsOpen }: { node: JsonNode; startsOpen?: boolean }): ReactNode {
  if (node.children.length > 0) return <Branch node={node} startsOpen={startsOpen} />;
  return (
    <div className="card-json-leaf">
      <Key name={node.key} />
      <bdi className="card-json-value" data-type={node.type}>
        {node.text}
      </bdi>
    </div>
  );
}

/** A command's JSON as a tree, opened at its top. */
export function JsonCardView({ card, slot }: { card: JsonCard; slot: CardSlot }): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const { more } = useSidewaysRoom(box);
  const tree = useMemo(() => jsonTree(card.text), [card]);
  return (
    <CardFrame name="JSON" slot={slot}>
      <div className="card-json" ref={box} data-more={more ? '' : undefined}>
        <Value node={tree} startsOpen />
      </div>
    </CardFrame>
  );
}
