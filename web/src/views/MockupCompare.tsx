import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { type ReactNode, useEffect, useRef } from 'react';
import { WIDTHS } from '../../../src/mockup/limits';
import { Xmark } from '../icons';
import { compareLayout } from '../mockup/layout';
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
}: {
  source: MockupSource;
  set: string;
  onClose: () => void;
}): ReactNode {
  const summary = useMockups(source);
  const [measure, available] = useWidth();
  const close = useRef<HTMLDivElement>(null);
  const set = summary?.sets.find((s) => s.name === name);
  const gone = summary !== undefined && (!set || set.versions.length < 2);

  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Focus moves into the overlay, so Escape and Tab start from it.
  useEffect(() => {
    close.current?.querySelector('button')?.focus();
  }, []);

  const widths = set?.versions.map((v) => WIDTHS[v.width]) ?? [];
  const { perRow, scale } = compareLayout(widths, available);
  const rows = set ? chunk(set.versions, perRow) : [];

  return (
    <div className="mockup-compare" role="dialog" aria-label={`Compare ${name}`}>
      <div className="mockup-compare-bar">
        <h2 className="mockup-compare-title">{name}</h2>
        <div ref={close}>
          <IconButton
            size="sm"
            variant="ghost"
            label="Close Compare"
            tooltip="Close (Esc)"
            icon={<Icon icon={Xmark} />}
            onClick={onClose}
          />
        </div>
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
                  title={`Mockup ${name} ${v.letter}`}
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
