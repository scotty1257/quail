import type { ReactNode, Ref } from 'react';
import { EmptyNest, NestWithEgg } from '../pixel/Art';

/**
 * A page's main action as the egg in the nest: one button, centred, holding the drawing and the words that say what
 * pressing it does. The words are its name, so what a screen reader says is what the page shows. `controls` is the
 * id of a form the button opens and shuts; with it the button says whether the form is open. `buttonRef` reaches the
 * button, for a page that hands the focus back to it.
 */
export function NestAction({
  label,
  onPress,
  controls,
  expanded = false,
  buttonRef,
}: {
  label: string;
  onPress: () => void;
  controls?: string;
  expanded?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
}): ReactNode {
  return (
    <div className="nest-action">
      <button
        ref={buttonRef}
        type="button"
        className="nest-button"
        onClick={onPress}
        aria-expanded={controls === undefined ? undefined : expanded}
        // The form is in the page only while it is open, and aria-controls must name something that is there.
        aria-controls={expanded ? controls : undefined}
      >
        <NestWithEgg />
        <span className="nest-label">{label}</span>
      </button>
    </div>
  );
}

/** What a page shows when it has nothing to list yet: a small empty nest over one sentence that says what to do. */
export function NothingYet({ text }: { text: string }): ReactNode {
  return (
    <div className="empty-state">
      <EmptyNest className="nest-sm" />
      <p className="empty-state-text">{text}</p>
    </div>
  );
}
