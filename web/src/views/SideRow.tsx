import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { readSideWidth, sideDragWidth, sideKeyWidth, sideLayout, writeSideWidth } from '../sidepane';
import { browserStorage } from '../theme';

/** Whether the row is laid out right to left, where the column and the arrow keys mirror. */
function isRtl(el: Element | null): boolean {
  return !!el && getComputedStyle(el).direction === 'rtl';
}

/**
 * The conversation's row: the transcript, and with any side pane open (the 3D viewer, the changes, the terminal), a handle and the
 * column that holds them. The handle sets the column's width (dragged, or with the arrow keys, Home and End; a
 * double-click goes back to sharing the row evenly), and the width is remembered in this browser. When the row is
 * too narrow for both the transcript's and the column's minimum, the column goes under the transcript instead and
 * the handle hides. The row's element and the transcript's place in it are the same with or without panes, so
 * opening or closing a pane never remounts the transcript and the composer's draft.
 */
export function SideRow({ chat, side }: { chat: ReactNode; side: ReactNode | undefined }): ReactNode {
  const row = useRef<HTMLDivElement>(null);
  const [rowWidth, setRowWidth] = useState(0);
  const [chosen, setChosen] = useState<number | undefined>(() =>
    typeof document === 'undefined' ? undefined : readSideWidth(browserStorage()),
  );
  const drag = useRef<
    { pointer: number; startX: number; startWidth: number; rtl: boolean; moved: boolean } | undefined
  >(undefined);
  const [dragging, setDragging] = useState(false);
  const shown = side !== undefined;

  useLayoutEffect(() => {
    const el = row.current;
    if (!shown || !el) return;
    setRowWidth(el.getBoundingClientRect().width);
    const observer = new ResizeObserver(() => setRowWidth(el.getBoundingClientRect().width));
    observer.observe(el);
    return () => observer.disconnect();
  }, [shown]);

  const layout = sideLayout(rowWidth, chosen);

  const choose = useCallback((width: number | undefined, remember: boolean) => {
    setChosen(width);
    if (remember) writeSideWidth(browserStorage(), width);
  }, []);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = {
      pointer: e.pointerId,
      startX: e.clientX,
      startWidth: layout.width,
      rtl: isRtl(row.current),
      moved: false,
    };
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId || e.clientX === d.startX) return;
    d.moved = true;
    choose(sideDragWidth({ startX: d.startX, startWidth: d.startWidth, x: e.clientX, rtl: d.rtl }, layout), false);
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    drag.current = undefined;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    // Remembered once, when the drag ends, rather than on every move; a click that never moved (the first half of a
    // double-click) changes nothing.
    if (d.moved) writeSideWidth(browserStorage(), layout.width);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const width = sideKeyWidth(e, layout, isRtl(row.current));
    if (width === undefined) return;
    e.preventDefault();
    choose(width, true);
  };

  if (!shown) return <div className="conversation-only">{chat}</div>;
  const classes = ['conversation-row', layout.stacked && 'stacked', dragging && 'resizing'].filter(Boolean).join(' ');
  return (
    <div ref={row} className={classes}>
      {chat}
      {!layout.stacked && (
        // biome-ignore lint/a11y/useSemanticElements: a focusable splitter is a div with the separator role; <hr> can't take focus or keys.
        <div
          className="side-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the side panes"
          aria-valuenow={layout.width}
          aria-valuemin={layout.min}
          aria-valuemax={Math.max(layout.max, layout.min)}
          title="Drag to resize. Double-click to share the width evenly."
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onKeyDown={onKeyDown}
          onDoubleClick={() => choose(undefined, true)}
        />
      )}
      <div className="conversation-side" style={layout.stacked ? undefined : { inlineSize: `${layout.width}px` }}>
        {side}
      </div>
    </div>
  );
}
