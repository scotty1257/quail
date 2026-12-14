import type { ReactNode } from 'react';
import { Quail } from '../pixel/Art';
import { Egg } from '../pixel/Egg';
import { Sprite } from '../pixel/Sprite';

/**
 * The small pixel quail of Talk, 2x its 20 by 16 art grid (40 by 32 px), so its edges stay hard. Anywhere larger draws
 * the quail made for that size (pixel/quail.ts); the sidebar draws the logo (Logo.tsx). It is decoration, so it is
 * hidden from screen readers. Its size lives in the Frame section of app.css. With `pecking` the head bobs, to show
 * the conversation is working.
 */
export function Bird({ pecking = false }: { pecking?: boolean }): ReactNode {
  return <Sprite className={pecking ? 'bird-sm bird-pecking' : 'bird-sm'} />;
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
 * The still egg in the top right corner of a conversation's chat area, 2x. It has a slim row of its own above the
 * transcript, so no text scrolls under it at any width and it stays below the phone's top bar. A conversation puts
 * its own actions (the Share menu) before the egg. Home leaves the corner empty.
 */
export function ChatCorner({ children }: { children?: ReactNode }): ReactNode {
  return (
    <div className="chat-corner">
      {children}
      <Egg className="egg-sm" mode="still" />
    </div>
  );
}
