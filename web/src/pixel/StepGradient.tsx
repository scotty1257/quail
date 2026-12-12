import { BANDS } from './bands';

/** The twilight gradient as ten stepped swatches; `phase` rotates which band each one shows. */
export function StepGradient({ phase = 0 }: { phase?: number }) {
  return (
    <span className="step-gradient" aria-hidden="true">
      {Array.from({ length: BANDS }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: ten fixed swatches that never reorder.
        <i key={i} className={`tw-${(((i + phase) % BANDS) + BANDS) % BANDS}`} />
      ))}
    </span>
  );
}
