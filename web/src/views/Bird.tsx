import type { ReactNode } from 'react';
import { Egg } from '../pixel/Egg';
import { Sprite } from '../pixel/Sprite';

/**
 * The bird's sizes, as multiples of its 20 by 16 art grid: sm is 2x (40 by 32 px, the collapsed rail and the phone
 * bar), md 3x (60 by 48, the sidebar heading), lg 6x (120 by 96, the start screens).
 */
export type BirdSize = 'sm' | 'md' | 'lg';

/**
 * The pixel quail at one of three whole-multiple sizes, so its edges stay hard. It is decoration (the name next to it
 * says what it is), so it is hidden from screen readers. The sizes live in the Frame section of app.css.
 */
export function Bird({ size = 'sm' }: { size?: BirdSize }): ReactNode {
  return <Sprite className={`bird-${size}`} />;
}

/**
 * The 6x bird with the spinning egg beside it, drawn at the same pixel size and standing on the same line, as the
 * terminal's header card has them: the start screen, an empty conversation and the sign-in page.
 */
export function BirdAndEgg(): ReactNode {
  return (
    <div className="bird-and-egg">
      <Bird size="lg" />
      <Egg className="egg-lg" />
    </div>
  );
}
