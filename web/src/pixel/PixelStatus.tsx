const LABEL = { running: 'Running', done: 'Done', error: 'Failed' } as const;

/** A tool's state as a pixel glyph the stylesheet draws, with the word for a screen reader. */
export function PixelStatus({ state }: { state: keyof typeof LABEL }) {
  return (
    <>
      <span className={`px-status px-status-${state}`} aria-hidden="true" />
      <span className="sr-only">{LABEL[state]}</span>
    </>
  );
}
