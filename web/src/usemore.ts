import { type RefObject, useEffect, useLayoutEffect, useState } from 'react';

/** Whether a box holds more than fits its width, and whether some of it is still past its end. */
export interface SidewaysRoom {
  wider: boolean;
  more: boolean;
}

const FITS: SidewaysRoom = { wider: false, more: false };

/** Read from the box's own widths. A pixel of slack, since a browser rounds them apart by a fraction. */
function roomOf({ scrollLeft, scrollWidth, clientWidth }: HTMLElement): SidewaysRoom {
  const hidden = scrollWidth - clientWidth;
  return { wider: hidden > 1, more: hidden - scrollLeft > 1 };
}

/**
 * Follows a box that scrolls sideways, so its end can fade while there is more to see (app.css, [data-more]): most
 * systems draw no scroll bar until the box moves, and a sum cut at its edge would read as a whole, different one. It
 * is read again when the page draws the box, when the box or what is in it changes size, and once the fonts are in.
 */
export function useSidewaysRoom(ref: RefObject<HTMLElement | null>): SidewaysRoom {
  const [room, setRoom] = useState(FITS);
  const read = () => {
    if (!ref.current) return;
    const now = roomOf(ref.current);
    setRoom((was) => (was.wider === now.wider && was.more === now.more ? was : now));
  };
  useLayoutEffect(read);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `read` only uses the ref and the setter, which never change.
  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    box.addEventListener('scroll', read, { passive: true });
    void document.fonts?.ready.then(read);
    const watch = typeof ResizeObserver === 'function' ? new ResizeObserver(read) : undefined;
    watch?.observe(box);
    for (const child of Array.from(box.children)) watch?.observe(child);
    return () => {
      box.removeEventListener('scroll', read);
      watch?.disconnect();
    };
  }, [ref]);
  return room;
}
