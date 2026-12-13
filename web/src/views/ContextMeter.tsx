import { Text } from '@astryxdesign/core/Text';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { memo, type ReactNode } from 'react';
import { contextMeter } from '../context';
import { MeterBar } from '../pixel/MeterBar';

/**
 * How full the context is, beside the egg in the chat area's corner: the tokens the engine counts in the
 * conversation out of the model's window, then the pixel bar. Nothing until the engine has a count. Without a
 * window from the engine it is the count alone.
 *
 * The count comes first and the bar last, against Share, so the bar keeps its place when the count gains a digit.
 *
 * To a screen reader it is one picture whose name is the whole sentence: the count in full and what quail does about
 * it. The tooltip (hover, focus, tap) shows the same words, and Astryx gives a trigger no description when the
 * tooltip repeats its `aria-label`, so the count is read once. A `meter` role would read it twice: once as the
 * range's value and again from the tooltip.
 *
 * Its props are the three numbers, and it is memoised, so the frames of a streaming reply do not draw it again.
 */
export const ContextMeter = memo(function ContextMeter({
  used,
  limit,
  compactAt,
}: {
  used?: number;
  limit?: number;
  compactAt?: number;
}): ReactNode {
  const view = contextMeter({ contextUsed: used, contextLimit: limit, contextCompactAt: compactAt });
  if (!view) return null;
  return (
    <Tooltip content={view.tip} placement="below" alignment="end" hasHoverIndication={false}>
      <div
        className="context-meter"
        role="img"
        aria-label={view.tip}
        // Focusable so a keyboard reaches the tooltip, the only place the count shows when the corner is narrow.
        // biome-ignore lint/a11y/noNoninteractiveTabindex: see above; it has no action, only a value to read.
        tabIndex={0}
      >
        <span className="context-count">
          <Text type="supporting">{view.text}</Text>
        </span>
        {view.lit !== undefined && <MeterBar lit={view.lit} notch={view.notch} className="meter-sm" />}
      </div>
    </Tooltip>
  );
});
