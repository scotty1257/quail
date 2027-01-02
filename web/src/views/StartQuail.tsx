import { Button } from '@astryxdesign/core/Button';
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import { Quail, QuailPecking } from '../pixel/Art';
import { type Client, type StartView, StartWatch, type StartWords, startWords } from '../starting';

/** What the pages need to say how quail is starting, and what the owner can do about it. */
export interface StartContext {
  watch: StartWatch;
  client: Client;
  /** Starts the engine the app gave up on. */
  startAgain?: () => Promise<void>;
  /** Tries the connection now. */
  tryNow?: () => void;
  /** Shows the engine's last output. */
  showLog?: () => void;
}

/** A page drawn with no connection (a test) has a quail that is never away. */
const StartQuail = createContext<StartContext>({ watch: new StartWatch(), client: 'browser' });
export const StartQuailProvider = StartQuail.Provider;

/** How quail is starting, and its words; `words` is undefined while there is nothing to say. */
export function useStart(): { view: StartView; words?: StartWords; client: Client } {
  const { watch, client } = useContext(StartQuail);
  const view = useSyncExternalStore(watch.subscribe, watch.view, watch.view);
  return { view, words: startWords(view, client), client };
}

/** Says that this page shows quail itself while it is drawn, so the corner stays empty. */
export function useStartPlace(): void {
  const { watch } = useContext(StartQuail);
  useLayoutEffect(() => watch.place(), [watch]);
}

/** What the owner can do: start an engine the app gave up on, or try the connection without waiting for its turn. */
function StartActions({ view }: { view: StartView }): ReactNode {
  const { client, startAgain, tryNow, showLog } = useContext(StartQuail);
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (view !== 'failed') setAsked(false);
  }, [view]);
  if (view === 'failed')
    return (
      <span className="start-actions">
        {showLog && <Button size="sm" variant="secondary" label="Show log" onClick={showLog} />}
        {startAgain && (
          <Button
            size="sm"
            variant="primary"
            label="Start again"
            isLoading={asked}
            onClick={() => {
              setAsked(true);
              void startAgain().catch(() => setAsked(false));
            }}
          />
        )}
      </span>
    );
  if (view === 'again' && client === 'browser' && tryNow)
    return (
      <span className="start-actions">
        <Button size="sm" variant="secondary" label="Try now" onClick={tryNow} />
      </span>
    );
  return null;
}

/** Quail's words in a bubble: what happened, what it means, and what to do. */
function StartBubble({ view, words, atBox }: { view: StartView; words: StartWords; atBox?: boolean }): ReactNode {
  return (
    <div className="start-bubble" data-view={view}>
      <p className="start-words">
        <span className="start-line">{words.line}</span>
        {words.more && (atBox || !words.atBox) && <span className="start-more">{words.more}</span>}
      </p>
      <StartActions view={view} />
    </div>
  );
}

function StandingQuail({ place }: { place: 'box' | 'corner' }): ReactNode {
  const { view, words } = useStart();
  if (!words) return null;
  const isWorking = view === 'starting' || view === 'again';
  return (
    <div className={`start-quail start-quail-${place}`}>
      <span className={view === 'back' ? 'home-bird-hop' : undefined}>
        {isWorking ? <QuailPecking className="quail-perched" /> : <Quail className="quail-perched" />}
      </span>
      <StartBubble view={view} words={words} atBox={place === 'box'} />
    </div>
  );
}

/** On the top edge of a conversation's message box, over the transcript's end, so nothing moves to make room for it. */
export function PerchedQuail(): ReactNode {
  useStartPlace();
  return <StandingQuail place="box" />;
}

/** In the window's corner, on a page with no place of its own for it. */
export function CornerQuail(): ReactNode {
  const { watch } = useContext(StartQuail);
  const hasPlace = useSyncExternalStore(watch.subscribe, watch.hasPlace, watch.hasPlace);
  return hasPlace ? null : <StandingQuail place="corner" />;
}

/** Room under Settings while the corner's quail stands over its end, which is where the engine's log is. */
export function StartRoom(): ReactNode {
  const { words } = useStart();
  return words ? <div className="start-room" aria-hidden="true" /> : null;
}

/** Beside home's bird, whose greeting says what happened: only what there is to do about it, if anything. */
export function HomeStartBubble(): ReactNode {
  const { view, words, client } = useStart();
  if (!words || !(view === 'failed' || (view === 'again' && client === 'browser'))) return null;
  return (
    <div className="start-bubble home-start-bubble">
      {words.more && !words.atBox && <p className="start-words start-more">{words.more}</p>}
      <StartActions view={view} />
    </div>
  );
}
