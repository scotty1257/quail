import type { ReactNode } from 'react';
import { type ComposerController, useComposerSnapshot } from '../composing';
import { browsingLine } from '../senthistory';
import { VoiceAnnouncer } from './Voice';

/**
 * Where the message box is while Up and Down go through the messages sent: "1 of 4", with the way to an older or a
 * newer one. It stands in the status line, which has the room beside its switches and wraps on a phone, and draws
 * nothing otherwise. A screen reader hears it as a sentence once the key has changed the box; what says it is always in
 * the page, or the first one would not be heard.
 */
export function SentPlace({ composer }: { composer: ComposerController }): ReactNode {
  const { browsing } = useComposerSnapshot(composer);
  const line = browsing && browsingLine(browsing);
  return (
    <>
      {line && (
        <span className="sent-place" aria-hidden="true">
          {line.shown.map((words) => (
            <span key={words} className="sent-place-part">
              {words}
            </span>
          ))}
        </span>
      )}
      <VoiceAnnouncer text={line?.said ?? ''} />
    </>
  );
}
