import type { ReactNode } from 'react';
import { labMark } from '../modelpicker';

/** The mark's size on a model's row, in px: the spec's 20, level with the name and the id under it. */
const SIZE = 20;

/**
 * A lab's mark at the start of a model's row, in the lab's own colours, so a long list reads by maker at a glance.
 * A lab with no mark (an unknown one, or a vendor the table lacks) gets a plain circle in the border colour, never a
 * broken image. Both are decoration: the row's facts already name the lab, so a screen reader skips them.
 */
export function LabMark({ lab }: { lab: string }): ReactNode {
  const mark = labMark(lab);
  if (!mark) return <span className="lab-mark-none" aria-hidden="true" />;
  return (
    <svg className="lab-mark" viewBox={mark.viewBox} width={SIZE} height={SIZE} aria-hidden="true" focusable="false">
      {mark.paths.map((p) => (
        <path key={p.d} d={p.d} fill={p.fill} fillRule={p.fillRule} />
      ))}
    </svg>
  );
}
