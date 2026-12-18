import { Icon, type IconProps } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Fragment, type ReactNode, useEffect, useState } from 'react';
import { shareAnnouncement } from '../share';
import { messageTime } from '../time';
import { copyText } from './ShareMenu';

/**
 * One thing the owner can do to a message, drawn in the row under it. A plain action is a small icon button with a
 * name; `render` is for an action that brings its own control, as the Share menu does. Copy is not in the list: every
 * message has it, first in its row. An action with a `reason` stays in the row, off, and its tooltip says why; its
 * name stays what it does.
 */
export type MessageAction =
  | {
      id: string;
      label: string;
      icon: IconProps['icon'];
      onAct: () => void;
      isDisabled?: boolean;
      reason?: string;
      /** Take the focus as it is drawn (see focusOnMount). */
      focus?: boolean;
    }
  | { id: string; render: () => ReactNode };

const focused = new WeakSet<HTMLElement>();

/**
 * A ref that focuses its element once, when it is drawn: the control that takes over from one that went away (the
 * Delete question's Cancel, or Delete again once the question closes). Astryx's Button merges refs, so a ref can be
 * handed back on a later render; the element is remembered, so a redraw never takes focus back from where the owner
 * moved it.
 */
export function focusOnMount(element: HTMLElement | null): void {
  if (!element || focused.has(element)) return;
  focused.add(element);
  element.focus();
}

/**
 * What a tap on a button that is off says, on a screen that can't hover (a phone): its reason, which a pointer would
 * read in the tooltip, for the page's error line. `target` is what the tap landed on, inside the button or the button
 * itself. Nothing where the pointer can hover, or for a tap on a button that is on.
 */
export function tappedOffReason(target: Pick<Element, 'closest'> | null, hoverNone: boolean): string | undefined {
  if (!hoverNone) return undefined;
  return target?.closest?.('[data-off-reason]')?.getAttribute('data-off-reason') ?? undefined;
}

/** Whether this screen has no pointer that hovers, as the stylesheet's `(hover: none)` asks. */
const hoverNone = () => globalThis.matchMedia?.('(hover: none)').matches ?? false;

/** The Copy button's accessible name: it says "Copied" while the tick shows, so a screen reader hears the result. */
export const copyMessageLabel = (copied: boolean): string => (copied ? 'Copied' : 'Copy message');

/** What the owner is told when the browser refuses the clipboard: a message has no download to fall back on. */
export const COPY_REFUSED = 'This browser did not let the page copy. Select the text and copy it instead.';

/**
 * The row under a message: its actions and when it was said. Under quail's answer the actions start the line and the
 * time ends it; under the owner's bubble both sit at the bubble's end, the time just before Copy, so the time reads
 * as his message's and not as the heading of quail's turn below. It is always drawn and is only as tall as its
 * buttons, so whatever follows the message sits right under it.
 *
 * `copy` is what Copy writes: the answer's Markdown, or the owner's own words. A message with no words (attachments
 * only) has nothing to copy and gets no Copy button. `actions` come after it, in order. A message with no time
 * (`at`) shows none, and one with nothing at all to show has no row. `stats` (an answer's turn stats) sits at the end
 * of the row, just before the time. `timeUnseen` keeps the time for a screen reader only, where the page shows it
 * nearby already.
 */
export function MessageActions({
  side,
  copy,
  actions = [],
  at,
  timeUnseen = false,
  stats,
  now,
  locale,
  onError,
}: {
  side: 'user' | 'assistant';
  copy: string;
  actions?: MessageAction[];
  /** When the message was said, in milliseconds since 1970. */
  at?: number;
  timeUnseen?: boolean;
  /** What goes just before the time: the turn's stats under its answer. */
  stats?: ReactNode;
  /** The reader's clock and locale; the browser's own when left out (the tests pass both). */
  now?: number;
  locale?: string;
  onError?: (message: string) => void;
}): ReactNode {
  const time = messageTime(at, now ?? Date.now(), locale);
  const copies = copy.trim() !== '';
  const acts = copies || actions.length > 0;
  if (!acts && !time && !stats) return null;
  return (
    <div className={`message-meta message-meta-${side}`}>
      {acts && (
        <div
          className="message-actions"
          // Astryx's Button swallows a click on a button that is off; the row hears it first, to say why.
          onClickCapture={(e) => {
            const reason = tappedOffReason(e.target as Element, hoverNone());
            if (reason) onError?.(reason);
          }}
        >
          {copies && <CopyButton text={copy} onError={onError} />}
          {actions.map((action) => (
            <Fragment key={action.id}>
              {'render' in action ? (
                action.render()
              ) : (
                <IconButton
                  size="sm"
                  variant="ghost"
                  className="message-action"
                  label={action.label}
                  tooltip={action.reason ?? action.label}
                  isDisabled={action.isDisabled || action.reason !== undefined}
                  icon={<Icon icon={action.icon} />}
                  onClick={action.onAct}
                  ref={action.focus ? focusOnMount : undefined}
                  data-off-reason={action.reason}
                />
              )}
            </Fragment>
          ))}
        </div>
      )}
      {stats}
      {time && (
        <time className={timeUnseen ? 'message-time sr-only' : 'message-time'} dateTime={time.iso} title={time.full}>
          {time.text}
        </time>
      )}
    </div>
  );
}

/**
 * Copies a message. The button shows a tick and says "Copied" for a moment after the clipboard took the text; a
 * refusal is reported in a sentence that says what to do instead. A click on the message itself lights this button
 * (see Transcript's marked message), which is why it carries a class the stylesheet can find.
 */
function CopyButton({ text, onError }: { text: string; onError?: (message: string) => void }): ReactNode {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = () =>
    void copyText(text).then(
      () => setCopied(true),
      () => onError?.(COPY_REFUSED),
    );

  return (
    <>
      <IconButton
        size="sm"
        variant="ghost"
        className="message-action copy-button"
        label={copyMessageLabel(copied)}
        tooltip={copyMessageLabel(copied)}
        icon={<Icon icon={copied ? 'check' : 'copy'} />}
        onClick={copy}
      />
      <span className="sr-only" role="status" aria-live="polite">
        {shareAnnouncement(copied)}
      </span>
    </>
  );
}
