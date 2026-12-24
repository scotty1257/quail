import { type RefObject, useEffect, useState } from 'react';

/** A card's width before the page has measured it, and in a server render: a desktop column. */
const UNMEASURED_PX = 640;

/** An element's width in CSS pixels, following it as the column resizes: a card draws itself to fit. */
export function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(UNMEASURED_PX);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const watch = new ResizeObserver(([entry]) => {
      const next = Math.round(entry.contentRect.width);
      if (next > 0) setWidth(next);
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref]);
  return width;
}
