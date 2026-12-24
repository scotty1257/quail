import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { InOrder } from '../inorder';
import { useWidth } from '../usewidth';
import { COPY_REFUSED } from './MessageActions';
import { copyText } from './ShareMenu';

/** The card's width under which it is set for a phone, as the finance cards' is (FinanceParts.tsx). */
const NARROW_PX = 520;

/**
 * Where a card is drawn: an `answer` card stands in the turn as a forecast does, and a `detail` card stands in an
 * opened tool row in place of its text, which `output` is when the page still holds it.
 */
export interface CardSlot {
  place: 'answer' | 'detail';
  output?: string;
}

/**
 * The role of a card's lists, written out because Safari drops it when a list's markers are styled away, as every
 * card's are.
 */
export const LIST_ROLE = 'list';

/** Copies a tool's output. It says "Copied" with a tick for a moment, or in a sentence that the browser refused. */
function CopyOutput({ output }: { output: string }): ReactNode {
  const [state, setState] = useState<'ready' | 'copied' | 'refused'>('ready');
  useEffect(() => {
    if (state !== 'copied') return;
    const timer = setTimeout(() => setState('ready'), 1500);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = () =>
    void copyText(output).then(
      () => setState('copied'),
      () => setState('refused'),
    );
  const copied = state === 'copied';
  return (
    <>
      <p className={state === 'refused' ? 'tool-card-refused' : 'sr-only'} role="status">
        {copied ? 'Copied' : state === 'refused' ? COPY_REFUSED : ''}
      </p>
      <IconButton
        size="sm"
        variant="ghost"
        className="tool-card-copy"
        label={copied ? 'Copied' : 'Copy output'}
        tooltip={copied ? 'Copied' : 'Copy output'}
        icon={<Icon icon={copied ? 'check' : 'copy'} />}
        onClick={copy}
      />
    </>
  );
}

/**
 * The box every tool card shares, told when it is as narrow as a phone, over a foot for what the card left out and
 * what it can show more of. A detail card with its output has a quiet button at the foot's end that swaps the two and
 * is the same button either way, so the focus stays on it; the card stays in the page while its output shows, so
 * what the reader sorted or opened in it is still so when he comes back.
 */
export function CardFrame({
  name,
  slot,
  foot,
  children,
}: {
  name: string;
  slot: CardSlot;
  foot?: ReactNode;
  children: ReactNode;
}): ReactNode {
  const card = useRef<HTMLElement>(null);
  const narrow = useWidth(card) < NARROW_PX;
  const [swapped, setSwapped] = useState(false);
  const output = slot.place === 'detail' ? slot.output : undefined;
  const showing = swapped && output !== undefined;
  return (
    <section
      className="tool-card"
      ref={card}
      data-place={slot.place}
      data-narrow={narrow ? '' : undefined}
      aria-label={name}
    >
      <div hidden={showing}>{children}</div>
      {showing && (
        <section
          className="tool-card-output"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, and only a focused box scrolls by the keyboard.
          tabIndex={0}
          aria-label="Output"
        >
          {output}
        </section>
      )}
      {(foot || output !== undefined) && (
        <div className="tool-card-foot">
          {!showing && foot}
          {output !== undefined && (
            <div className="tool-card-tools">
              {showing && <CopyOutput output={output} />}
              <Button
                size="sm"
                variant="ghost"
                className="tool-card-swap"
                label={showing ? 'Show card' : 'Show output'}
                onClick={() => setSwapped(!showing)}
              />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** A card's title and, at the line's end, how much it holds. */
export function CardHead({ title, count }: { title: string; count?: string }): ReactNode {
  return (
    <div className="tool-card-head">
      <h3 className="tool-card-title">{title}</h3>
      {count && <span className="tool-card-quiet">{count}</span>}
    </div>
  );
}

/** The foot's line for what the card does not hold; nothing for a card that holds it all. */
export function LeftOut({ text }: { text?: string }): ReactNode {
  return text && <p className="tool-card-left">{text}</p>;
}

/** What opens a file in the Changes pane, for a path this turn changed; undefined for any other. */
export type FileOpener = (path: string) => (() => void) | undefined;

/** A path in a card: a button when it opens in the Changes pane, else words. */
export function CardPath({ text, onOpen }: { text: string; onOpen?: () => void }): ReactNode {
  const path = <InOrder text={text} />;
  if (!onOpen) return <span className="card-path">{path}</span>;
  return (
    <button type="button" className="card-path-button" title="Open in Changes" onClick={onOpen}>
      {path}
      <span className="sr-only">, open in Changes</span>
    </button>
  );
}
