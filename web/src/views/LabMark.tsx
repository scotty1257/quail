import type { ReactNode } from 'react';
import { markFill } from '../labmarks';
import { labMark } from '../modelpicker';

/** The mark's size on a model's row, in px: the spec's 20, level with the name and the id under it. */
const SIZE = 20;

/**
 * A lab's mark at the start of a model's row, in the lab's own colours, so a long list reads by maker at a glance.
 * A lab with no mark (an unknown one, or a vendor the table lacks) gets a plain ring in the muted colour, never a
 * broken image. A picture mark (Ornith's mascot) fills the 24 by 24 frame. A path with a dark shade is filled by style, since a fill attribute can't hold light-dark(). Both are
 * decoration: the row's facts already name the lab, so a screen reader skips them.
 */
export function LabMark({ lab, size }: { lab: string; size?: number }): ReactNode {
  const mark = labMark(lab);
  if (!mark) return <span className="lab-mark-none" aria-hidden="true" />;
  // A size other than the row's (the status line's 16px icon) overrides the stylesheet's 20px as well as the attributes.
  const box = size === undefined ? undefined : { inlineSize: size, blockSize: size };
  return (
    <svg
      className="lab-mark"
      viewBox={mark.viewBox}
      width={size ?? SIZE}
      height={size ?? SIZE}
      style={box}
      aria-hidden="true"
      focusable="false"
    >
      {mark.image && <image href={mark.image} width="24" height="24" />}
      {mark.paths.map((p) => (
        <path
          key={p.d}
          d={p.d}
          fill={p.fill}
          fillRule={p.fillRule}
          style={p.dark === undefined ? undefined : { fill: markFill(p) }}
        />
      ))}
    </svg>
  );
}
