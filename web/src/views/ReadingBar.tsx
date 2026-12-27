import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import type { ReactNode } from 'react';
import { READING_LABEL, type Reading, readingCount } from '../../../src/interaction/reading';
import { formatTokens } from '../context';

/**
 * How far the model has read a long prompt, after the words of the line that says it does: a bar, and the count. A
 * screen reader finds a progress bar with the count as its value. In a button (the folded activity line) nothing can
 * be a control of its own, so there the count is part of the button's name and the bar is only drawn. It goes without
 * its label there: Chrome reads a hidden label into the button's name.
 */
export function ReadingBar({ reading, inButton = false }: { reading: Reading; inButton?: boolean }): ReactNode {
  const count = readingCount(reading, formatTokens);
  return (
    <div className="reading">
      <div className="reading-bar" aria-hidden={inButton || undefined}>
        <ProgressBar
          label={inButton ? '' : READING_LABEL}
          isLabelHidden
          value={reading.processed}
          max={reading.total}
          formatValueLabel={() => count}
          variant="neutral"
        />
      </div>
      <span className="reading-count" aria-hidden={!inButton || undefined}>
        {count}
      </span>
    </div>
  );
}
