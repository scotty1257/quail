import { Icon, type IconProps } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Fragment, type ReactNode, useEffect, useState } from 'react';
import { shareAnnouncement } from '../share';
import { messageTime } from '../time';
import { copyText } from './ShareMenu';

/**
 * One thing the owner can do to a message, drawn in the row under it. A plain action is a small icon button with a
 * name; `render` is for an action that brings its own control, as the Share menu does. Copy is not in the list: every
 * message has it, first in its row.
 */
export type MessageAction =
  | { id: string; label: string; icon: IconProps['icon']; onAct: () => void; isDisabled?: boolean }
  | { id: string; render: () => ReactNode };

/** The Copy button's accessible name: it says "Copied" while the tick shows, so a screen reader hears the result. */
export const copyMessageLabel = (copied: boolean): string => (copied ? 'Copied' : 'Copy message');

/** What the owner is told when the browser refuses the clipboard: a message has no download to fall back on. */
export const COPY_REFUSED = 'This browser did not let the page copy. Select the text and copy it instead.';

/**
 * The row under a message: its actions and when it was said. The actions sit on the message's own side (the start of
 * the line for quail's answer, the end for the owner's bubble) and the time on the other, so the two never crowd.
 * It is always drawn and is only as tall as its buttons, so whatever follows the message sits right under it.
 *
 * `copy` is what Copy writes: the answer's Markdown, or the owner's own words. `actions` come after it, in order.
 * A message with no time (`at`) shows none.
 */
export function MessageActions({
  side,
  copy,
  actions = [],
  at,
  now,
  locale,
  onError,
}: {
  side: 'user' | 'assistant';
  copy: string;
  actions?: MessageAction[];
  /** When the message was said, in milliseconds since 1970. */
  at?: number;
  /** The reader's clock and locale; the browser's own when left out (the tests pass both). */
  now?: number;
  locale?: string;
  onError?: (message: string) => void;
}): ReactNode {
  const time = messageTime(at, now ?? Date.now(), locale);
  return (
    <div className={`message-meta message-meta-${side}`}>
      <div className="message-actions">
        <CopyButton text={copy} onError={onError} />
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
                tooltip={action.label}
                isDisabled={action.isDisabled}
                icon={<Icon icon={action.icon} />}
                onClick={action.onAct}
              />
            )}
          </Fragment>
        ))}
      </div>
      {time && (
        <time className="message-time" dateTime={time.iso} title={time.full}>
          {time.text}
        </time>
      )}
    </div>
  );
}

/**
 * Copies a message. The button shows a tick and says "Copied" for a moment after the clipboard took the text; a
 * refusal is reported in a sentence that says what to do instead. A click on the message itself moves focus here
 * (see Transcript), which is why the button carries a class the page can find.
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
