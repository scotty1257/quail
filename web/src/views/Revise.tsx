import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Pencil, RotateCcw, SendHorizontal, Trash2 } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { Block } from '../../../src/interaction/blocks';
import type { Connection } from '../connection';
import { setDraft } from '../draft';
import {
  DELETE_QUESTION,
  editEndsOn,
  editingLine,
  editRefusal,
  type Revision,
  type RevisionOffer,
  reviseParams,
  revisionsFor,
  submitRevision,
} from '../revise';
import type { MessageAction } from './MessageActions';
import type { MessageBlock } from './Transcript';

const ICONS: Record<Revision, typeof Pencil> = { edit: Pencil, retry: RotateCcw, delete: Trash2 };

/** The revision buttons for a message's row, each pressing `act` with its offer. */
export function revisionActions(offers: RevisionOffer[], act: (offer: RevisionOffer) => void): MessageAction[] {
  return offers.map((offer) => ({
    id: offer.action,
    label: offer.label,
    icon: ICONS[offer.action],
    onAct: () => act(offer),
    ...(offer.reason ? { reason: offer.reason } : {}),
  }));
}

/**
 * The question a Delete asks, in the row under the message in place of its buttons: the engine's delete never asks,
 * so the page does, as /delete does with its yes/no. Cancel takes focus, since the button that opened it is gone and
 * Enter should not delete by accident; Escape answers Cancel.
 */
export function DeleteConfirm({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }): ReactNode {
  const box = useRef<HTMLFieldSetElement>(null);
  const textId = useId();
  useEffect(() => {
    // Cancel is the last button.
    [...(box.current?.querySelectorAll('button') ?? [])].at(-1)?.focus();
  }, []);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    onCancel();
  };
  return (
    <fieldset ref={box} className="message-confirm" aria-labelledby={textId} onKeyDown={onKeyDown}>
      <span id={textId}>{DELETE_QUESTION}</span>
      <span className="message-confirm-buttons">
        <Button size="sm" variant="destructive" label="Delete" onClick={onConfirm} />
        <Button size="sm" variant="ghost" label="Cancel" onClick={onCancel} />
      </span>
    </fieldset>
  );
}

/**
 * The line above the composer while it holds a message being edited, as the terminal titles its /edit box: which
 * message, that Enter sends it in place of the old one and Escape leaves it. Resend does what Enter does.
 */
export function EditingBar({
  turn,
  onResend,
  onCancel,
}: {
  turn: number;
  onResend: () => void;
  onCancel: () => void;
}): ReactNode {
  return (
    <div className="editing-bar">
      <span className="editing-bar-icon" aria-hidden="true">
        <Icon icon={Pencil} />
      </span>
      <span className="editing-bar-text">{editingLine(turn)}</span>
      <IconButton
        size="sm"
        variant="primary"
        label="Resend"
        tooltip="Send it in place of the old one"
        icon={<Icon icon={SendHorizontal} />}
        onClick={onResend}
      />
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

/**
 * Edit, Retry and Delete for one conversation: the buttons under its messages, the inline question before a delete,
 * and the edit in the composer. Every change goes through session.revise; when one goes ahead the engine resets the
 * transcript and replays what is left, so nothing here edits the transcript itself. A refusal is the engine's
 * sentence, handed to `onError` as it is.
 *
 * An edit puts the message's words in the composer (the engine keeps the images it was sent with) and, until it is
 * sent or left, the composer sends through `onSend` here: Enter, the composer's own Send and the bar's Resend all
 * send it in place of the old message. Escape (the bar's Cancel) leaves the message as it was and gives the composer
 * back what it held before; clearing the box leaves it too.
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
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState<number>();
  const [editing, setEditingState] = useState<number>();
  const editingRef = useRef<number>(undefined);
  const setEditing = (turn: number | undefined) => {
    editingRef.current = turn;
    setEditingState(turn);
  };
  /** What the composer holds now, and held before the edit began. */
  const draft = useRef({ text: '', images: [] as string[] });
  const before = useRef('');
  /** The composer cleared its box to send the edit; until its text comes back (a refusal), an empty box is that. */
  const sending = useRef(false);

  const revise = async (action: Revision, turn: number, text?: string) => {
    setPending(true);
    try {
      return await submitRevision(
        (method, params) => connection.request(method, params),
        reviseParams(sessionId, action, turn, text),
      );
    } finally {
      setPending(false);
    }
  };

  const act = (offer: RevisionOffer) => {
    if (offer.action === 'delete') return setConfirming(offer.turn);
    setConfirming(undefined);
    if (offer.action === 'retry') {
      return void revise('retry', offer.turn).then((refused) => refused && onError(refused));
    }
    const message = blocks.find((b) => b.kind === 'user' && b.turn === offer.turn);
    if (message?.kind !== 'user') return;
    if (editingRef.current === undefined) before.current = draft.current.text;
    setEditing(offer.turn);
    setDraft(message.text, sessionId);
  };

  const sendEdit = async (text: string, images: string[]) => {
    const turn = editingRef.current;
    if (turn === undefined) return;
    sending.current = true;
    const refused = editRefusal(text, images) ?? (await revise('edit', turn, text));
    if (refused) throw new Error(refused);
    sending.current = false;
    setEditing(undefined);
  };

  const cancelEdit = () => {
    if (editingRef.current === undefined) return;
    setEditing(undefined);
    setDraft(before.current, sessionId);
  };

  const onDraftChange = useCallback((text: string, images: string[]) => {
    draft.current = { text, images };
    if (text.trim() !== '') sending.current = false;
    if (editingRef.current !== undefined && editEndsOn(text, sending.current)) {
      editingRef.current = undefined;
      setEditingState(undefined);
    }
  }, []);

  /** The bar's Resend: what Enter would send, cleared from the box once the engine took it. */
  const resend = () => {
    const { text, images } = draft.current;
    if (text.trim() === '') return;
    void sendEdit(text.trim(), images).then(
      () => setDraft('', sessionId),
      (e: Error) => {
        sending.current = false;
        onError(e.message);
      },
    );
  };

  const actionsFor = (message: MessageBlock): MessageAction[] => {
    if (message.kind === 'user' && message.turn !== undefined && message.turn === confirming) {
      return [
        {
          id: 'confirm',
          render: () => (
            <DeleteConfirm
              onConfirm={() => {
                setConfirming(undefined);
                void revise('delete', message.turn as number).then((refused) => refused && onError(refused));
              }}
              onCancel={() => setConfirming(undefined)}
            />
          ),
        },
      ];
    }
    return revisionActions(revisionsFor(message, blocks, { busy, pending }), act);
  };

  const composer: EditingComposer = { onSend: editing === undefined ? undefined : sendEdit, onDraftChange };
  const onDockKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || editingRef.current === undefined) return;
    e.preventDefault();
    cancelEdit();
  };
  const bar = editing !== undefined && <EditingBar turn={editing} onResend={resend} onCancel={cancelEdit} />;
  return { actionsFor, composer, onDockKeyDown, bar };
}
