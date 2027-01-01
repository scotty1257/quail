import { Text } from '@astryxdesign/core/Text';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { memo, type ReactNode, type RefObject, useId } from 'react';
import { keepPressOffTheBox } from '../composer';
import { contextMeter, UNMEASURED_METER } from '../context';
import {
  RING_BOX,
  RING_RADIUS,
  RING_TICK_GAP,
  RING_TICK_WIDTH,
  RING_TRACK_WIDTH,
  RING_WIDTH,
  ringColour,
  tickCut,
  tickLine,
} from '../contextring';
import { meterPalette } from '../pixel/meter';
import { useTheme, useThemeName } from '../theme';

/**
 * How full the context is, in the composer's footer just before Send: a small ring that fills clockwise from the top
 * as the conversation uses the model's window, its colour stepping from green through amber to red, with a tick where
 * quail summarises the conversation. Nothing until the engine has a count. Without a window from the engine there is
 * nothing for a ring to be a share of, so it is the short count instead ("12.4k tokens").
 *
 * It is a button that opens where the context goes (SessionContextMenu, whose Popover owns the press). The ring has no
 * words beside it: the count in full and what quail does about it are its tooltip (hover and focus). To a screen
 * reader the button's name is that sentence, and Astryx gives a trigger no description when the tooltip repeats its
 * `aria-label`, so the count is read once.
 *
 * Its props are the three numbers, a ref and two flags, and it is memoised, so the frames of a streaming reply do not
 * draw it again.
 */
export const ContextMeter = memo(function ContextMeter({
  used,
  limit,
  compactAt,
  buttonRef,
  asked = false,
  open = false,
}: {
  used?: number;
  limit?: number;
  compactAt?: number;
  /** The button's ref, for the menu that opens at it and owns its toggle. */
  buttonRef?: RefObject<HTMLButtonElement | null>;
  /** The owner asked for the breakdown (/context), so there is a button for it even before the first count. */
  asked?: boolean;
  /** The menu is open: it says all the tooltip does and stands where the tooltip would. */
  open?: boolean;
}): ReactNode {
  const view =
    contextMeter({ contextUsed: used, contextLimit: limit, contextCompactAt: compactAt }) ??
    (asked ? UNMEASURED_METER : undefined);
  if (!view) return null;
  return (
    // Above: the composer sits at the foot of the window, with no room below it.
    <Tooltip content={view.tip} placement="above" alignment="end" hasHoverIndication={false} isEnabled={!open}>
      <button
        ref={buttonRef}
        type="button"
        className="context-meter"
        aria-label={view.tip}
        // The press is the menu's: it leaves the message box, and a phone's keyboard, alone.
        onClick={keepPressOffTheBox}
      >
        {view.limit !== undefined && view.fill !== undefined ? (
          <ContextRing used={view.used} limit={view.limit} fill={view.fill} tick={view.tick} />
        ) : (
          <span className="context-count">
            <Text type="supporting">{view.text}</Text>
          </span>
        )}
      </button>
    </Tooltip>
  );
});

/**
 * The ring: the thin track all the way round, then the fill at full width from twelve o'clock in its colour step,
 * then the tick. The fill is a dash of a circle measured as 100 long (pathLength), turned to start at the top. The
 * tick sits in a cut through the track and the fill (a mask, so the cut shows the glass behind the ring, whatever it
 * is), inside the ring's band. It is decoration here: the element around it says the count to a screen reader.
 */
function ContextRing({
  used,
  limit,
  fill,
  tick,
}: {
  used: number;
  limit: number;
  fill: number;
  tick?: number;
}): ReactNode {
  const theme = useTheme();
  const name = useThemeName();
  // An id a url() reference can name as written: React's ids carry characters a fragment would need escaped.
  const cutId = `context-ring-cut-${useId().replace(/[^\w-]/g, '')}`;
  const middle = RING_BOX / 2;
  const circle = { cx: middle, cy: middle, r: RING_RADIUS, fill: 'none' };
  const line = tick === undefined ? undefined : tickLine(tick);
  const cut = tick === undefined ? undefined : tickCut(tick);
  return (
    <svg className="context-ring" viewBox={`0 0 ${RING_BOX} ${RING_BOX}`} aria-hidden="true" focusable="false">
      {cut && (
        <mask id={cutId} maskUnits="userSpaceOnUse" x="0" y="0" width={RING_BOX} height={RING_BOX}>
          <rect width={RING_BOX} height={RING_BOX} fill="white" />
          <line {...cut} stroke="black" strokeWidth={RING_TICK_WIDTH + 2 * RING_TICK_GAP} />
        </mask>
      )}
      <g mask={cut && `url(#${cutId})`}>
        <circle {...circle} stroke={meterPalette(theme, name).track} strokeWidth={RING_TRACK_WIDTH} />
        <circle
          {...circle}
          strokeWidth={RING_WIDTH}
          stroke={ringColour(used, limit, theme, name)}
          pathLength={100}
          strokeDasharray={`${(fill * 100).toFixed(2)} 100`}
          transform={`rotate(-90 ${middle} ${middle})`}
        />
      </g>
      {line && <line className="context-ring-tick" {...line} strokeWidth={RING_TICK_WIDTH} />}
    </svg>
  );
}
