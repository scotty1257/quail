import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { answerError } from '../approval';
import type { Connection, EventFrame } from '../connection';
import { setDraft } from '../draft';
import { Markdown } from '../markdown';
import type { Route } from '../router';
import type { Conversations } from '../store';
import { surfaceAction } from '../surface';
import { BrandCard, Suggestions } from './Brand';
import { BusyLine } from './BusyLine';
import { Composer } from './Composer';
import { PromptDialog } from './PromptDialog';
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
  onGo,
}: {
  connection: Connection;
  conversations: Conversations;
  sessionId: string;
  /** A command asked for another page: /settings, or /exit for home. */
  onGo?: (route: Route) => void;
}): ReactNode {
  const state = useSyncExternalStore(
    (fn) => conversations.subscribe(fn),
    () => conversations.get(sessionId),
    () => conversations.get(sessionId),
  );
  const [error, setError] = useState<string>();
  const [atEnd, setAtEnd] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);
  const [showOutput, setShowOutput] = useState(false);

  // Effects act once: a reconnect resends frames this page already saw, and a page opened later must not replay them.
  const effectSeq = useRef(conversations.get(sessionId)?.lastSeq ?? 0);
  useEffect(
    () =>
      connection.onEvent((f) => {
        if (f.sessionId !== sessionId || f.seq <= effectSeq.current) return;
        effectSeq.current = f.seq;
        clientEffect(f, (surface, arg) => {
          const action = surfaceAction(surface, arg);
          if ('go' in action) onGo?.(action.go);
          else if ('show' in action) setShowOutput(true);
          else setError(action.error);
        });
      }),
    [connection, sessionId, onGo],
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
      .catch((e: Error) =>
        setError(answerError(conversations.get(sessionId)?.transcript.blocks ?? [], decisionId, e.message)),
      );
  const turns = blocks.filter((b) => b.kind === 'user').length;
  const approvalWaiting = blocks.some((b) => b.kind === 'approval' && b.answer === undefined);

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
        <div className="scroller-body">
          {blocks.length === 0 && (
            <section className="welcome">
              <BrandCard
                version={connection.engineVersion}
                mode={state.status.mode}
                model={state.status.model || undefined}
                cwd={state.status.cwd}
              />
              <p className="empty">Ask quail something, or type / for commands.</p>
              <Suggestions onPick={setDraft} />
            </section>
          )}
          <Transcript blocks={blocks} onAnswer={answer} lastOutput={state.lastOutput} />
          {state.status.busy && !approvalWaiting && <BusyLine turn={turns} />}
          {state.outputs.map((markdown, i) => (
            <section key={i} className="command-output">
              <Markdown text={markdown} />
            </section>
          ))}
          {showOutput && (
            <section className="command-output" aria-label="Last tool output">
              {state.lastOutput ? (
                <>
                  <p className="muted">
                    {state.lastOutput.name} {state.lastOutput.label}
                  </p>
                  <pre className="code">{state.lastOutput.text || '(no output)'}</pre>
                </>
              ) : (
                <p className="muted">No tool has run in this conversation yet.</p>
              )}
              <button type="button" className="quiet" onClick={() => setShowOutput(false)}>
                Close
              </button>
            </section>
          )}
        </div>
        <div className="dock">
          {error && (
            <p className="error" role="alert">
              {error}{' '}
              <button type="button" className="quiet" onClick={() => setError(undefined)}>
                Dismiss
              </button>
            </p>
          )}
          {state.prompt && (
            <PromptDialog
              prompt={state.prompt}
              onAnswer={(value) =>
                void connection
                  .request('prompt.answer', { sessionId, promptId: state.prompt?.promptId ?? '', value })
                  .catch(() => {})
              }
            />
          )}
          <div className="dock-panel glass">
            <Composer
              connection={connection}
              sessionId={sessionId}
              busy={state.status.busy}
              queue={state.queue}
              onError={setError}
              waiting={approvalWaiting}
            />
            <StatusBar
              status={state.status}
              context={state.status.contextUsed ? { used: state.status.contextUsed } : undefined}
              approvalWaiting={approvalWaiting}
              onPickModel={() =>
                void connection
                  .request('command.invoke', { sessionId, line: '/model' })
                  .catch((e: Error) => setError(e.message))
              }
              onToggleAuto={() =>
                void connection
                  .request('session.setAuto', { sessionId, auto: !state.status.auto })
                  .catch((e: Error) => setError(e.message))
              }
            />
          </div>
        </div>
      </div>
      {!atEnd && (
        <button
          type="button"
          className="jump glass"
          onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })}
        >
          Jump to latest
        </button>
      )}
    </main>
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
