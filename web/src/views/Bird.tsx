import type { ReactNode } from 'react';
import { Quail } from '../pixel/Art';
import { Egg } from '../pixel/Egg';
import { Sprite } from '../pixel/Sprite';

/**
 * The bird's sizes, as multiples of its 20 by 16 art grid: sm is 2x (40 by 32 px, the collapsed rail and the phone
 * bar), md 3x (60 by 48, the sidebar heading). Anywhere larger draws the quail made for that size (pixel/quail.ts).
 */
export type BirdSize = 'sm' | 'md';

/**
 * The small pixel quail at one of two whole-multiple sizes, so its edges stay hard. It is decoration (the name next to it
 * says what it is), so it is hidden from screen readers. The sizes live in the Frame section of app.css. With
 * `pecking` the head bobs, to show the conversation on screen is working.
 */
export function Bird({ size = 'sm', pecking = false }: { size?: BirdSize; pecking?: boolean }): ReactNode {
  return <Sprite className={pecking ? `bird-${size} bird-pecking` : `bird-${size}`} />;
}

/**
 * The large quail of the start screens with the egg beside it, drawn at the same pixel size and standing on
 * the same line, as the terminal's header card has them. Only the sign-in card shows them together: it has no chat
 * area whose corner could hold the egg.
 */
export function BirdAndEgg(): ReactNode {
  return (
    <div className="bird-and-egg">
      <Quail className="quail-lg" />
      <Egg className="egg-md" mode="still" />
    </div>
  );
}

/**
 * The still egg in the top right corner of the chat area, 2x. In a conversation it has a slim row of its own above
 * the transcript, so no text scrolls under it at any width and it stays below the phone's top bar. Home's column
 * has nothing in that corner (the bird stands on its left edge), so with `over` the row takes no height and the
 * column still centres in the whole main area. A conversation puts its own actions (the Share menu) before the egg.
 */
export function ChatCorner({ over = false, children }: { over?: boolean; children?: ReactNode }): ReactNode {
  return (
    <div className={over ? 'chat-corner chat-corner-over' : 'chat-corner'}>
      {children}
      <Egg className="egg-sm" mode="still" />
    </div>
  );
}
