import { Button } from '@astryxdesign/core/Button';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { onceDrawn } from '../approval';
import { useFocusAfter } from '../focus';
import { DOUBLE_PRESS_MS } from '../questionfocus';
import { rowAction } from '../rowname';
import { onEscape, usePending } from './page';

/* A destructive button that asks first, in its own place in the row or form. */

/**
 * The wiring of a destructive button that asks first: whether the question shows, whether the action runs, and the
 * button that asked, which the question replaces. The action runs once however often it is confirmed; when it works,
 * `done` runs, and when the engine refuses, `fail` gets its sentence. `asking` starts with the question showing, for
 * a static render.
 */
export function useConfirmedDelete(
  action: () => Promise<void>,
  done: () => void,
  fail: (message: string) => void,
  asking = false,
): {
  confirming: boolean;
  busy: boolean;
  /** For the button that asks: Confirm gives the focus back to it on Keep it. */
  askRef: RefObject<HTMLButtonElement | null>;
  ask: () => void;
  keep: () => void;
  confirm: () => void;
} {
  const [confirming, setConfirming] = useState(asking);
  const [busy, run] = usePending();
  const askRef = useRef<HTMLButtonElement>(null);
  return {
    confirming,
    busy,
    askRef,
    ask: () => setConfirming(true),
    keep: () => setConfirming(false),
    confirm: () =>
      void run(async () => {
        await action();
        return true;
      }).then(
        (worked) => worked && done(),
        (e: Error) => fail(e.message),
      ),
  };
}

/**
 * An inline "are you sure" for a destructive button: the question, said by a screen reader as it appears, a way
 * back, which takes the focus so Enter or Esc-then-Tab never lands on the action by surprise, and the button that
 * does it, which says so while it runs. Escape answers Keep it. As the question closes, the focus it held goes back
 * to the button that asked, so the keyboard is where it was.
 *
 * Its buttons can stand where the one that asked stood, so the second press of a double click answers nothing: nobody
 * has read the question by then. The click's own count tells most of them, but a phone may count each tap as a first.
 * A key counts none: it answers at once, since the focus is on Keep it.
 */
export function Confirm({
  question,
  action,
  doing,
  subject,
  confirm,
}: {
  question: string;
  action: string;
  doing: string;
  /** What the question is about, for a row of a list: the buttons' accessible names say it ("Remove: alpha"). */
  subject?: string;
  confirm: ReturnType<typeof useConfirmedDelete>;
}): ReactNode {
  const act = confirm.busy ? doing : action;
  const named = (label: string) => (subject === undefined ? undefined : rowAction(label, subject));
  const all = useRef<HTMLSpanElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const shownAt = useRef(Number.POSITIVE_INFINITY);
  useEffect(() => keepRef.current?.focus(), []);
  useEffect(
    () =>
      onceDrawn((at) => {
        shownAt.current = at;
      }),
    [],
  );
  useFocusAfter(all, () => confirm.askRef.current);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape anywhere in the question answers it, as Keep it does.
    <span
      ref={all}
      className="row-actions"
      onKeyDown={onEscape(confirm.keep)}
      onClickCapture={(e) => {
        const isEarly = e.detail === 1 && e.timeStamp - shownAt.current < DOUBLE_PRESS_MS;
        if (e.detail > 1 || isEarly) e.stopPropagation();
      }}
    >
      <span role="status">
        <Text type="supporting">{question}</Text>
      </span>
      <Button ref={keepRef} variant="ghost" label="Keep it" aria-label={named('Keep it')} onClick={confirm.keep} />
      <Button
        variant="destructive"
        label={act}
        aria-label={named(act)}
        isDisabled={confirm.busy}
        onClick={confirm.confirm}
      />
    </span>
  );
}
