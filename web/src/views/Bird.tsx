import type { ReactNode } from 'react';
import { Sprite } from '../pixel/Sprite';

/** The bird's sizes, as multiples of its 20 by 16 art grid: sm is 2x (40 by 32 px), md 3x, lg 4x. */
export type BirdSize = 'sm' | 'md' | 'lg';

/**
 * The pixel quail at one of three whole-multiple sizes, so its edges stay hard. It is decoration (the name next to it
 * says what it is), so it is hidden from screen readers. The sizes live in the Frame section of app.css.
 */
export function Bird({ size = 'sm' }: { size?: BirdSize }): ReactNode {
  return <Sprite className={`bird-${size}`} />;
}
