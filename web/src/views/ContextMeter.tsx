import { Text } from '@astryxdesign/core/Text';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import type { ReactNode } from 'react';
import { contextMeter } from '../context';
import { MeterBar } from '../pixel/MeterBar';
import type { StatusLine } from '../store';

/**
 * How full the context is, beside the egg in the chat area's corner: the pixel bar, and the tokens the last request
 * sent out of the model's window. Nothing before the first request. Without a window from the engine it is the count
 * alone. The count in whole numbers is the meter's value for a screen reader and its tooltip, which opens on hover,
 * on focus and on a tap, so it is still there where the corner has room for the bar only.
 */
export function ContextMeter({
  status,
}: {
  status: Pick<StatusLine, 'contextUsed' | 'contextLimit' | 'contextCompactAt'>;
}): ReactNode {
  const view = contextMeter(status);
  if (!view) return null;
  const count = (
    <span className="context-count">
      <Text type="supporting">{view.text}</Text>
    </span>
  );
  if (view.limit === undefined) {
    return (
      <Tooltip content={view.tip} placement="below" alignment="end" hasHoverIndication={false}>
        <div className="context-meter">{count}</div>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={view.tip} placement="below" alignment="end" hasHoverIndication={false}>
      {/* biome-ignore lint/a11y/useSemanticElements: a <meter> element draws the browser's own bar and shows no children, so it cannot hold the pixel bar and the count. */}
      <div
        className="context-meter"
        role="meter"
        aria-label="Context"
        aria-valuemin={0}
        aria-valuemax={view.limit}
        aria-valuenow={Math.min(view.used, view.limit)}
        aria-valuetext={view.label}
        // Focusable so a keyboard reaches the tooltip, the only place the count shows when the corner is narrow.
        // biome-ignore lint/a11y/noNoninteractiveTabindex: see above; a meter has no action, only a value to read.
        tabIndex={0}
      >
        <MeterBar lit={view.lit ?? 0} className="meter-sm" />
        {count}
      </div>
    </Tooltip>
  );
}
