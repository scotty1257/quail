import { type ReactNode, useSyncExternalStore } from 'react';
import type { Announcer } from '../announcer';

/**
 * The polite live region that says what the announcer has to say. It is in the page from its first render and never
 * leaves, since a screen reader reads out only what is added to a region it knows. Each message is a line of its own:
 * a region that swapped its text would lose the first of two that come together, and would not repeat "Quail
 * finished." after a second turn.
 */
export function Announcements({ announcer }: { announcer: Announcer }): ReactNode {
  const said = useSyncExternalStore(announcer.subscribe, announcer.view, announcer.view);
  return (
    <div className="sr-only" aria-live="polite">
      {said.map((a) => (
        <p key={a.id}>{a.text}</p>
      ))}
    </div>
  );
}
