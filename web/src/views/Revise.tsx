import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { Pencil, RotateCcw, Trash2 } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useReducer, useRef } from 'react';
import type { Block } from '../../../src/interaction/blocks';
import type { Connection } from '../connection';
import { setDraft } from '../draft';
import {
  deleteQuestion,
  editingLine,
  editPlan,
  leavesEdit,
  type Revising,
  type RevisingEvent,
  type Revision,
  type RevisionOffer,
  reviseParams,
  reviseStep,
  revising,
  revisionsFor,
  submitRevision,
} from '../revise';
import { resendingSent, sentImages } from '../sent';
import { focusOnMount, type MessageAction } from './MessageActions';
import type { MessageBlock } from './Transcript';

const ICONS: Record<Revision, typeof Pencil> = { edit: Pencil, retry: RotateCcw, delete: Trash2 };

/**
 * The revision buttons for a message's row, each pressing `act` with its offer. `refocus` names the message whose
 * Delete takes the focus as it is drawn: its question was just cancelled, and the question had the focus.
 */
export function revisionActions(
  offers: RevisionOffer[],
  act: (offer: RevisionOffer) => void,
  refocus?: string,
): MessageAction[] {
  return offers.map((offer) => ({
    id: offer.action,
    label: offer.label,
    icon: ICONS[offer.action],
    onAct: () => act(offer),
    ...(offer.reason ? { reason: offer.reason } : {}),
    ...(offer.action === 'delete' && offer.id === refocus ? { focus: true } : {}),
  }));
}

/**
 * The question a Delete asks, in the row under the message in place of its buttons: the engine's delete never asks,
 * so the page does, as /delete does with its yes/no. Cancel takes focus, since the button that opened it is gone and
 * Enter should not delete by accident; Escape answers Cancel.
 */
export function DeleteConfirm({
  id,
  question,
  onConfirm,
  onCancel,
}: {
  /** The message's block, which names the question's words for its fieldset. */
  id: string;
  /** What it asks: deleteQuestion's words, counting what goes with the message. */
  question: string;
  onConfirm: () => void;
  onCancel: () => void;
}): ReactNode {
  const textId = `delete-question-${id}`;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    onCancel();
  };
  return (
    <fieldset className="message-confirm" aria-labelledby={textId} onKeyDown={onKeyDown}>
      <span id={textId}>{question}</span>
      <span className="message-confirm-buttons">
        <Button size="sm" variant="destructive" label="Delete" onClick={onConfirm} />
        <Button size="sm" variant="ghost" label="Cancel" onClick={onCancel} ref={focusOnMount} />
      </span>
    </fieldset>
  );
}

/**
 * The line above the composer while it holds a message being edited, as the terminal titles its /edit box: what Send
 * and Cancel do, and that the message's images stay attached when it has any this page knows of. Send is the
 * composer's own (Enter too); Cancel, like Escape, leaves the message as it was. Which message it is shows in the
 * transcript, where its bubble is marked.
 */
export function EditingBar({ onCancel, images = 0 }: { onCancel: () => void; images?: number }): ReactNode {
  return (
    <div className="editing-bar">
      <span className="editing-bar-icon" aria-hidden="true">
        <Icon icon={Pencil} />
      </span>
      <span className="editing-bar-text">{editingLine(images)}</span>
      <Button size="sm" variant="ghost" label="Cancel edit" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

/** What the composer is told while a message is edited: where Enter sends, and how it hears the box change. */
export interface EditingComposer {
  onSend?: (text: string, images: string[]) => Promise<void>;
  onDraftChange: (text: string, images: string[]) => void;
}

/** Whether a step changed anything drawn: the row of buttons, the question, the bar. What the box holds is not. */
const redrawn = (a: Revising, b: Revising) =>
  a.editing !== b.editing || a.confirming !== b.confirming || a.pending !== b.pending || a.refocus !== b.refocus;

/**
 * Edit, Retry and Delete for one conversation: the buttons under its messages, the inline question before a delete,
 * and the edit in the composer. Every change goes through session.revise; when one goes ahead the engine resets the
 * transcript and replays what is left, so nothing here edits the transcript itself. A refusal is the engine's
 * sentence, handed to `onError` as it is.
 *
 * The state and its transitions are reviseStep's (web/src/revise.ts); this hook only keeps the state, puts in the
 * composer what a step says to, and talks to the engine. While a message is edited the composer sends through
 * `composer.onSend`: Enter and the composer's own Send both send it in place of the old message.
 */
export function useRevisions({
  connection,
  sessionId,
  blocks,
  busy,
  onError,
}: {
  connection: Pick<Connection, 'request'>;
  sessionId: string;
  blocks: Block[];
  busy: boolean;
  onError: (message: string) => void;
}) {
  const store = useRef<Revising>(revising(sessionId));
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  // The handlers outlive the render that made them (the composer keeps onDraftChange), so they read these.
  const latest = useRef({ connection, blocks, onError });
  latest.current = { connection, blocks, onError };

  const step = useCallback((event: RevisingEvent) => {
    const before = store.current;
    const { state, fill } = reviseStep(before, event);
    store.current = state;
    if (fill) setDraft(fill.text, state.sessionId, { images: fill.images, replace: true });
    if (redrawn(before, state)) redraw();
  }, []);

  // The page reuses this view for the next conversation it opens: an edit, a question or a draft set aside belongs to
  // the conversation it was made in.
  useEffect(() => step({ type: 'session', sessionId }), [step, sessionId]);

  const revise = async (action: Revision, turn: number, text?: string) => {
    step({ type: 'pending', on: true });
    const { sessionId } = store.current;
    // An edit or a retry sends the message again with the images it was sent with: it shows them, as it did.
    const resend = action === 'delete' ? undefined : resendingSent(sessionId, turn, text);
    try {
      const refused = await submitRevision(
        (method, params) => latest.current.connection.request(method, params),
        reviseParams(sessionId, action, turn, text),
      );
      // The answer comes after the revise's reset on the same socket, and this runs before the next frame is read.
      if (refused) resend?.refused();
      else resend?.answered();
      return refused;
    } finally {
      step({ type: 'pending', on: false });
    }
  };
  const say = (refused: string | undefined) => refused && latest.current.onError(refused);

  const act = (offer: RevisionOffer) => {
    if (offer.action === 'delete') return step({ type: 'ask', id: offer.id });
    step({ type: 'answered' });
    if (offer.action === 'retry') return void revise('retry', offer.turn).then(say);
    const message = latest.current.blocks.find((b) => b.id === offer.id);
    if (message?.kind === 'user') step({ type: 'edit', message, blocks: latest.current.blocks });
  };

  /** The composer's send while a message is edited: a refusal is thrown, and the composer puts the text back. */
  const sendEdit = async (text: string, images: string[]) => {
    step({ type: 'sending' });
    const plan = editPlan(store.current, text, images, latest.current.blocks);
    const refused = 'refused' in plan ? plan.refused : await revise('edit', plan.turn, text);
    if (refused) throw new Error(refused);
    step({ type: 'edited' });
  };

  const onDraftChange = useCallback(
    (text: string, images: string[]) => step({ type: 'typed', held: { text, images } }),
    [step],
  );

  const state = store.current;
  const actionsFor = (message: MessageBlock): MessageAction[] => {
    const now = store.current;
    if (message.kind === 'user' && message.turn !== undefined && message.id === now.confirming) {
      // The number is this block's: a reset replaces every block, so the question can't outlive the numbering it
      // was asked under. A change another client makes after this page last heard is still a race the protocol
      // would have to close (session.revise names a message by number alone).
      const turn = message.turn;
      return [
        {
          id: 'confirm',
          render: () => (
            <DeleteConfirm
              id={message.id}
              question={deleteQuestion(message, latest.current.blocks)}
              onConfirm={() => {
                step({ type: 'answered' });
                void revise('delete', turn).then(say);
              }}
              onCancel={() => step({ type: 'unask' })}
            />
          ),
        },
      ];
    }
    const offers = revisionsFor(message, latest.current.blocks, { busy, pending: now.pending });
    return revisionActions(offers, act, now.refocus);
  };

  const onDockKeyDown = (e: KeyboardEvent) => {
    if (!leavesEdit(e, store.current)) return;
    e.preventDefault();
    step({ type: 'cancel' });
  };
  /** The editing bar, saying the message's images stay attached when this page sent it with some. */
  const editingBar = () => {
    const { editing, sessionId: id } = store.current;
    if (!editing) return undefined;
    const images = sentImages(id, latest.current.blocks).get(editing.id)?.length ?? 0;
    return <EditingBar images={images} onCancel={() => step({ type: 'cancel' })} />;
  };
  return {
    actionsFor,
    /** Read when the page draws the composer; a getter, so a test driving the hook sees the state as it is now. */
    get composer(): EditingComposer {
      return { onSend: store.current.editing ? sendEdit : undefined, onDraftChange };
    },
    onDockKeyDown,
    /** Read when the page draws the dock; a getter, like `composer`. */
    get bar() {
      return editingBar();
    },
    /** The block of the message being edited, which the transcript marks. */
    editing: state.editing?.id,
  };
}
