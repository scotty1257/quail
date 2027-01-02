import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react';
import { useFrame, useReducedMotion } from '../pixel/frame';
import { artLayout, drawMeadow, MEADOW_PX, type MeadowFrame } from '../pixel/meadow';
import { useTheme, useThemeName } from '../theme';

/** Thirty frames a second: enough for whole-pixel steps to read as wind, and half what most screens ask for. */
const FRAMES_A_SECOND = 30;

/** How fast the grass and the birds take to the pointer and let go of it, and follow it, in shares a second. */
const TAKE_TO = 4;
const FOLLOW = 10;
/** The strength under which the pointer no longer moves anything by a pixel. */
const LET_GO = 0.02;

/** What the canvas shows and what it eases between one frame and the next. */
interface Meadow {
  frame: MeadowFrame;
  /** Where the pointer is in the window, in CSS pixels; none when it has left. */
  pointerAt?: { x: number; y: number };
  isSending: boolean;
  /** Quail sleeps beside the greeting, so neither it nor its chicks walk here. */
  isAsleep: boolean;
  /** The clock's time when the last send began. */
  sentAt?: number;
}

/** Fits the canvas to the page it is in, and says where the page's words are. */
function measure(canvas: HTMLCanvasElement, meadow: Meadow): void {
  const stage = canvas.closest('.home-stage');
  if (!stage) return;
  const layout = artLayout(
    stage.getBoundingClientRect(),
    wordsOf(stage).map((el) => el.getBoundingClientRect()),
  );
  meadow.frame = { ...meadow.frame, ...layout };
  // Setting either clears the canvas, so only a new size does.
  if (canvas.width !== layout.width) canvas.width = layout.width;
  if (canvas.height !== layout.height) canvas.height = layout.height;
  canvas.style.setProperty('--meadow-w', String(layout.width));
  canvas.style.setProperty('--meadow-h', String(layout.height));
}

/** What the meadow keeps clear of: home's bird, greeting, composer and chips. Its heading is for screen readers. */
const wordsOf = (stage: Element): Element[] =>
  [...(stage.querySelector('.home')?.children ?? [])].filter((el) => !el.matches('.sr-only'));

/** The pointer the scene sees after `seconds` more: it eases in where the pointer is, follows it, and eases out. */
function easePointer(
  before: MeadowFrame['pointer'],
  at: { x: number; y: number } | undefined,
  seconds: number,
): MeadowFrame['pointer'] {
  const share = (rate: number) => Math.min(1, Math.max(0, seconds) * rate);
  const strength = (before?.strength ?? 0) + ((at ? 1 : 0) - (before?.strength ?? 0)) * share(TAKE_TO);
  if (!at) return before && strength > LET_GO ? { ...before, strength } : undefined;
  const from = before ?? at;
  return {
    x: from.x + (at.x - from.x) * share(FOLLOW),
    y: from.y + (at.y - from.y) * share(FOLLOW),
    strength,
  };
}

/** The pointer in art pixels from the canvas's corner; undefined when it is not over the page. */
function pointerOn(canvas: HTMLCanvasElement, at: Meadow['pointerAt']): { x: number; y: number } | undefined {
  if (!at) return undefined;
  const box = canvas.getBoundingClientRect();
  if (at.x < box.left || at.x >= box.right || at.y < box.top || at.y >= box.bottom) return undefined;
  return { x: (at.x - box.left) / MEADOW_PX, y: (at.y - box.top) / MEADOW_PX };
}

function paint(canvas: HTMLCanvasElement, { frame, isAsleep }: Meadow): void {
  const g = canvas.getContext('2d');
  if (!g) return;
  g.clearRect(0, 0, frame.width, frame.height);
  drawMeadow(frame, (x, y, w, h, color, part, alpha) => {
    if (isAsleep && (part === 'quail' || part === 'chick')) return;
    g.globalAlpha = alpha;
    g.fillStyle = color;
    g.fillRect(x, y, w, h);
  });
}

/**
 * The meadow behind home (pixel/meadow.ts) on a canvas that fills the main area, first in `.home-stage` with `.home`
 * after it. It is decoration: hidden from screen readers, and presses go through it. `sending` is whether a
 * conversation is being opened; each time it turns true a gust crosses the grass and the birds take off, whatever
 * becomes of the send. `asleep` is whether quail sleeps beside the greeting: it is not here then. Under Reduce Motion it is one still picture that answers neither the pointer nor a send.
 */
export function HomeMeadow({ sending, asleep = false }: { sending: boolean; asleep?: boolean }): ReactNode {
  const canvas = useRef<HTMLCanvasElement>(null);
  const theme = useTheme();
  const name = useThemeName();
  const isStill = useReducedMotion();
  const time = useFrame(1000 / FRAMES_A_SECOND) / FRAMES_A_SECOND;
  const meadow = useRef<Meadow>({
    frame: { width: 0, height: 0, theme, name, time },
    isSending: false,
    isAsleep: asleep,
  });

  // Before the frame below, so the first picture is the right size. The canvas is drawn here too, not through a
  // render, so a page being resized never shows a frame of the old size.
  useLayoutEffect(() => {
    const el = canvas.current;
    const stage = el?.closest('.home-stage');
    if (!el || !stage) return;
    measure(el, meadow.current);
    if (typeof ResizeObserver !== 'function') return;
    const watch = new ResizeObserver(() => {
      measure(el, meadow.current);
      paint(el, meadow.current);
    });
    for (const part of [stage, ...wordsOf(stage)]) watch.observe(part);
    return () => watch.disconnect();
  }, []);

  // The canvas takes no presses, so the pointer is followed on the window. Leaving the window, or lifting a finger,
  // is a pointerout to no element.
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      meadow.current.pointerAt = { x: e.clientX, y: e.clientY };
    };
    const onOut = (e: PointerEvent) => {
      if (!e.relatedTarget) meadow.current.pointerAt = undefined;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerout', onOut);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerout', onOut);
    };
  }, []);

  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const now = meadow.current;
    if (isStill) now.sentAt = undefined;
    else if (sending && !now.isSending) now.sentAt = time;
    now.isSending = sending;
    now.isAsleep = asleep;
    now.frame = {
      ...now.frame,
      theme,
      name,
      time,
      pointer: isStill
        ? undefined
        : easePointer(now.frame.pointer, pointerOn(el, now.pointerAt), time - now.frame.time),
      sinceSend: now.sentAt === undefined ? undefined : time - now.sentAt,
    };
    paint(el, now);
  }, [theme, name, time, isStill, sending, asleep]);

  // biome-ignore lint/a11y/noAriaHiddenOnFocusable: a canvas with no tabindex takes no focus; the rule counts every canvas as if it did.
  return <canvas ref={canvas} className="home-meadow" aria-hidden="true" />;
}
