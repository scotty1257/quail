import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { type ReactNode, useEffect, useRef } from 'react';
import { WIDTHS } from '../../../src/mockup/limits';
import { nameInOneLine } from '../../../src/util/text';
import { type Next, useFocusAfter } from '../focus';
import { Xmark } from '../icons';
import { closesCompare, compareLayout } from '../mockup/layout';
import type { MockupSource } from '../mockup/link';
import { MockupFrame } from './MockupFrame';
import { useMockups, useWidth } from './Mockups';

/**
 * All of a set's versions side by side, over the transcript column: the side column is too narrow to compare them,
 * so Compare lays them out across the transcript's width (compareLayout), each at the same readable scale with its
 * letter and Use this. Escape or Close closes it; so does the set going away. No Point here: pointing is the pane's.
 */
export function MockupCompare({
  source,
  set: name,
  onClose,
  focusAfter,
}: {
  source: MockupSource;
  set: string;
  onClose: () => void;
  /** What takes the keyboard when the Compare button that opened this has gone too: the mockups were cleared. */
  focusAfter?: Next;
}): ReactNode {
  const summary = useMockups(source);
  const [measure, available] = useWidth();
  const root = useRef<HTMLDivElement>(null);
  const set = summary?.sets.find((s) => s.name === name);
  const shown = nameInOneLine(name);
  const gone = summary !== undefined && (!set || set.versions.length < 2);

  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  // Read on the way up, after anything nearer the key has had the chance to claim it (closesCompare).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!closesCompare(e)) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Focus moves to the dialog itself, so a waiting approval card sees Escape pressed inside a dialog and leaves it
  // to Compare (escapeIsTaken in approval.ts); on close it goes back to the Compare button that opened it.
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    opener.current = document.activeElement as HTMLElement | null;
    root.current?.focus();
  }, []);
  useFocusAfter(root, () => (opener.current?.isConnected ? opener.current : focusAfter?.()));

  const widths = set?.versions.map((v) => WIDTHS[v.width]) ?? [];
  const { perRow, scale } = compareLayout(widths, available);
  const rows = set ? chunk(set.versions, perRow) : [];

  return (
    <div className="mockup-compare" role="dialog" aria-label={`Compare ${shown}`} tabIndex={-1} ref={root}>
      <div className="mockup-compare-bar">
        <h2 className="mockup-compare-title">{shown}</h2>
        <IconButton
          size="sm"
          variant="ghost"
          label="Close Compare"
          tooltip="Close (Esc)"
          icon={<Icon icon={Xmark} />}
          onClick={onClose}
        />
      </div>
      <div className="mockup-compare-body" ref={measure}>
        {rows.map((row) => (
          <div key={row.map((v) => v.letter).join('')} className="mockup-compare-row">
            {row.map((v) => (
              <figure key={v.letter} className="mockup-compare-cell">
                <figcaption className="mockup-compare-caption">
                  <span className="mockup-compare-letter">{v.letter}</span>
                  <Button
                    size="sm"
                    variant={set?.pick === v.letter ? 'secondary' : 'primary'}
                    label={set?.pick === v.letter ? `You picked ${v.letter}` : 'Use this'}
                    isDisabled={set?.pick === v.letter}
                    onClick={() => source.pick(name, v.letter)}
                  />
                </figcaption>
                <MockupFrame
                  key={`${name}\u0000${v.letter}\u0000${v.changedAt}`}
                  source={source}
                  set={name}
                  letter={v.letter}
                  changedAt={v.changedAt}
                  scale={scale}
                  title={`Mockup ${shown} ${v.letter}`}
                />
              </figure>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/** `items` in rows of `size`. */
function chunk<T>(items: T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += Math.max(1, size)) rows.push(items.slice(i, i + Math.max(1, size)));
  return rows;
}
