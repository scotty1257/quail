import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { isImeKeyEvent } from '@astryxdesign/core/utils';
import {
  type ComponentProps,
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { nameInOneLine } from '../../../src/util/text';
import { afterPageLoad } from '../arrive';
import { type Connection, connectionDropped, type Unsure, type UnsureMessage } from '../connection';
import { messageBox, type Next, useFirstLoaded, useFocusAfter } from '../focus';
import { type NavPage, PAGE_ICON } from '../sidebar';
import type { Stopped } from '../store';
import { leftLine, type Moved } from '../unsent';

/** How a page asks the engine for something: Connection.request, or a fake in the tests. */
export type Request = Connection['request'];

/** A page's data as it loads: nothing yet, the data, or the sentence that says why it failed. */
export interface Loaded<T> {
  data?: T;
  error?: string;
  /** An answer is on its way: the first one, or a newer one than `data`. */
  loading?: boolean;
  reload: () => void;
}

/**
 * Loads a page's data when it opens and again on reload(); an error is kept as text to show, never thrown. A load that
 * failed because the connection dropped is no error: it is asked for again at once and waits for the connection, so the
 * page goes on loading under the bar that says it is offline, and fills in when it is back.
 */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]): Loaded<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the caller names what the load depends on.
  useEffect(() => {
    let live = true;
    setLoading(true);
    load()
      .then((d) => {
        if (!live) return;
        setData(d);
        setError(undefined);
        setLoading(false);
      })
      .catch((e: Error) => {
        if (!live) return;
        if (connectionDropped(e)) setTick((t) => t + 1);
        else {
          setError(e.message);
          setLoading(false);
        }
      });
    return () => {
      live = false;
    };
  }, [...deps, tick]);
  return { data, error, loading, reload: useCallback(() => setTick((t) => t + 1), []) };
}

/** Calls `then` each time the connection is back after it was lost, for a page to read again what may have changed. */
export function useBackOnline(connection: Pick<Connection, 'onState'> | undefined, then: () => void): void {
  useEffect(() => {
    // Opened offline, the page's first load is waiting for the connection and needs no second one.
    let wasReady = false;
    let isLost = false;
    return connection?.onState((state) => {
      if (state !== 'ready') {
        isLost = wasReady;
        return;
      }
      if (isLost) then();
      wasReady = true;
      isLost = false;
    });
  }, [connection, then]);
}

/** Calls `then` each time the window comes back into view, for a page to read again what may have changed meanwhile. */
export function useBackInView(then: () => void): void {
  useEffect(() => {
    const onShow = () => {
      if (document.visibilityState === 'visible') then();
    };
    document.addEventListener('visibilitychange', onShow);
    return () => document.removeEventListener('visibilitychange', onShow);
  }, [then]);
}

/**
 * A page's frame: its heading, any buttons beside it, and the body, in a column left-aligned in the shell's content
 * area. `form` (the default) is a reading width for lists and forms; `wide` gives tables and transcripts more room.
 * On a wide page whose buttons act on the fields under the title, `headWidth="form"` caps the title's line at the
 * fields' width, so the buttons end where the fields do rather than at the far side of the page. The shell already
 * is the page's main landmark, so this is a plain div. `page` is for one the sidebar lists: its icon stands before the
 * title, and the page has its colour (data-page in app.css).
 */
export function Page({
  title,
  page,
  count,
  actions,
  width = 'form',
  headWidth,
  children,
}: {
  title: string;
  page?: NavPage;
  /**
   * A count after the title, in smaller muted type ("Conversations 7"). It is part of the heading, after a pause for
   * a screen reader, and is said again when it changes, as a filter narrows the list.
   */
  count?: string;
  actions?: ReactNode;
  width?: 'form' | 'wide';
  headWidth?: 'form';
  children: ReactNode;
}) {
  const PageIcon = page && PAGE_ICON[page];
  return (
    <div className={`page-frame page-frame-${width}`} data-page={page}>
      <header className={headWidth === 'form' ? 'page-head page-head-form' : 'page-head'}>
        {/* The title's own box carries the height that stands it on the title line (app.css), wherever buttons wrap. */}
        <div className="page-title">
          {PageIcon && (
            <span className="page-tile" aria-hidden="true">
              <PageIcon />
            </span>
          )}
          <Heading level={1}>
            {title}
            {count !== undefined && (
              <span className="page-count" aria-live="polite">
                <span className="sr-only">, </span>
                {count}
              </span>
            )}
          </Heading>
        </div>
        {actions && <div className="page-actions">{actions}</div>}
      </header>
      {children}
    </div>
  );
}

/** The project's folder name, the part of a path the pages show. */
export function folderName(path: string): string {
  return nameInOneLine(path.split('/').filter(Boolean).at(-1) ?? path);
}

/** A date as the pages show it: "3 Nov 2026". */
export function shortDate(ms: number): string {
  return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * A Banner that rises into place when it is shown after the page's first render: something changed, and the owner
 * should see it arrive. One shown with the page is part of page load and stays still. Read once, when it mounts, so a
 * banner whose words change does not rise again.
 */
export function RisingBanner({ className, ...props }: ComponentProps<typeof Banner>): ReactNode {
  const [rises] = useState(afterPageLoad);
  const classes = [className, rises ? 'rise-notice' : undefined].filter(Boolean).join(' ');
  return <Banner {...props} className={classes || undefined} />;
}

/**
 * A line that says what came of an action, such as a save. It is always in the page, empty until there is something to
 * say, because a screen reader announces a change to an element it knows and may miss one that arrives with its text.
 * `nth` counts the results: each one's text is a new node, so a second "Saved." in a row is announced as the first was.
 */
export function ResultLine({ text, nth = 0 }: { text?: string; nth?: number }): ReactNode {
  return (
    <Text type="supporting" display="block" role="status" className="field-line">
      {text && <Fragment key={`${nth} ${text}`}>{text}</Fragment>}
    </Text>
  );
}

/** A banner's Dismiss. It goes with the banner, so it hands the focus on to `next`. */
export function Dismiss({ onDismiss, next }: { onDismiss: () => void; next: Next }): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  useFocusAfter(button, next);
  return <Button ref={button} variant="ghost" size="sm" label="Dismiss" onClick={onDismiss} />;
}

/**
 * An error line with a way to dismiss it. `next` takes the focus then: the field the error was about, or the message
 * box where there is one, which is what a line without `next` stands over.
 */
export function ErrorLine({
  text,
  onDismiss,
  next = messageBox,
}: {
  text?: string;
  onDismiss?: () => void;
  next?: Next;
}) {
  if (!text) return null;
  return (
    <RisingBanner
      status="error"
      title={text}
      role="alert"
      collapsible={false}
      endContent={onDismiss && <Dismiss onDismiss={onDismiss} next={next} />}
    />
  );
}

/** The Retry of a load or a save that failed. It goes once that works, so it hands the focus on to `next`. */
export function Retry({
  onRetry,
  next,
  label = 'Retry',
  isDisabled,
}: {
  onRetry: () => void;
  next?: Next;
  label?: string;
  isDisabled?: boolean;
}): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  const firstLoaded = useFirstLoaded(button);
  useFocusAfter(button, next ?? firstLoaded);
  return <Button ref={button} variant="ghost" size="sm" label={label} isDisabled={isDisabled} onClick={onRetry} />;
}

/**
 * A load that failed: what failed, the reason, and a Retry. Nothing when there is no error. The reason is the
 * engine's own sentence, so this adds only what was being loaded. Once the load works the focus goes from Retry to
 * the first control that was loaded, or to `next`: the page's search box or message box, where it has one.
 */
export function LoadError({
  what,
  error,
  onRetry,
  next,
}: {
  what: string;
  error?: string;
  onRetry: () => void;
  next?: Next;
}) {
  if (!error) return null;
  return (
    <RisingBanner
      status="error"
      title={`Couldn't load ${what}: ${error}`}
      role="alert"
      collapsible={false}
      endContent={<Retry onRetry={onRetry} next={next} />}
    />
  );
}

/** Why the page does not hear from a conversation, and the ways on (Conversations.stopped). */
export function StoppedLine({
  stopped,
  left,
  onRetry,
  onNew,
  onList,
}: {
  stopped: Stopped;
  /** What was not sent there and is in New's box now. */
  left?: Moved;
  onRetry: () => void;
  onNew: () => void;
  onList: () => void;
}) {
  const { message, gone } = stopped;
  return (
    <RisingBanner
      status={gone ? 'info' : 'error'}
      title={message}
      description={leftLine(left)}
      role="alert"
      collapsible={false}
      endContent={
        <>
          <Button variant="ghost" size="sm" label="Conversations" onClick={onList} />
          {gone ? (
            <Button variant="ghost" size="sm" label="New conversation" onClick={onNew} />
          ) : (
            // Not Retry: that is what sends a message again (MessageActions).
            <Button variant="ghost" size="sm" label="Try again" onClick={onRetry} />
          )}
        </>
      }
    />
  );
}

/** How much of a message the line about it shows: enough to know it by. */
const UNSURE_SHOWN = 200;

const excerpt = (text: string) => (text.length > UNSURE_SHOWN ? `${text.slice(0, UNSURE_SHOWN).trimEnd()}…` : text);

/**
 * What the page cannot say arrived, by the box it left: without this a message is nowhere on screen while the
 * connection is away, and the owner types it again. A Stop that waits is said too, since the answer goes on meanwhile.
 */
export function UnsureLine({ unsure }: { unsure: readonly Unsure[] }) {
  const messages = unsure.filter((u) => 'text' in u);
  return (
    <>
      {unsure.some((u) => 'stop' in u) && <Waiting title="Your Stop reaches Quail when it is connected again." />}
      <WaitingMessages
        messages={messages.filter((m) => m.sent)}
        one="Checking whether your last message arrived. If it didn’t, or Quail can’t tell, it comes back here."
        several="Checking whether your last messages arrived. Any that didn’t arrive, or that Quail can’t tell about, will come back here."
      />
      <WaitingMessages
        messages={messages.filter((m) => !m.sent)}
        one="Your message goes when Quail is connected again. If it can’t, it comes back here."
        several="Your messages go when Quail is connected again. Any that can’t be sent will come back here."
      />
    </>
  );
}

function WaitingMessages(p: { messages: readonly UnsureMessage[]; one: string; several: string }) {
  if (p.messages.length === 0) return null;
  const words = p.messages.map((m) => excerpt(m.text)).join('\n');
  return <Waiting title={p.messages.length === 1 ? p.one : p.several} words={words} />;
}

function Waiting({ title, words }: { title: string; words?: string }) {
  return (
    <RisingBanner
      status="info"
      title={title}
      description={words && <span className="unsure-text">{words}</span>}
      role="status"
      collapsible={false}
    />
  );
}

/** The line a page shows while its data loads, naming what it is waiting for: "Loading conversations…". */
export function Loading({ text }: { text: string }) {
  return <Spinner shade="subtle" label={text} aria-label={text} />;
}

/** What stands at an address that has no page. */
export const NoPage = () => (
  <Page title="Not found">
    <EmptyState title="There is no page here." headingLevel={2} />
  </Page>
);

/** Runs an action and says it is pending: a promise of its result, or undefined when one was already running. */
export type RunPending = <T>(action: () => Promise<T>) => Promise<T | undefined>;

/**
 * The logic behind usePending: while one action runs, a second press does nothing, so a double tap can't add a fact
 * twice or delete twice. `busy` is checked synchronously because React's state would only change on the next render.
 * A failure still clears pending and is rethrown for the caller to show.
 */
export function guardPending(busy: { current: boolean }, setPending: (pending: boolean) => void): RunPending {
  return async (action) => {
    if (busy.current) return undefined;
    busy.current = true;
    setPending(true);
    try {
      return await action();
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
}

/** [pending, run]: disable the control and change its label while `pending`, and start the action with run(). */
export function usePending(): [boolean, RunPending] {
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const run = useMemo(() => guardPending(busy, setPending), []);
  return [pending, run];
}

/**
 * Saves through `run`, then closes the form, but only when the save worked: a failed save rejects and leaves the form
 * open with what the owner typed, and a second press while the first is pending neither saves nor closes.
 */
export async function saveAndClose(run: RunPending, save: () => Promise<unknown>, close: () => void): Promise<void> {
  const saved = await run(async () => {
    await save();
    return true;
  });
  if (saved) close();
}

/** What a form says when it stayed open because more was typed while its save was out (useTypedSince). */
export const TYPED_SINCE_TEXT = 'Saved, but not what you typed since. Press Save again to save that too.';

/**
 * Keeps what is typed in a form while its save is out, which closing the form on the answer would throw away. `held`
 * is what the form holds. `sent` is called as a save starts; what it returns is called once that save worked, and
 * closes the form only if it still holds what was sent. If not, `typedSince` is true while the form holds something
 * else, until the next save or `reset`, which a form that opens again calls.
 */
export function useTypedSince(held: string): {
  typedSince: boolean;
  sent: () => (close: () => void) => void;
  reset: () => void;
} {
  /** What was sent, once that was saved and the form held something else. */
  const [saved, setSaved] = useState<string>();
  const latest = useRef(held);
  latest.current = held;
  const reset = () => setSaved(undefined);
  const sent = () => {
    reset();
    return (close: () => void) => (latest.current === held ? close() : setSaved(held));
  };
  return { typedSince: saved !== undefined && saved !== held, sent, reset };
}

/**
 * For a button whose second press does more than its first: the rest of a double click, or of a key held down, is no
 * press of its own, and so can't confirm what the owner has not read yet.
 */
export const ownPress = {
  onClick: (e: ReactMouseEvent) => {
    if (e.detail > 1) e.preventDefault();
  },
  onKeyDown: (e: ReactKeyboardEvent) => {
    if (e.repeat) e.preventDefault();
  },
};

/**
 * A key handler for a form or question that Escape closes. The key goes no further, so nothing behind the form takes
 * it too. One that only ends an input method's word is left to it, and one that closed a list open in the form (which
 * prevents the default to say so) closes that alone.
 */
export function onEscape(close: () => void): (e: ReactKeyboardEvent) => void {
  return (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || isImeKeyEvent(e.nativeEvent)) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
}

/**
 * The form a list row opens under itself in place of its buttons. Escape cancels it, and when it closes holding the
 * focus, the button that opened it (`opener`), back in the row, takes it.
 */
export function RowForm({
  opener,
  onSave,
  onCancel,
  children,
}: {
  opener: RefObject<HTMLElement | null>;
  onSave: () => void;
  onCancel: () => void;
  children: ReactNode;
}): ReactNode {
  const form = useRef<HTMLFormElement>(null);
  useFocusAfter(form, () => opener.current);
  return (
    <form
      ref={form}
      onKeyDown={onEscape(onCancel)}
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
    >
      {children}
    </form>
  );
}
