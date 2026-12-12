import { flowT } from '../../../src/art/motion';
import { bandIndex } from './bands';

/** Text whose letters flow through the twilight gradient. A reader gets the plain words once; the copy is decoration. */
export function FlowText({ text, frame }: { text: string; frame: number }) {
  const chars = Array.from(text);
  const n = Math.max(1, chars.length);
  return (
    <span className="flow">
      <span className="sr-only">{text}</span>
      <span aria-hidden="true">
        {chars.map((ch, i) =>
          ch === ' ' ? (
            ' '
          ) : (
            // biome-ignore lint/suspicious/noArrayIndexKey: the characters are positional and never reorder.
            <span key={i} className={`tw-${bandIndex(flowT(i, n, frame))}`}>
              {ch}
            </span>
          ),
        )}
      </span>
    </span>
  );
}
