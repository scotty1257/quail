import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { ChatLayout, useChatLayoutContext } from '@astryxdesign/core/Chat';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { answerError } from '../approval';
import type { Connection, EventFrame } from '../connection';
import { setDraft } from '../draft';
import { Markdown } from '../markdown';
import type { Route } from '../router';
import type { Conversations } from '../store';
import { surfaceAction } from '../surface';
import { EmptyConversation } from './Brand';
import { BusyLine } from './BusyLine';
import { Composer } from './Composer';
import { PromptDialog } from './PromptDialog';
import { ErrorLine, Loading } from './page';
import { StatusBar } from './StatusBar';
import { type Answer, Transcript } from './Transcript';
import { ViewerPane } from './Viewer';

/**
 * One conversation: the transcript, the composer and the status line. ChatLayout follows new output only while the
 * reader is at the end; scrolled up, it stays put and offers a button to jump to the latest.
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

  if (!state) return <Loading text="Opening the conversation…" />;

  const answer = (decisionId: string, value: Answer) =>
    void connection
      .request('decision.answer', { sessionId, decisionId, answer: value })
      .catch((e: Error) =>
        setError(answerError(conversations.get(sessionId)?.transcript.blocks ?? [], decisionId, e.message)),
      );
  const turns = blocks.filter((b) => b.kind === 'user').length;
  const approvalWaiting = blocks.some((b) => b.kind === 'approval' && b.answer === undefined);

  const busyLine = state.status.busy && !approvalWaiting && <BusyLine turn={turns} />;
  const empty = blocks.length === 0 && state.outputs.length === 0 && !showOutput;

  const chat = (
    <div className="conversation">
      <ChatLayout
        composer={
          <div className="dock">
            <ErrorLine text={error} onDismiss={() => setError(undefined)} />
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
            <Composer
              connection={connection}
              sessionId={sessionId}
              busy={state.status.busy}
              queue={state.queue}
              onError={setError}
              footer={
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
              }
            />
          </div>
        }
        emptyState={
          <>
            <EmptyConversation
              version={connection.engineVersion}
              mode={state.status.mode}
              model={state.status.model || undefined}
              cwd={state.status.cwd}
              onPick={(text) => setDraft(text)}
            />
            {/* Between sending and the first block arriving, the welcome still shows and quail says it is working. */}
            {busyLine}
          </>
        }
      >
        {!empty && (
          <Followed>
            <Transcript blocks={blocks} onAnswer={answer} lastOutput={state.lastOutput} />
            {busyLine}
            {state.outputs.map((markdown, i) => (
              <Card key={i} className="command-output">
                <Markdown text={markdown} />
              </Card>
            ))}
            {showOutput && (
              <Card className="command-output" role="region" aria-label="Last tool output">
                {state.lastOutput ? (
                  <>
                    <Text as="p" type="supporting">
                      {state.lastOutput.name} {state.lastOutput.label}
                    </Text>
                    <pre className="code">{state.lastOutput.text || '(no output)'}</pre>
                  </>
                ) : (
                  <Text as="p" type="supporting">
                    No tool has run in this conversation yet.
                  </Text>
                )}
                <Button variant="ghost" size="sm" label="Close" onClick={() => setShowOutput(false)} />
              </Card>
            )}
          </Followed>
        )}
      </ChatLayout>
    </div>
  );
  // The 3D viewer sits beside the transcript while the conversation has a part open, and is gone otherwise.
  if (!state.viewer?.scene) return chat;
  return (
    <div className="conversation-row">
      {chat}
      <ViewerPane connection={connection} conversations={conversations} sessionId={sessionId} />
    </div>
  );
}

/**
 * The conversation's content, handed to ChatLayout so it can watch it grow and follow the end. ChatLayout learns of
 * the content only through this ref; Astryx's own ChatMessageList sets it too, but is a live region that would read
 * out every streamed token, so quail marks its own wrapper instead.
 */
function Followed({ children }: { children: ReactNode }): ReactNode {
  const layout = useChatLayoutContext();
  return <div ref={layout?.contentRef}>{children}</div>;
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
