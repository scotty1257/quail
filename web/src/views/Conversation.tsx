import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Connection, EventFrame } from '../connection';
import { Markdown } from '../markdown';
import type { Conversations, PromptRequest } from '../store';
import { Composer } from './Composer';
import { StatusBar } from './StatusBar';
import { type Answer, Transcript } from './Transcript';

/** How close to the bottom (in pixels) still counts as reading the latest output. */
const AT_END_PX = 48;

/**
 * One conversation: the transcript, the composer and the status line. The transcript follows new output only while
 * the reader is at the end; scrolled up, it stays put and offers "Jump to latest".
 */
export function Conversation({
  connection,
  conversations,
  sessionId,
  onOpen,
}: {
  connection: Connection;
  conversations: Conversations;
  sessionId: string;
  /** A command asked the page to show one of its own pages (settings, models…). */
  onOpen?: (surface: string, arg?: string) => void;
}): ReactNode {
  const state = useSyncExternalStore(
    (fn) => conversations.subscribe(fn),
    () => conversations.get(sessionId),
  );
  const [error, setError] = useState<string>();
  const [atEnd, setAtEnd] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);

  // Effects act once: a reconnect resends frames this page already saw, and a page opened later must not replay them.
  const effectSeq = useRef(conversations.get(sessionId)?.lastSeq ?? 0);
  useEffect(
    () =>
      connection.onEvent((f) => {
        if (f.sessionId !== sessionId || f.seq <= effectSeq.current) return;
        effectSeq.current = f.seq;
        clientEffect(f, onOpen);
      }),
    [connection, sessionId, onOpen],
  );

  const blocks = state?.transcript.blocks ?? [];
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the transcript changes, not on every render.
  useEffect(() => {
    if (atEnd) scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [blocks, state?.outputs.length]);

  if (!state) return <p className="empty">Opening the conversation…</p>;

  const answer = (decisionId: string, value: Answer) =>
    void connection
      .request('decision.answer', { sessionId, decisionId, answer: value })
      .catch((e: Error) => setError(e.message));

  return (
    <main className="conversation">
      <div
        className="scroller"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX);
        }}
      >
        {blocks.length === 0 && <p className="empty">Ask quail something, or type / for commands.</p>}
        <Transcript blocks={blocks} onAnswer={answer} />
        {state.outputs.map((markdown, i) => (
          <section key={i} className="command-output">
            <Markdown text={markdown} />
          </section>
        ))}
      </div>
      {!atEnd && (
        <button
          type="button"
          className="jump"
          onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })}
        >
          Jump to latest
        </button>
      )}
      {error && (
        <p className="error" role="alert">
          {error}{' '}
          <button type="button" className="quiet" onClick={() => setError(undefined)}>
            Dismiss
          </button>
        </p>
      )}
      {state.prompt && <Prompt connection={connection} sessionId={sessionId} prompt={state.prompt} />}
      <Composer
        connection={connection}
        sessionId={sessionId}
        busy={state.status.busy}
        queue={state.queue}
        onError={setError}
      />
      <StatusBar
        status={state.status}
        context={state.status.contextUsed ? { used: state.status.contextUsed } : undefined}
      />
    </main>
  );
}

/**
 * A slash command's question: pick one of a list (/model) or decide (/rewind's overwrite). The answer goes to
 * whichever tab asked; every tab closes the question when prompt.closed arrives.
 */
function Prompt({
  connection,
  sessionId,
  prompt,
}: {
  connection: Connection;
  sessionId: string;
  prompt: PromptRequest;
}) {
  const reply = (value: string | null) =>
    void connection.request('prompt.answer', { sessionId, promptId: prompt.promptId, value }).catch(() => {});
  return (
    <section className="prompt" role="dialog" aria-label={prompt.title}>
      <h2>{prompt.title}</h2>
      {prompt.body && <p>{prompt.body}</p>}
      {prompt.patch && <pre className="code">{prompt.patch}</pre>}
      <ul className="prompt-items">
        {prompt.items.map((item) => (
          <li key={item.value}>
            <button type="button" onClick={() => reply(item.value)}>
              <span>{item.label}</span>
              {item.hint && <span className="menu-hint">{item.hint}</span>}
            </button>
          </li>
        ))}
      </ul>
      <button type="button" className="quiet" onClick={() => reply(null)}>
        Cancel
      </button>
    </section>
  );
}

/** Copy, save and open: what a command can only ask the page to do. */
function clientEffect(f: EventFrame, onOpen?: (surface: string, arg?: string) => void): void {
  if (f.controller?.kind !== 'client.effect') return;
  const effect = f.controller;
  if (effect.effect === 'copy' && effect.text !== undefined) void navigator.clipboard?.writeText(effect.text);
  if (effect.effect === 'save' && effect.text !== undefined) {
    const url = URL.createObjectURL(new Blob([effect.text], { type: 'text/markdown' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = effect.name ?? 'quail.md';
    link.click();
    URL.revokeObjectURL(url);
  }
  if (effect.effect === 'open' && effect.surface) onOpen?.(effect.surface, effect.arg);
}
