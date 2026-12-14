import { SHIMMER_WIDTH, shimmerDistance, shimmerStep } from '../../../src/art/motion';

/**
 * Text with a bright band sweeping across it: characters within SHIMMER_WIDTH of the head get `shim-<distance>`, lit
 * from the row's --quail-shimmer-bright. A screen reader gets the plain text once; the lit copy is hidden from it.
 */
export function Shimmer({ text, frame }: { text: string; frame: number }) {
  const chars = Array.from(text);
  const step = shimmerStep(frame, chars.length);
  return (
    <span className="shimmer">
      <span className="sr-only">{text}</span>
      <span aria-hidden="true">
        {chars.map((ch, i) => {
          if (ch === ' ') return ' ';
          const d = shimmerDistance(i, chars.length, step);
          return (
            <span key={i} className={d < SHIMMER_WIDTH ? `shim-${d}` : undefined}>
              {ch}
            </span>
          );
        })}
      </span>
    </span>
  );
}
