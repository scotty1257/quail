import { SHIMMER_WIDTH, shimmerDistance } from '../../../src/art/motion';

/** Text with a bright band sweeping across it: characters within SHIMMER_WIDTH of the head get `shim-<distance>`. */
export function Shimmer({ text, frame }: { text: string; frame: number }) {
  const chars = Array.from(text);
  return (
    <span className="shimmer">
      <span className="sr-only">{text}</span>
      <span aria-hidden="true">
        {chars.map((ch, i) => {
          if (ch === ' ') return ' ';
          const d = shimmerDistance(i, chars.length, frame);
          // biome-ignore lint/suspicious/noArrayIndexKey: the characters are positional and never reorder.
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
