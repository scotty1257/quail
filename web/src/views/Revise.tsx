import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';

import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { Block } from '../../../src/interaction/blocks';
import type { ComposerController } from '../composing';
import type { Connection } from '../connection';
import { messageBox, type Next, takeOver } from '../focus';
import { EditPencil, GitFork, Restart, Trash } from '../icons';
import {
  deleteQuestion,
  editArrived,
  editingLine,
  editPlan,
  type Held,
  keptEdit,
  keptLine,
  keptName,
  leavesEdit,
  messageOf,
  type Offered,
  REVISE_PENDING,
  REVISE_WHILE_BUSY,
  type Revising,
  type RevisingEvent,
  type Revision,
  type RevisionOffer,
  reviseParams,
  reviseStep,
  revising,
  revisionAnchor,
  revisionsFor,
  submitFork,
  submitRevision,
  unsentEdit,
} from '../revise';
import { resendingSent, sentImages } from '../sent';
import { dropEdit, type KeptEdit, keepEdit, keptEdits, subscribeUnsent } from '../unsent';
import { focusOnMount, type MessageAction } from './MessageActions';
import type { MessageBlock } from './Transcript';

const ICONS: Record<Offered, typeof EditPencil> = { edit: EditPencil, retry: Restart, delete: Trash, fork: GitFork };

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
export function EditingBar({ onCancel, line }: { onCancel: () => void; line: string }): ReactNode {
  return (
    <div className="editing-bar">
      <span className="editing-bar-icon" aria-hidden="true">
        <Icon icon={EditPencil} />
      </span>
      <span className="editing-bar-text">{line}</span>
      <Button size="sm" variant="ghost" label="Cancel edit" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

/** An edit's words that were not sent, and whether its message is still as it was, so that Edit can go on with them. */
interface Waiting {
  edit: KeptEdit;
  there: boolean;
}

/** Each edit's name, with its place among those for the same message when there are several. */
function keptNames(edits: Waiting[]): string[] {
  const names = edits.map(({ edit }) => keptName(edit));
  return names.map((name, i) => {
    const same = names.filter((other) => other === name).length;
    const place = names.slice(0, i + 1).filter((other) => other === name).length;
    return same > 1 ? `${name}, ${place} of ${same}` : name;
  });
}

/**
 * The words of edits that were not sent, above the message box until the owner uses or discards them. They are shown
 * whole: when their message changed or went since, they belong to nothing on the page, and the owner may want a part.
 */
export function KeptEdits({
  edits,
  off,
  onUse,
  onDiscard,
}: {
  edits: Waiting[];
  /** Why no message can be edited now, if so. */
  off?: string;
  onUse: (edit: KeptEdit) => void;
  onDiscard: (edit: KeptEdit) => void;
}): ReactNode {
  const names = keptNames(edits);
  return (
    <div className="kept-edits">
      {edits.map(({ edit, there }, i) => (
        <section className="editing-bar kept-edit" key={`${i}:${edit.turn}`} aria-label={names[i]}>
          <div className="editing-bar-text">
            <p dir="auto">{keptLine(edit, there)}:</p>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: long words scroll, and the keyboard has to reach them. */}
            <p className="kept-edit-words" dir="auto" tabIndex={0}>
              {edit.text}
            </p>
          </div>
          <Button
            size="sm"
            variant="ghost"
            label={there ? 'Edit message' : 'Add to message box'}
            isDisabled={there && off !== undefined}
            tooltip={there ? off : undefined}
            onClick={() => onUse(edit)}
          />
          <Button size="sm" variant="ghost" label="Discard" onClick={() => onDiscard(edit)} />
        </section>
      ))}
    </div>
  );
}

/** The part of the composer Edit works through: it fills the box, sends in its place, and hears the box change. */
export type EditingComposer = Pick<ComposerController, 'fill' | 'divert' | 'subscribe' | 'getSnapshot'>;

/** The first button under each message, in the transcript's order; a message with none has none here. */
const messageButtons = (): HTMLElement[] => messageRows().flatMap((row) => firstButton(row) ?? []);
const firstButton = (row: Element) => row.querySelector<HTMLElement>('.message-action');

/**
 * Keeps the focus through a revision, whose button goes away with the message or the question it was in. `hold` is
 * called as the revision is sent, and what it returns once the engine has answered: refused, the same message takes
 * the focus back; made, `next` takes it, but only when the rebuilt transcript is drawn (`caughtUp`), since the reset
 * draws an empty one first. Nothing moves when the focus was elsewhere, as for an edit sent from the composer.
 */
function useFocusAfterRevision(caughtUp: boolean, sessionId: string) {
  const waiting = useRef<{ sessionId: string; next: Next }>(undefined);
  useEffect(() => {
    if (!caughtUp || !waiting.current) return;
    if (waiting.current.sessionId === sessionId) takeOver(waiting.current.next);
    waiting.current = undefined;
  });
  return (next: Next) => {
    // No document in a test that drives the hook without a browser.
    const row = globalThis.document?.activeElement?.closest('[data-message]');
    return (refused: boolean) => {
      if (row && refused) takeOver(() => firstButton(row));
      else if (row) waiting.current = { sessionId, next };
    };
  };
}

/** The rows of the messages, in the transcript's order. */
const messageRows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-message]')];

/**
 * Keeps the focus among the messages when another device changes the conversation. The engine then has the page draw
 * it again from empty, so the button that had the focus goes, whether its own message was deleted or another. The
 * message in its place takes the focus, or the last one left, at its first button: Copy, whose next Enter does no harm.
 * With no message left nothing takes it: in the message box, the words or the Enter meant for a button would be sent.
 */
function useFocusAfterRebuild(caughtUp: boolean, sessionId: string) {
  const held = useRef<{ sessionId: string; place: number }>(undefined);
  const wasWhole = useRef(caughtUp);
  // Read in render, while the rows that are about to go are still in the page; a render that runs twice reads the same.
  if (wasWhole.current && !caughtUp) {
    const place = messageRows().findIndex((row) => row.contains(document.activeElement));
    held.current = place < 0 ? undefined : { sessionId, place };
  }
  wasWhole.current = caughtUp;
  useEffect(() => {
    const had = held.current;
    if (!caughtUp || !had) return;
    held.current = undefined;
    const rows = messageRows();
    const row = rows[had.place] ?? rows.at(-1);
    if (had.sessionId === sessionId && row) takeOver(() => firstButton(row));
  });
}

/** Whether a step changed anything drawn: the row of buttons, the question, the bar. What the box holds is not. */
const redrawn = (a: Revising, b: Revising) =>
  a.editing !== b.editing || a.confirming !== b.confirming || a.pending !== b.pending || a.refocus !== b.refocus;

/**
 * Edit, Retry, Delete and Fork for one conversation: the buttons under its messages, the inline question before a
 * delete, and the edit in the composer. Every change goes through session.revise; when one goes ahead the engine resets the
 * transcript and replays what is left, so nothing here edits the transcript itself. A refusal is the engine's
 * sentence, handed to `onError` as it is.
 *
 * The state and its transitions are reviseStep's (web/src/revise.ts); this hook only keeps the state, puts in the
 * composer what a step says to, and talks to the engine. While a message is edited the composer's sends are diverted
 * here: Enter and the composer's own Send both send it in place of the old message. Once it is on its way the box is
 * the draft's again, and what is sent from there is a message of its own.
 */
export function useRevisions({
  connection,
  sessionId,
  blocks,
  busy,
  onError,
  onSending,
  composer,
  caughtUp,
}: {
  connection: Pick<Connection, 'request'>;
  sessionId: string;
  blocks: Block[];
  busy: boolean;
  onError: (message: string) => void;
  /** A revision is leaving. What it returns is called once the engine has made it. */
  onSending?: () => () => void;
  /** The conversation's composer, which this fills and sends through while a message is edited. */
  composer: EditingComposer;
  /** The transcript is whole: no replay, and no rebuild after a revision, is still arriving. */
  caughtUp: boolean;
}) {
  const store = useRef<Revising>(revising(sessionId));
  const waiting = () => keptEdits(sessionId);
  const kept = useSyncExternalStore(subscribeUnsent, waiting, waiting);
  // Sent after all: it is in the conversation, and the page may not go on offering to send it.
  useEffect(() => {
    if (!caughtUp) return;
    for (const edit of kept) if (editArrived(edit, blocks)) dropEdit(sessionId, edit);
  }, [kept, blocks, caughtUp, sessionId]);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  // The handlers outlive the render that made them (the composer keeps the divert), so they read these.
  const latest = useRef({ connection, blocks, onError, composer, sendEdit: async (_t: string, _i: string[]) => {} });
  latest.current = { ...latest.current, connection, blocks, onError, composer };
  /** The composer's send while a message is edited; one function for the hook's life, calling the latest render's. */
  const [divert] = useState(() => (text: string, images: string[]) => latest.current.sendEdit(text, images));

  const step = useCallback(
    (event: RevisingEvent) => {
      const before = store.current;
      const { state, fill, keep } = reviseStep(before, event);
      store.current = state;
      if (keep) keepEdit(before.sessionId, keep);
      const { composer } = latest.current;
      if (state.editing) composer.divert(divert, (late) => step({ type: 'late', late }));
      else composer.divert(undefined);
      // A refusal can come at any moment, so it takes no focus: the owner may be typing somewhere else.
      if (fill) composer.fill(fill, { replace: true, quiet: event.type === 'refused' });
      if (redrawn(before, state)) redraw();
    },
    [divert],
  );

  /** What the composer holds changed. */
  const onDraftChange = useCallback(
    (text: string, images: string[], returned?: Held['returned']) =>
      step({ type: 'typed', held: { text, images, ...(returned ? { returned } : {}) } }),
    [step],
  );

  // The hook hears the box as it changes: its words and images, each change once. What the box holds when the hook
  // starts listening counts too (a draft can fill it as the page mounts).
  useEffect(() => {
    let last = composer.getSnapshot();
    onDraftChange(last.text, last.images, last.returned);
    return composer.subscribe(() => {
      const now = composer.getSnapshot();
      if (now.text === last.text && now.images === last.images) return;
      last = now;
      onDraftChange(now.text, now.images, now.returned);
    });
  }, [composer, onDraftChange]);

  // The page reuses this view for the next conversation it opens: an edit, a question or a draft set aside belongs to
  // the conversation it was made in.
  useEffect(() => step({ type: 'session', sessionId }), [step, sessionId]);
  // Once the page is gone, a refused edit has no box to open in: its words are kept, as an open edit's are.
  useEffect(
    () => () => {
      const unsent = unsentEdit(store.current);
      if (unsent) keepEdit(store.current.sessionId, unsent);
      store.current = { ...store.current, sent: undefined };
    },
    [],
  );

  const holdFocus = useFocusAfterRevision(caughtUp, sessionId);
  useFocusAfterRebuild(caughtUp, sessionId);
  const revise = async (action: Revision, turn: number, text?: string) => {
    // A deleted message takes everything after it along, so the last one left is its neighbour. A retried answer is
    // on its way again, and what the owner does meanwhile is write.
    const focus = holdFocus(action === 'delete' ? () => messageButtons().at(-1) ?? messageBox() : messageBox);
    step({ type: 'pending', on: true });
    const taken = onSending?.();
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
      else {
        resend?.answered();
        taken?.();
      }
      focus(refused !== undefined);
      return refused;
    } finally {
      step({ type: 'pending', on: false });
    }
  };
  const say = (refused: string | undefined) => refused && latest.current.onError(refused);

  /** Changes nothing here. The buttons are off until the engine answers: a second press would make a second copy. */
  const fork = async (turn: number) => {
    step({ type: 'pending', on: true });
    say(await submitFork((method, params) => latest.current.connection.request(method, params), sessionId, turn));
    step({ type: 'pending', on: false });
  };

  const act = (offer: RevisionOffer) => {
    if (offer.action === 'fork') return void fork(offer.turn);
    if (offer.action === 'delete') return step({ type: 'ask', id: offer.id });
    step({ type: 'answered' });
    if (offer.action === 'retry') return void revise('retry', offer.turn).then(say);
    const message = latest.current.blocks.find((b) => b.id === offer.id);
    if (message?.kind === 'user') openEdit(message);
  };

  /** Edit under a message, with the words kept for it if there are any: the last ones, when none are named. */
  const openEdit = (message: Extract<Block, { kind: 'user' }>, named?: KeptEdit) => {
    const { blocks } = latest.current;
    const edit = named ?? keptEdits(sessionId).findLast((e) => messageOf(e, blocks)?.id === message.id);
    step({ type: 'edit', message, blocks, ...(edit ? { words: edit.text } : {}) });
    if (edit) dropOnceInBox(edit);
  };
  /** The box can refuse words (the page is held), or keep others that were typed in an open edit. */
  const dropOnceInBox = (edit: KeptEdit) => {
    if (latest.current.composer.getSnapshot().text.endsWith(edit.text)) dropEdit(sessionId, edit);
  };
  const goOnWith = (edit: KeptEdit) => {
    const message = messageOf(edit, latest.current.blocks);
    if (message) return openEdit(message, edit);
    latest.current.composer.fill({ text: edit.text, images: [] }, { append: true });
    dropOnceInBox(edit);
  };
  const discardKept = (edit: KeptEdit) => {
    dropEdit(sessionId, edit);
    // The button pressed still has the focus: it goes with the next draw.
    takeOver(messageBox, document.activeElement ?? undefined);
  };

  /**
   * The composer's send while a message is edited. A refusal is thrown for the composer to say, with the words back in
   * the edit by then. One that comes before anything is sent puts them back at once: the composer has cleared its box,
   * and is about to say so, which would end the edit.
   */
  latest.current.sendEdit = async (text: string, images: string[]) => {
    const plan = editPlan(store.current, text, images, latest.current.blocks);
    if ('refused' in plan) {
      latest.current.composer.fill({ text, images }, { replace: true });
      throw new Error(plan.refused);
    }
    step({ type: 'sent', text });
    const { sent } = store.current;
    const refused = await revise('edit', plan.turn, text);
    if (!refused) return step({ type: 'edited', sent });
    // The owner left before the answer came.
    if (sent && store.current.sent !== sent) keepEdit(sessionId, keptEdit(sent.editing, text));
    step({ type: 'refused', sent, there: latest.current.blocks.some((b) => b.id === sent?.editing.id) });
    throw new Error(refused);
  };

  const state = store.current;
  // The same function until what it answers changes, so the transcript's rows are not drawn again for every word
  // streamed. What it calls reads the latest render through `latest` and `store`, so an older one does no harm.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these say when its answers change; see above
  const actionsFor = useCallback(
    (message: MessageBlock): MessageAction[] => {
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
    },
    [busy, revisionAnchor(blocks), state.confirming, state.pending, state.refocus],
  );

  const onDockKeyDown = (e: KeyboardEvent) => {
    if (!leavesEdit(e.nativeEvent, store.current)) return;
    e.preventDefault();
    step({ type: 'cancel' });
  };
  /**
   * The editing bar, saying the message's images stay attached when it has some; with no edit open, the words of those
   * that were not sent. Until the transcript is whole nobody can say whether their messages are there.
   */
  const editingBar = () => {
    const { editing, pending, sessionId: id } = store.current;
    if (!editing) {
      if (!caughtUp || kept.length === 0) return undefined;
      const edits = kept.map((edit) => ({ edit, there: messageOf(edit, blocks) !== undefined }));
      const off = pending ? REVISE_PENDING : busy ? REVISE_WHILE_BUSY : undefined;
      return <KeptEdits edits={edits} off={off} onUse={goOnWith} onDiscard={discardKept} />;
    }
    const { blocks: shown } = latest.current;
    const message = shown.find((b) => b.id === editing.id);
    const saved = message?.kind === 'user' ? message.images : undefined;
    const images = sentImages(id, shown).get(editing.id) ?? saved;
    const line = editingLine(editing, shown, images?.length);
    return <EditingBar line={line} onCancel={() => step({ type: 'cancel' })} />;
  };
  return {
    actionsFor,
    onDockKeyDown,
    /** What the composer holds changed; the hook hears this from the composer itself, and a test calls it directly. */
    onDraftChange,
    /** Read when the page draws the dock; a getter, so a test driving the hook sees the state as it is now. */
    get bar() {
      return editingBar();
    },
    /** The block of the message being edited, which the transcript marks. */
    editing: state.editing?.id,
  };
}
