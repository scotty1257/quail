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
 * The top row of a conversation's chat area: its title and its actions (the terminal and theme buttons, the Share
 * menu), in a slim row of their own above the transcript, so no text scrolls under them at any width and they stay
 * below the phone's top bar. It holds no egg: the busy line's egg is the conversation's only one.
 */
export function ChatCorner({ children }: { children?: ReactNode }): ReactNode {
  return <div className="chat-corner">{children}</div>;
}
