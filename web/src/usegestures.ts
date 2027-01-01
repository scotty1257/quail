import { type PointerEvent, type RefObject, useEffect, useRef, useState } from 'react';
import type { Pinch, Pixel, Size } from './map';
import { claim, type Frame, type Gestures, type Input, type Outcome, START } from './mapgesture';

/** A drawing's step (mapgesture.ts): the state after an input, given the drawing as it is now. */
type Step<V> = (state: Gestures<V>, input: Input, frame: Frame<V>) => Outcome<V>;
type Send<V> = (input: Input) => Outcome<V>;

/**
 * The state of a drawing that pans and zooms and the one way to change it: `send` hands an input to its pure `step`
 * (web/src/mapgesture.ts) with the view as it is drawn now. The native listeners are attached once, so the newest
 * state, view and size are kept in a ref they read, and updated at once so a burst of pointer moves in one frame each
 * start from the last. `fitted` is the view until the owner moves it, and `picked` the marker that starts out picked.
 */
export function useGestures<V>(step: Step<V>, fitted: V, size: Size, picked?: string) {
  const [state, setState] = useState<Gestures<V>>({ ...START, pinned: picked });
  // `send` alone changes the state and writes it here first, so this is never behind the render's own.
  const latest = useRef({ state, fitted, size });
  latest.current = { ...latest.current, fitted, size };
  const send: Send<V> = (input) => {
    const now = latest.current;
    const out = step(now.state, input, { view: now.state.moved ?? now.fitted, size: now.size });
    if (out.state !== now.state) {
      latest.current = { ...now, state: out.state };
      setState(out.state);
    }
    return out;
  };
  return { state, view: state.moved ?? fitted, send };
}

/** A drawing's handlers for a mouse or pen that drags it. Once a drag begins it goes on outside the drawing too. */
export function dragHandlers<V>(state: Gestures<V>, send: Send<V>) {
  const onPointerUp = () => send({ kind: 'up' });
  return {
    onPointerDown: (event: PointerEvent<SVGSVGElement>) =>
      send({
        kind: 'down',
        pointer: event.pointerId,
        touch: event.pointerType === 'touch',
        button: event.button,
        x: event.clientX,
        y: event.clientY,
      }),
    onPointerMove: (event: PointerEvent<SVGSVGElement>) => {
      const was = state.drag?.moving;
      const out = send({
        kind: 'move',
        pointer: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        buttons: event.buttons,
      });
      if (!was && out.state.drag?.moving) event.currentTarget.setPointerCapture(event.pointerId);
      return out;
    },
    onPointerUp,
    onPointerCancel: onPointerUp,
  };
}

/** Ctrl or ⌘ with the wheel, and two fingers, must stop the page zooming, which React's passive listeners cannot. */
export function useNativeGestures<V>(drawing: RefObject<SVGSVGElement | null>, send: Send<V>) {
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const svg = drawing.current;
    if (!svg) return;
    const onDrawing = (clientX: number, clientY: number): Pixel => {
      const box = svg.getBoundingClientRect();
      return { x: clientX - box.left, y: clientY - box.top };
    };
    const fingers = (touches: TouchList): Pinch | undefined => {
      if (touches.length !== 2) return undefined;
      const a = onDrawing(touches[0].clientX, touches[0].clientY);
      const b = onDrawing(touches[1].clientX, touches[1].clientY);
      return { centre: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.hypot(a.x - b.x, a.y - b.y) };
    };
    const onWheel = (event: WheelEvent) =>
      claim(
        event,
        sendRef.current({
          kind: 'wheel',
          zoomKey: event.ctrlKey || event.metaKey,
          deltaY: event.deltaY,
          at: onDrawing(event.clientX, event.clientY),
        }),
      );
    const onTouchStart = (event: TouchEvent) =>
      claim(event, sendRef.current({ kind: 'fingers', pinch: fingers(event.touches) }));
    const onTouchMove = (event: TouchEvent) =>
      claim(event, sendRef.current({ kind: 'fingers-move', pinch: fingers(event.touches) }));
    const onTouchEnd = () => sendRef.current({ kind: 'fingers-up' });
    svg.addEventListener('wheel', onWheel, { passive: false });
    svg.addEventListener('touchstart', onTouchStart, { passive: false });
    svg.addEventListener('touchmove', onTouchMove, { passive: false });
    svg.addEventListener('touchend', onTouchEnd);
    svg.addEventListener('touchcancel', onTouchEnd);
    return () => {
      svg.removeEventListener('wheel', onWheel);
      svg.removeEventListener('touchstart', onTouchStart);
      svg.removeEventListener('touchmove', onTouchMove);
      svg.removeEventListener('touchend', onTouchEnd);
      svg.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [drawing]);
}
