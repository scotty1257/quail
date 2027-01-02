import { type ReactNode, useEffect, useReducer, useRef } from 'react';
import { chirp } from '../chirp';
import { Quail, QuailAsleep } from '../pixel/Art';
import { HomeStartBubble } from './StartQuail';

/** What the start screens' bird is doing. */
export interface BirdState {
  /** The line in its bubble. It is kept once the bubble shuts, so the bubble fades out with its words in it. */
  line?: string;
  /** Whether the bubble is showing. */
  speaking: boolean;
  /** The line a screen reader is told: only one that was asked for by pressing the bird. */
  aloud?: string;
  /** The index of the last chirp, kept while quiet so the next one is another line. */
  last?: number;
  /** How many times it has been greeted: each greeting is one hop. */
  hops: number;
}

/** The bird before anyone has said hello. */
export const QUIET_BIRD: BirdState = { speaking: false, hops: 0 };

/**
 * What happens to the bird: it is greeted (the seed picks its line; `pressed` when it was clicked, tapped or given
 * Enter or Space, not just pointed at or tabbed onto), or left alone.
 */
export type BirdEvent = { type: 'greet'; seed: number; pressed?: boolean } | { type: 'dismiss' };

/**
 * The bird after an event. A greeting gives it a new line, never the one it said last, and one more hop; only a
 * pressed one is said aloud, so tabbing past the bird does not make a screen reader read a chirp. A dismissal shuts
 * the bubble and empties what is said aloud, but keeps the line. Dismissing a quiet bird returns the same state, so
 * nothing redraws.
 */
export function birdNext(state: BirdState, event: BirdEvent): BirdState {
  if (event.type === 'dismiss') {
    return state.speaking ? { line: state.line, speaking: false, last: state.last, hops: state.hops } : state;
  }
  const line = chirp(event.seed, state.last);
  const aloud = event.pressed ? { aloud: line.text } : {};
  return { line: line.text, speaking: true, ...aloud, last: line.index, hops: state.hops + 1 };
}

/**
 * The quail of the two start screens (home, and a conversation with nothing in it yet), as a button: pointing at it,
 * reaching it with the keyboard or tapping it makes it hop and say a line in a speech bubble; pressing it again gets
 * another line. The bubble goes when the pointer leaves, the focus moves on, Escape is pressed or something else on
 * the page is touched. The bubble is for the eye and hidden from screen readers; beside it is a polite live region,
 * always in the page, that is given the line only when the bird was pressed. Under reduced motion the bird stands
 * still. While quail starts it is `asleep`, and answers nobody; it wakes with a hop.
 */
export function HomeBird({ asleep = false }: { asleep?: boolean }): ReactNode {
  const wasAsleep = useRef(false);
  if (asleep) wasAsleep.current = true;
  if (asleep)
    return (
      <div className="home-bird home-bird-asleep" aria-hidden="true">
        <QuailAsleep className="quail-lg" />
        <span className="snore">z</span>
        <span className="snore">z</span>
      </div>
    );
  return <AwakeBird hops={wasAsleep.current ? 1 : 0} />;
}

/** The bird to say hello to. With `hops` it arrives hopping. */
function AwakeBird({ hops }: { hops: number }): ReactNode {
  const [bird, send] = useReducer(birdNext, { ...QUIET_BIRD, hops });
  const root = useRef<HTMLDivElement>(null);
  const pass = () => send({ type: 'greet', seed: Date.now() });
  const press = () => send({ type: 'greet', seed: Date.now(), pressed: true });
  const dismiss = () => send({ type: 'dismiss' });
  const { speaking } = bird;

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
        onPointerEnter={(e) => e.pointerType !== 'touch' && !speaking && pass()}
        onPointerLeave={(e) => e.pointerType !== 'touch' && dismiss()}
        // A click focuses the button too; only focus from the keyboard greets, or one click would chirp twice.
        onFocus={(e) => e.currentTarget.matches(':focus-visible') && !speaking && pass()}
        onBlur={dismiss}
        onClick={press}
        onKeyDown={(e) => e.key === 'Escape' && dismiss()}
      >
        {/* A new key for each greeting restarts the hop. */}
        <span key={bird.hops} className={bird.hops > 0 ? 'home-bird-hop' : undefined}>
          <Quail className="quail-lg" />
        </span>
      </button>
      <p className={speaking ? 'chirp chirp-shown' : 'chirp'} aria-hidden="true">
        {bird.line}
      </p>
      <span className="sr-only" role="status">
        {bird.aloud}
      </span>
      <HomeStartBubble />
    </div>
  );
}
