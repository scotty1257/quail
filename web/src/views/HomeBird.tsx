import { type ReactNode, useEffect, useReducer, useRef } from 'react';
import { chirp } from '../chirp';
import { Quail } from '../pixel/Art';

/** What home's bird is doing: the line in its bubble (none while quiet), the last line it said, and its hop count. */
export interface BirdState {
  text?: string;
  /** The index of the last chirp, kept while quiet so the next one is another line. */
  last?: number;
  /** How many times it has been greeted: each greeting is one hop. */
  hops: number;
}

/** The bird before anyone has said hello. */
export const QUIET_BIRD: BirdState = { hops: 0 };

/** What happens to the bird: it is greeted (the seed picks its line), or left alone. */
export type BirdEvent = { type: 'greet'; seed: number } | { type: 'dismiss' };

/**
 * The bird after an event. A greeting gives it a new line, never the one it said last, and one more hop; a dismissal
 * empties the bubble and keeps what it last said. Dismissing a quiet bird returns the same state, so nothing redraws.
 */
export function birdNext(state: BirdState, event: BirdEvent): BirdState {
  if (event.type === 'dismiss') return state.text === undefined ? state : { last: state.last, hops: state.hops };
  const line = chirp(event.seed, state.last);
  return { text: line.text, last: line.index, hops: state.hops + 1 };
}

/**
 * The quail of the two start screens (home, and a conversation with nothing in it yet), as a button: pointing at it,
 * reaching it with the keyboard or tapping it makes it hop and say a line in a speech bubble; pressing it again gets
 * another line. The bubble goes when the pointer leaves, the focus moves on, Escape is pressed or something else on
 * the page is touched. The bubble is a polite live region that is always in the page, so a screen reader hears each
 * line as it arrives. Under reduced motion the bird stands still.
 */
export function HomeBird(): ReactNode {
  const [bird, send] = useReducer(birdNext, QUIET_BIRD);
  const root = useRef<HTMLDivElement>(null);
  const greet = () => send({ type: 'greet', seed: Date.now() });
  const dismiss = () => send({ type: 'dismiss' });
  const speaking = bird.text !== undefined;

  // A touch screen has no pointer to leave with, and Safari does not focus a tapped button, so no blur follows:
  // touching anything else on the page is what dismisses the bubble there.
  useEffect(() => {
    if (!speaking) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) send({ type: 'dismiss' });
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [speaking]);

  return (
    <div className="home-bird" ref={root}>
      <button
        type="button"
        className="home-bird-button"
        aria-label="Say hello to the quail"
        // A touch also enters and leaves; its tap is the click, so only a mouse or pen greets by pointing.
        onPointerEnter={(e) => e.pointerType !== 'touch' && !speaking && greet()}
        onPointerLeave={(e) => e.pointerType !== 'touch' && dismiss()}
        // A click focuses the button too; only focus from the keyboard greets, or one click would chirp twice.
        onFocus={(e) => e.currentTarget.matches(':focus-visible') && !speaking && greet()}
        onBlur={dismiss}
        onClick={greet}
        onKeyDown={(e) => e.key === 'Escape' && dismiss()}
      >
        {/* A new key for each greeting restarts the hop. */}
        <span key={bird.hops} className={bird.hops > 0 ? 'home-bird-hop' : undefined}>
          <Quail className="quail-lg" />
        </span>
      </button>
      <p className={speaking ? 'chirp chirp-shown' : 'chirp'} role="status">
        {bird.text}
      </p>
    </div>
  );
}
