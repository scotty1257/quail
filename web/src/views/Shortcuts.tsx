import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Kbd } from '@astryxdesign/core/Kbd';
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { shortcutGroups } from '../../../src/interaction/shortcuts';
import { holdAllow, isAllowKey } from '../approval';
import { noteTaken } from '../questionfocus';
import { type Route, scrollKey } from '../router';
import { onShortcuts, type SheetAsk } from '../shortcuts';
import { dialogOpen } from './ActionSearch';

const TITLE = 'Keyboard shortcuts';

/**
 * The keys of the page in one list (src/interaction/shortcuts.ts), with the app's own in the app: Help ▸ Keyboard
 * Shortcuts (⌘/) opens and closes it there, and the action search opens it in a browser too, which keeps ⌘/ for itself.
 *
 * It may open over an approval that waits, and leaves it as it is: Allow Once is held back while it is open
 * (KeyList), and the second press of a double Escape or click that closed it goes no further (noteTaken).
 */
export function ShortcutsSheet({ app, route }: { app: boolean; route: Route }): ReactNode {
  const [isOpen, setIsOpen] = useState(false);
  const answer = useRef((_ask: SheetAsk) => {});
  answer.current = (ask) => {
    if (isOpen) setIsOpen(ask === 'show');
    else if (!dialogOpen()) setIsOpen(true);
  };
  useEffect(() => onShortcuts((ask) => answer.current(ask)), []);
  const place = scrollKey(route);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another page under it is the trigger
  useEffect(() => setIsOpen(false), [place]);

  const onOpenChange = (open: boolean) => {
    if (open) return;
    noteTaken('Escape');
    noteTaken('pointer');
    setIsOpen(false);
  };
  return (
    <Dialog aria-label={TITLE} isOpen={isOpen} onOpenChange={onOpenChange} width={760}>
      <DialogHeader title={TITLE} onOpenChange={onOpenChange} />
      {isOpen && <KeyList app={app} />}
    </Dialog>
  );
}

/**
 * The shortcuts under their headings. The list has the keyboard, so the arrows scroll it, and while it is there ⌘Return
 * (Ctrl+Enter) allows no call under it.
 */
function KeyList({ app }: { app: boolean }): ReactNode {
  const id = useId();
  useLayoutEffect(() => {
    const release = holdAllow();
    const onKey = (e: KeyboardEvent) => {
      if (!isAllowKey(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    addEventListener('keydown', onKey, true);
    return () => {
      removeEventListener('keydown', onKey, true);
      release();
    };
  }, []);
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, and only a focused box scrolls by the keyboard.
    <section className="shortcut-list" tabIndex={0} aria-label={TITLE} data-autofocus="">
      <div className="shortcut-groups">
        {shortcutGroups(app).map(({ name, rows }, i) => (
          <section key={name} className="shortcut-group" aria-labelledby={`${id}-${i}`}>
            <h3 id={`${id}-${i}`} className="shortcut-heading">
              {name}
            </h3>
            <dl className="shortcut-rows">
              {rows.map(({ keys, does }) => (
                <div key={keys} className="shortcut-row">
                  <dt>{does}</dt>
                  <dd>
                    <Kbd keys={keys} />
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </section>
  );
}
