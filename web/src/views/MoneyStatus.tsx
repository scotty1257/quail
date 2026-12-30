import { useCallback, useEffect, useState } from 'react';

/* What the Money page says came of an action, on the Overview's accounts and on each tab. */

/** Marks what belongs to a message, such as its Undo: using that is no next action. */
export const OF_THE_MESSAGE = { 'data-of-message': '' };

const CONTROLS = 'button, a, input, [role="option"]';

export interface Status<Extra> {
  text: string;
  /** Counts the messages, so that the same one twice in a row is announced twice. */
  nth: number;
  /** What the message is about, for a way to take it back. */
  about?: Extra;
}

/** Whether something is being done with the control the event is on, and not with what belongs to the message. */
function isNextAction(e: Event): boolean {
  if (!(e.target instanceof Element) || e.target.closest('[data-of-message]')) return false;
  return e.type !== 'click' || e.target.closest(CONTROLS) !== null;
}

/**
 * A message that goes when the next action starts, wherever on the page that is: left standing, it would seem to be
 * about what was done after it. The listeners run before the page's own, so a message that an action gives at once is
 * not taken away by that action.
 */
export function useStatus<Extra = never>() {
  const [status, setStatus] = useState<Status<Extra>>({ text: '', nth: 0 });
  const say = useCallback(
    (text: string, about?: Extra) => setStatus((last) => ({ text, nth: last.nth + 1, about })),
    [],
  );
  useEffect(() => {
    const onAction = (e: Event) => {
      if (isNextAction(e)) setStatus((last) => (last.text ? { text: '', nth: last.nth } : last));
    };
    const events = ['click', 'input', 'submit'];
    for (const event of events) document.addEventListener(event, onAction, true);
    return () => {
      for (const event of events) document.removeEventListener(event, onAction, true);
    };
  }, []);
  return { status, say };
}
