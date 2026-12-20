import { Fragment, type ReactNode, useId } from 'react';
import type { LabMarkPath } from '../labmarks';
import { markFill } from '../labmarks';
import { labMark } from '../modelpicker';

/** The mark's size on a model's row, in px: the spec's 20, level with the name and the id under it. */
const SIZE = 20;

/**
 * A lab's mark at the start of a model's row, in the lab's own colours, so a long list reads by maker at a glance.
 * A lab with no mark (an unknown one, or a vendor the table lacks) gets a plain ring in the muted colour, never a
 * broken image. A picture mark (Ornith's mascot) fills the 24 by 24 frame, and a path with a cut is drawn through a
 * mask that leaves the cut out. A path with a dark shade is filled by style, since a fill attribute can't hold light-dark(). Both
 * are decoration: the row's facts already name the lab, so a screen reader skips them.
 */
export function LabMark({ lab, size }: { lab: string; size?: number }): ReactNode {
  const mark = labMark(lab);
  // Each drawing's masks need ids of their own: the menu draws a lab's mark on every one of its rows, and a url(#…)
  // reference names the first element with its id. React's ids hold characters such a reference may not, so only
  // letters, digits and underscores are kept.
  const id = `lab-mark-${useId().replace(/\W/g, '')}`;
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
      {mark.paths.map((p, i) => (
        <Fragment key={p.d}>
          {p.cut && <CutMask id={`${id}-${i}`} viewBox={mark.viewBox} cut={p.cut} />}
          <path
            d={p.d}
            fill={p.fill}
            fillRule={p.fillRule}
            mask={p.cut && `url(#${id}-${i})`}
            style={p.dark === undefined ? undefined : { fill: markFill(p) }}
          />
        </Fragment>
      ))}
    </svg>
  );
}

/** The mask that cuts `cut` out of a path: the whole frame shows, but the cut shape, widened by its stroke. */
function CutMask({
  id,
  viewBox,
  cut,
}: {
  id: string;
  viewBox: string;
  cut: NonNullable<LabMarkPath['cut']>;
}): ReactNode {
  const [x, y, w, h] = viewBox.split(/[\s,]+/).map(Number);
  return (
    <mask id={id} maskUnits="userSpaceOnUse" x={x} y={y} width={w} height={h}>
      <rect x={x} y={y} width={w} height={h} fill="#fff" />
      <path d={cut.d} fill="#000" stroke="#000" strokeWidth={cut.width} strokeLinejoin="round" />
    </mask>
  );
}
