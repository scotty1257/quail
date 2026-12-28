import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { ChatComposer, ChatSendButton } from '@astryxdesign/core/Chat';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { isImeKeyEvent } from '@astryxdesign/core/utils';

import {
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { nameInOneLine } from '../../../src/util/text';
import { type Attachment, dataUrl, imageRoom, isPicture, openedPicture, type Picture } from '../attachment';
import { attachItems, canCapture, imageFiles, pastedText, pasteSource } from '../capture';
import {
  codeSegments,
  editBetween,
  fencedPaste,
  hasFence,
  type Indented,
  indentAt,
  insideFence,
  outdentAt,
  type TextSegment,
} from '../codefence';
import {
  type ComposerHint,
  composerHints,
  composerKey,
  composerPlaceholder,
  dictationKey,
  hintsDescription,
  holdFocus,
  insertSpoken,
  markKeyboardFocus,
  tabLeavesAfter,
} from '../composer';
import { type ComposerAsk, composerAskStep, composerAsks } from '../composerask';
import { type ComposerController, type SendTo, useComposerController, useComposerSnapshot } from '../composing';
import type { Connection } from '../connection';
import { desktopBridge, MAX_MENTIONED_FILES } from '../desktop';
import { blankIn } from '../draft';
import { insertUndoable } from '../editinsert';
import { watchEscape } from '../escape';
import { carriesFiles, dropHint, takeDroppedFiles } from '../filedrop';
import { type Dropped, mentionsOf, namesOnly, sortDropped, withMentions } from '../filemention';
import { highlight } from '../highlight';
import { Plus, Xmark } from '../icons';
import { isChord, justAnswered } from '../questionfocus';
import { rowAction, rowSubjects } from '../rowname';
import { showCaret } from '../showcaret';
import {
  changesNothing,
  type Edges,
  gapBetween,
  type MenuPlacement,
  type MenuRow,
  type MenuSection,
  menuPlacement,
  roomAround,
} from '../slashmenu';
import { type StopTarget, sendStop } from '../stop';
import { isKeyboardFold, watchKeyboardFold } from '../viewport';
import { sayHere } from '../voice/say';
import { stopSpeaking } from '../voice/speaker';
import { type DictationPhase, useDictation } from '../voice/useDictation';
import { ImageViewer } from './ImageViewer';
import { menuList, optionId, showSelected } from './menulist';
import { RisingBanner } from './page';
import { ScreenshotPicker } from './ScreenshotPicker';
import { MicButton, VoiceAnnouncer } from './Voice';

/** What a key does on a focused thumbnail: Delete and Backspace remove the image, as they would a character. */
export function thumbnailKey(key: string): 'remove' | undefined {
  if (key === 'Delete' || key === 'Backspace') return 'remove';
  return undefined;
}

/**
 * The files the picker was given, taken out of it: the picker is emptied, so choosing the same file again (after
 * removing it, or to attach it twice) still reports a change.
 */
export function takeFiles(input: { files: FileList | File[] | null; value: string }): File[] {
  const files = [...(input.files ?? [])];
  input.value = '';
  return files;
}

/**
 * What a thumbnail shows: the image, or, when the browser cannot draw it (a HEIC photo in Chrome), its file name in a
 * small tile, so the image is still there to open and remove instead of collapsing to nothing. `failed` is the source
 * that last failed to load: only those bytes are a tile, so an image an edit replaced is tried again. `onBroken` is
 * called when the image fails to load.
 */
export function ThumbnailFace({
  name,
  src,
  failed,
  onBroken,
}: {
  name: string;
  src: string;
  failed: string | undefined;
  onBroken: () => void;
}): ReactNode {
  if (failed === src) return <span className="attachment-name">{nameInOneLine(name)}</span>;
  return <img src={src} alt="" onError={onBroken} />;
}

/** A thumbnail that remembers which bytes failed to load (ThumbnailFace decides what that means). */
function Thumbnail({ image }: { image: Attachment }): ReactNode {
  const src = dataUrl(image);
  const [failed, setFailed] = useState<string>();
  return <ThumbnailFace name={image.name} src={src} failed={failed} onBroken={() => setFailed(src)} />;
}

/**
 * The images attached to the message being written. Each is two buttons: the thumbnail opens the image in the viewer,
 * and a small one at its corner removes it. Delete or Backspace on a focused thumbnail removes it too.
 */
export function Attachments({
  attachments,
  onOpen,
  onRemove,
}: {
  attachments: Attachment[];
  onOpen: (id: string) => void;
  onRemove: (id: string) => void;
}): ReactNode {
  if (!attachments.length) return null;
  return (
    <ul className="attachments" aria-label="Attached images">
      {attachments.map((a) => (
        <li key={a.id} className="attachment">
          <button
            type="button"
            className="attachment-open"
            aria-label={`Open ${nameInOneLine(a.name)}`}
            // The mark on an edited image is its description, so the keyboard hears it with the button.
            aria-describedby={a.edited ? `${a.id}-edited` : undefined}
            data-attachment={a.id}
            onClick={() => onOpen(a.id)}
            onKeyDown={(e) => {
              if (thumbnailKey(e.key) !== 'remove') return;
              e.preventDefault();
              onRemove(a.id);
            }}
          >
            <Thumbnail image={a} />
          </button>
          <button
            type="button"
            className="attachment-remove"
            aria-label={`Remove ${nameInOneLine(a.name)}`}
            onClick={() => onRemove(a.id)}
          >
            <Xmark aria-hidden="true" />
          </button>
          {a.edited && (
            <span id={`${a.id}-edited`} className="attachment-edited">
              Edited
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The label over the queued messages: that they go by themselves, or, once Stop has left them there, that they don't. */
export const queuedLabel = (stopped: boolean): string =>
  stopped ? 'Not sent: Quail was stopped.' : 'Queued, sends when Quail is done';

/** The label over the one that goes into the running turn, in the terminal's words (src/ui/queuedrows.tsx). */
const GOES_IN_LABEL = 'Goes in after this step';

/**
 * The label, while Quail works, over the ones it does not send when done: Stop left them, or the engine closed. Into a
 * running turn each can be sent now; while a command holds the conversation there is none.
 */
const forOwnerLabel = (turnRuns: boolean): string =>
  turnRuns ? 'Not sent until you press Send now.' : 'Not sent: press Send once Quail is done.';

/** How long something passing lasts before the page says it, in ms, so that a line about it does not flash. */
const SAID_AFTER_MS = 200;

/** Whether `on` has held long enough to be said (SAID_AFTER_MS). */
function useLasting(on: boolean): boolean {
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!on) return setLasting(false);
    const timer = setTimeout(() => setLasting(true), SAID_AFTER_MS);
    return () => clearTimeout(timer);
  }, [on]);
  return on && lasting;
}

/** What pressing a queued message, its Send or its ✕ does; each names it by its place in the queue. */
interface QueuedActions {
  onSend: (index: number) => void;
  onEdit: (index: number) => void;
  onRemove: (index: number) => void;
}

/**
 * The messages queued while quail works, above the box under a small label, first to go at the top. Pressing one
 * puts it back in the box to edit; its ✕ drops it. While a turn runs (`turnRuns`) each can be sent into it, and the one
 * that was (`next`, its place) stands first until it goes in. Once Stop has left them waiting (`stopped`), each can be
 * sent. Until then those that wait for the owner (`forOwner`, their places) are listed apart, as they don't go when
 * quail is done.
 */
export function QueuedMessages({
  queue,
  forOwner = [],
  next,
  turnRuns = false,
  stopped = false,
  ...actions
}: {
  queue: string[];
  forOwner?: readonly number[];
  next?: number;
  turnRuns?: boolean;
  stopped?: boolean;
} & QueuedActions): ReactNode {
  if (!queue.length) return null;
  const subjects = rowSubjects(queue.map((name) => ({ name })));
  const rows = queue.map((text, index) => ({ text, index, subject: subjects[index] }));
  const goesIn = (row: QueuedRow) => !stopped && row.index === next;
  const apart = (row: QueuedRow) => !stopped && !goesIn(row) && forOwner.includes(row.index);
  const rest = rows.filter((r) => !goesIn(r) && !apart(r));
  const send = stopped ? 'Send' : turnRuns ? 'Send now' : undefined;
  return (
    <div className="queued">
      <QueuedList label={GOES_IN_LABEL} rows={rows.filter(goesIn)} {...actions} />
      <QueuedList label={queuedLabel(stopped)} rows={rest} send={send} {...actions} />
      <QueuedList label={forOwnerLabel(turnRuns)} rows={rows.filter(apart)} send={send} {...actions} />
    </div>
  );
}

interface QueuedRow {
  text: string;
  /** Its place in the whole queue. */
  index: number;
  /** What its buttons say it is about: its first words. */
  subject: string;
}

function QueuedList({
  label,
  rows,
  send,
  onSend,
  onEdit,
  onRemove,
}: {
  label: string;
  rows: QueuedRow[];
  /** The words on the button that sends one; none when it can't be sent now. */
  send?: string;
} & QueuedActions): ReactNode {
  const labelId = useId();
  if (!rows.length) return null;
  return (
    <>
      <p id={labelId} className="queued-label">
        {label}
      </p>
      <ul className="queued-list" aria-labelledby={labelId}>
        {rows.map(({ text, index, subject }) => (
          // The queue holds words only, and the same words can wait twice: the place is the key.
          <li key={index} className="queued-item">
            <Tooltip content="Edit it in the box" hasHoverIndication={false}>
              <button type="button" className="queued-edit" onClick={() => onEdit(index)}>
                {text}
              </button>
            </Tooltip>
            {send && (
              <Button
                variant="ghost"
                size="sm"
                label={send}
                aria-label={rowAction(send, subject)}
                onClick={() => onSend(index)}
              />
            )}
            <IconButton
              className="queued-remove"
              variant="ghost"
              size="sm"
              label={rowAction('Remove from the queue', subject)}
              icon={<Icon icon={Xmark} />}
              onClick={() => onRemove(index)}
            />
          </li>
        ))}
      </ul>
    </>
  );
}

/** What the box says while an Enter waits for pictures. */
export const WAITING_FOR_PICTURES = 'Sends when its pictures are ready, unless you change it.';

/** The line under the attached images while an Enter waits for the rest of them, with the way to stop it. */
function WaitingToSend({ onStop }: { onStop: () => void }): ReactNode {
  return (
    <div className="composer-waiting">
      <span>{WAITING_FOR_PICTURES}</span>
      <Button variant="ghost" size="sm" label="Don’t send" onClick={onStop} />
    </div>
  );
}

/** What a screen reader hears as the mic button changes. */
export const DICTATION_ANNOUNCEMENT: Record<DictationPhase, string> = {
  idle: '',
  starting: 'Opening the microphone.',
  recording: 'Recording. Press Enter to stop, Escape to cancel.',
  transcribing: 'Writing down what you said.',
};

/**
 * The send button's dip after `sends` sends: none before the first, then "a" and "b" by turns. The stylesheet gives
 * the two names one dip each, so a send restarts it even while the last one runs.
 */
export const sendDip = (sends: number): 'a' | 'b' | undefined => (sends === 0 ? undefined : sends % 2 ? 'a' : 'b');

/**
 * The composer's menu, of commands or of paths. It floats over the page beside the message box, on the side and in
 * the room menuPlacement gave it, so opening it moves nothing on the page. It is a listbox the box drives: the keys
 * stay in the box, which names the highlighted row with aria-activedescendant, and a row is chosen by Enter or Tab
 * there or by a press. A press never takes the focus from the box (holdFocus), and the pointer moves the highlight as
 * the arrows do. A section with a heading is a group the heading names (the whole list of commands, by kind); the
 * rows are counted straight through the sections. Its wrapper casts the menus' drop shadow, as a popover's layer
 * does.
 */
export function ComposerMenu({
  id,
  label,
  sections,
  selected,
  placement,
  menuRef,
  onHover,
  onPick,
}: {
  /** The listbox's id, which its rows' ids are made from (menuList). */
  id: string;
  label: string;
  sections: MenuSection[];
  /** The highlighted row's place in the whole list. */
  selected: number;
  /** Where it floats: above the box, with no room of its own, until it has been measured. */
  placement?: MenuPlacement;
  menuRef?: Ref<HTMLDivElement>;
  onHover: (i: number) => void;
  onPick: (row: MenuRow) => void;
}): ReactNode {
  const room = placement ? ({ '--menu-room': `${placement.room}px` } as CSSProperties) : undefined;
  return (
    <div className="menu-lift" data-side={placement?.side ?? 'above'} style={room}>
      <Card ref={menuRef} className="menu" padding={1} onMouseDown={holdFocus}>
        {menuList({
          id,
          label,
          sections,
          selected,
          words: (row) => ({ name: row.label, hint: row.hint }),
          onHover,
          onPick,
        })}
      </Card>
    </div>
  );
}

/**
 * The edges of everything that would clip the floating menu: each scrolling area the composer sits in (a
 * conversation's transcript, the main area on home) and the part of the window that shows, which a phone's keyboard
 * shrinks.
 */
function clipsOf(el: HTMLElement): Edges[] {
  const clips: Edges[] = [];
  for (let at = el.parentElement; at; at = at.parentElement) {
    if (window.getComputedStyle(at).overflowY !== 'visible') clips.push(at.getBoundingClientRect());
  }
  const view = window.visualViewport;
  const top = view?.offsetTop ?? 0;
  clips.push({ top, bottom: top + (view?.height ?? window.innerHeight) });
  return clips;
}

/**
 * The keys that open a menu, as caps at the field's end while it is empty and idle (composerHints): `/ commands`,
 * `@ files`. They are hints, not buttons: a press on them reaches the field behind (app.css), and a screen reader hears
 * them once, as the sentence the field is described by, not as a bare slash and at sign.
 */
function KeyCaps({ id, hints }: { id: string; hints: readonly ComposerHint[] }): ReactNode {
  return (
    <>
      <span className="composer-keys" aria-hidden="true">
        {hints.map((h) => (
          <span key={h.key} className="composer-key">
            <kbd>{h.key}</kbd>
            {h.label}
          </span>
        ))}
      </span>
      <span id={id} className="sr-only">
        {hintsDescription(hints)}
      </span>
    </>
  );
}

/** One part of the copy: prose, or a run of code segments (fences and bodies) drawn as one tinted block. */
type MirrorPart = { code: false; text: string } | { code: true; lines: TextSegment[] };

/** The box's segments with each run of code ones gathered into one part, so a block's tint runs from fence to fence. */
function mirrorParts(text: string): MirrorPart[] {
  const parts: MirrorPart[] = [];
  for (const segment of codeSegments(text)) {
    const last = parts.at(-1);
    if (!segment.code) parts.push({ code: false, text: segment.text });
    else if (last?.code) last.lines.push(segment);
    else parts.push({ code: true, lines: [segment] });
  }
  return parts;
}

/** A block's body in the transcript's token colours: each token with a kind is a span the stylesheet colours. */
function CodeText({ text, lang }: { text: string; lang?: string }): ReactNode {
  // The copy is drawn again from the text on every key and holds no state, so a place is key enough here and below.
  return highlight(text, lang).map((token, i) =>
    token.kind ? (
      <span key={i} className={`tok-${token.kind}`}>
        {token.text}
      </span>
    ) : (
      token.text
    ),
  );
}

/**
 * The message box's text drawn again behind the field, while the text holds a ``` fence: the field's own words turn
 * see-through (only its caret and selection show), and this copy shows them, each fenced block on the code fill in
 * the transcript's colours. A textarea draws all its text in one face and colour, so the colours have to come from
 * beside it; a contenteditable editor would have meant rebuilding the caret, input methods, undo and dictation.
 *
 * It only lines up while it is laid out exactly as the field is (app.css: the same box, face, padding and wrapping,
 * over the field's own box), and while it is scrolled where the field is (the composer copies scrollTop). A final
 * newline gets a space after it, since the field gives the empty line after it a height and a block of text does not;
 * while a block is still open there, the space goes inside it, so the new line is on the code fill from the start.
 * A screen reader hears the field alone.
 */
export function ComposerMirror({ text, mirrorRef }: { text: string; mirrorRef?: Ref<HTMLDivElement> }): ReactNode {
  const parts = mirrorParts(text);
  const tail = text.endsWith('\n') ? ' ' : null;
  // The last part is an open block's opener or body exactly when the empty last line is in that block.
  const tailInBlock = tail !== null && insideFence(text, text.length);
  return (
    <div ref={mirrorRef} className="composer-mirror" dir="auto" aria-hidden="true">
      {parts.map((part, i) =>
        part.code ? (
          <span key={i} className="composer-code">
            {part.lines.map((line, j) =>
              line.fence ? (
                <span key={j} className="composer-fence">
                  {line.text}
                </span>
              ) : (
                <CodeText key={j} text={line.text} lang={line.lang} />
              ),
            )}
            {tailInBlock && i === parts.length - 1 ? tail : null}
          </span>
        ) : (
          part.text
        ),
      )}
      {tailInBlock ? null : tail}
    </div>
  );
}

/**
 * Puts `next` in the box as the browser's own typing would, so Command+Z undoes it like a key: the one changed range
 * (editBetween) goes in as an undoable edit, and the selection is set to `start`..`end` (a caret when they are equal).
 * When the text would not change, nothing is touched, the selection included. Where that edit is refused, the
 * composer takes the text instead (its undo history lost, as a paste the page held back loses it).
 */
function editBox(box: HTMLTextAreaElement, next: Indented, fallback: () => void) {
  if (next.value === box.value) return;
  const edit = editBetween(box.value, next.value);
  box.setSelectionRange(edit.start, edit.end);
  const done = edit.insert ? insertUndoable(box, edit) : box.ownerDocument.execCommand('delete');
  if (!done) {
    fallback();
    // The fallback's text reaches the field when React draws it, which puts the caret at the end: set it after.
    // Only then: a frame that comes late (a hidden window) would pull the caret back from keys typed since.
    requestAnimationFrame(() => box.setSelectionRange(next.start, next.end));
    return;
  }
  box.setSelectionRange(next.start, next.end);
}

/** Whether dragged text is only an address: what a picture dragged from a page brings with it. */
const isAddress = (text: string): boolean => /^(?:https?|data|blob|file):\S*$/i.test(text.trim());

/** The place in the box's text under the pointer, or undefined off the box and where the browser can't tell. */
function offsetUnder(box: HTMLTextAreaElement, e: { clientX: number; clientY: number }): number | undefined {
  const under = box.ownerDocument.caretPositionFromPoint?.(e.clientX, e.clientY);
  return under?.offsetNode === box ? under.offset : undefined;
}

/**
 * Where the owner writes. Enter sends, Shift+Enter is a new line, and a message sent while quail works waits in the
 * queue. Up in an empty box brings the last waiting message back, or goes through the ones sent before
 * (senthistory.ts). `/` lists the commands, `@` completes paths in the conversation's folder, and images come in by
 * paste, drop or the plus at the left of the box, which opens the picker (in the app, a menu that also offers
 * Screenshot…). Any other file dropped in the app is mentioned by its path (mentionDropped). An attached image opens in
 * the viewer, where it can be marked up before it is sent (ImageViewer). Stop, or Escape when nothing else has a use
 * for it (watchEscape), interrupts the turn.
 *
 * On the home page it runs before a conversation exists: no `sessionId`, so no `@` menu (paths complete in a
 * conversation's folder) and no commands that need a conversation (offeredCommands), and `onSend` takes each line in
 * place of the conversation's own request. A conversation's composer sends the first message home hands it (a draft
 * marked to send) as soon as it mounts.
 */
export function Composer({
  connection,
  controller,
  sessionId,
  folder,
  busy = false,
  turnRuns = false,
  canStop = busy,
  queue = [],
  queueIds,
  queueForOwner,
  queueNext,
  history,
  onError,
  footer,
  onSend,
  held = false,
  approvalWaiting = false,
  escapeTaken = false,
  onCycleMode,
  onDraftChange,
  voice = false,
  keepRecording,
  talk,
  beforeSend,
  stop = sessionId === undefined ? undefined : { sessionId },
}: {
  connection: Pick<Connection, 'request'>;
  /** The composer's state, when the page shares it (a conversation's Edit fills it); else the composer makes its own. */
  controller?: ComposerController;
  /** The conversation it writes to; none on the home page. */
  sessionId?: string;
  /** The conversation's folder, which a file dropped in the app is named from. */
  folder?: string;
  busy?: boolean;
  /** What keeps quail busy is a turn, which a waiting message can be sent into; not a command (/compact). */
  turnRuns?: boolean;
  /** Whether Stop ends what runs (stopWorks); without it, whatever runs can be stopped. */
  canStop?: boolean;
  queue?: string[];
  /** The id of each message in `queue` (ConversationState.queueIds). */
  queueIds?: readonly string[];
  /** The places in `queue` of those only the owner sends (ConversationState.queueForOwner). */
  queueForOwner?: readonly number[];
  /** The place in `queue` of the one that goes into the running turn (ConversationState.queueNext). */
  queueNext?: number;
  /** The messages the owner sent here, for Up (ComposerContext.history). */
  history?: readonly string[];
  /** Says why a send failed; the text is already back in the box. */
  onError: (message: string) => void;
  /** The footer row: the status line in a conversation, the Mode and Project pickers on home. */
  footer?: ReactNode;
  onSend?: SendTo;
  /** Home is opening a conversation: the box is read-only and nothing sends or attaches until it opens. */
  held?: boolean;
  /** An approval card waits for an answer: the hint points at it. */
  approvalWaiting?: boolean;
  /** The page has its own use for Escape now (speech, an edit, a command's question), so it does not stop the turn. */
  escapeTaken?: boolean;
  /** Shift+Tab moves to the next approval mode; given only when there is a next step and no approval waits. */
  onCycleMode?: () => void;
  /** Hears what is in the box as it changes: home carries what is left there into a conversation it opens. */
  onDraftChange?: (text: string, images: string[]) => void;
  /** The engine offers voice: the mic button shows. */
  voice?: boolean;
  /** Whether a recording is written down when the box goes: its conversation is gone, and the owner did not leave it. */
  keepRecording?: () => boolean;
  /** The Talk switch, beside the mic, in a conversation. */
  talk?: ReactNode;
  /** What sits just before Send: a conversation's context meter. */
  beforeSend?: ReactNode;
  /** What Stop is for: the turn that runs now (stopOf). */
  stop?: StopTarget;
}): ReactNode {
  const say = (arg: string) => sayHere(arg, { voice, hush: stopSpeaking });
  const composer = useComposerController({ connection, onError, onDraftChange, say }, controller);
  composer.setContext({ sessionId, held, queue, queueIds, history, onSend });
  const { text, attached, menu, rows, sections, selected, sends, sending, waiting, suggestion, note, browsing } =
    useComposerSnapshot(composer);
  /**
   * The attachment open in the viewer, as it was when it opened: one made smaller meanwhile, for a picture attached
   * since, must not move under the marks being drawn on it.
   */
  const [viewing, setViewing] = useState<{ id: string; picture: Picture }>();
  const viewed = attached.some((a) => a.id === viewing?.id) ? viewing : undefined;
  const drawer = useRef<HTMLDivElement>(null);
  const menuId = useId();
  /** The composer, which the menu floats from: above it, over the page, or below it. */
  const anchor = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<MenuPlacement>();
  const area = useRef<HTMLTextAreaElement>(null);
  const areaId = useId();
  // Text with a ``` fence is drawn as code by a copy behind the field (ComposerMirror), which scrolls with it.
  const code = hasFence(text);
  const mirror = useRef<HTMLDivElement>(null);
  /** Escape in an open block lets Tab leave the box until the next key (tabLeavesAfter). */
  const tabLeaves = useRef(false);
  const menuRef = useRef<HTMLDivElement>(null);
  // A phone's keyboard folds the box to one line (keyboardFold), which the short placeholders fit.
  const folded = useSyncExternalStore(watchKeyboardFold, isKeyboardFold, () => false);
  const placeholder = composerPlaceholder({ busy, held, approvalWaiting, folded });
  const hints = composerHints({ busy, files: sessionId !== undefined, held, approvalWaiting, text });
  const hintsId = useId();
  const picker = useRef<HTMLInputElement>(null);
  // The desktop app's main process reads what a paste can't carry and takes screenshots; a browser has neither.
  const bridge = desktopBridge();
  const capturer = canCapture(bridge) ? bridge : undefined;
  const [shooting, setShooting] = useState(false);
  // Bound: a conversation passes the page's Connection, whose request is a method. Handed on bare, the clip called it
  // with the wrong `this` and the mic failed with "Cannot read properties of undefined (reading 'set')".
  const request = useMemo(() => connection.request.bind(connection), [connection]);
  const dictation = useDictation({
    request,
    onText: insertWords,
    onError: composer.unheard,
    keepOnLeave: keepRecording,
  });

  // A stopped turn starts nothing after it, so what is queued stays. Between two turns the engine is idle for a moment.
  const queueStopped = useLasting(!busy && queue.length > 0);
  // A picture is usually read at once.
  const waitingShown = useLasting(waiting);

  const stopNow = useRef(stop);
  stopNow.current = stop;
  /** Stops the turn, and an Enter that waits: a stopped turn starts nothing after it. */
  function stopTurn() {
    composer.stopSending();
    if (stop) sendStop(request, stop, () => stopNow.current).catch((e: Error) => onError(e.message));
  }
  // Escape stops the turn wherever the focus is, unless something nearer has a use for it: an open menu, a recording,
  // an open ``` block (where it frees Tab), the approval card (where it declines), or what the page names.
  const onEscape = useRef({ claimed: (): boolean => false, stop: stopTurn });
  onEscape.current = {
    claimed: () => {
      const box = area.current;
      const freesTab =
        !!box && box.ownerDocument.activeElement === box && insideFence(text, box.selectionStart) && !tabLeaves.current;
      return menu !== 'none' || dictation.phase !== 'idle' || approvalWaiting || escapeTaken || freesTab;
    },
    // One Escape stops one thing: the message that waits, then the turn.
    stop: () => (composer.getSnapshot().waiting ? composer.stopSending() : stopTurn()),
  };
  useEffect(() => {
    if (!canStop) return;
    return watchEscape({
      target: window,
      doc: document,
      claimed: () => onEscape.current.claimed(),
      stop: () => onEscape.current.stop(),
    });
  }, [canStop]);

  /** Dictated words go in at the caret, for editing before they are sent. */
  function insertWords(words: string) {
    const box = area.current;
    // The box went while they were being written down: they follow the draft, wherever that is now.
    if (!box) return composer.hear(words);
    const now = composer.getSnapshot().text;
    const next = insertSpoken(now, { start: box.selectionStart, end: box.selectionEnd }, words);
    composer.type(next.value, next.caret);
    requestAnimationFrame(() => {
      box.focus();
      box.setSelectionRange(next.caret, next.caret);
      showCaret(box, mirror.current);
    });
  }

  /**
   * A paste: its own images are attached; in the app, one the page can't read an image from asks the main process
   * (pasteSource), and when that has none either the text it held back goes in as the paste would have put it.
   */
  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...e.clipboardData.files];
    const from = pasteSource({
      files,
      types: [...e.clipboardData.types],
      bridge: typeof bridge?.clipboardImages === 'function',
    });
    // A field keeps every line break as \n: a file with Windows line ends would not compare equal, or place the caret.
    const text = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
    const box = e.currentTarget;
    const selection = { start: box.selectionStart, end: box.selectionEnd };
    /** The words as they go in: a paste that looks like code in a fence of its own (fencedPaste), else as it is. */
    const words = (now: string) => fencedPaste(now, selection.start, text, selection.end) ?? text;
    if (from === 'default') {
      const now = composer.getSnapshot().text;
      if (files.length > 0 || !text || words(now) === text) return;
      e.preventDefault();
      const next = pastedText(now, selection, words(now));
      const at = { value: next.value, start: next.caret, end: next.caret };
      editBox(box, at, () => composer.type(next.value, next.caret));
      // After the frame editBox may set the caret in, and once React has drawn the copy behind the box.
      requestAnimationFrame(() => showCaret(box, mirror.current));
      return;
    }
    e.preventDefault();
    if (from === 'event') return void composer.attach(files);
    const coming = Promise.resolve(bridge?.clipboardImages?.()).then(imageFiles, () => []);
    let next: ReturnType<typeof pastedText> | undefined;
    const pasted = composer.attachPasted(coming, (now) => {
      next = text ? pastedText(now, selection, words(now)) : undefined;
      return next;
    });
    void pasted.then(() => {
      if (!next) return;
      const { caret } = next;
      requestAnimationFrame(() => {
        box.setSelectionRange(caret, caret);
        showCaret(box, mirror.current);
      });
    });
  }

  /**
   * Files dropped on the box, or beside it: the composer attaches the pictures and names the rest, which in the app it
   * mentions (mentionDropped). The browser would have opened them, so the text that came with them is put in here, at
   * `place` (offsetUnder) or the caret; but not the address of a picture dragged from a page, nor in the app the names
   * of files it mentions.
   */
  function onFiles(data: DataTransfer, place?: number) {
    const files = [...data.files];
    // A field keeps every line break as \n.
    const words = data.getData('text/plain').replace(/\r\n?/g, '\n');
    if (bridge) takeInApp(sortDropped(data.items));
    else void composer.attach(files);
    const box = area.current;
    if (!box || held || !words || (files.some(isPicture) && isAddress(words))) return;
    if (bridge && namesOnly(words, files)) return;
    box.focus();
    const selection = { start: place ?? box.selectionStart, end: place ?? box.selectionEnd };
    const next = pastedText(box.value, selection, words);
    const at = { value: next.value, start: next.caret, end: next.caret };
    editBox(box, at, () => composer.type(next.value, next.caret));
  }
  const dropped = useRef(onFiles);
  dropped.current = onFiles;
  // In the app what the box doesn't take is the main process's, so a held one takes none (catchDroppedFiles).
  const takesFiles = !(bridge && held);
  useEffect(() => {
    if (!takesFiles) return;
    return takeDroppedFiles((data, e) => {
      const box = area.current;
      dropped.current(data, box && e.target === box ? offsetUnder(box, e) : undefined);
    });
  }, [takesFiles]);
  const dropWords = useSyncExternalStore(dropHint.subscribe, dropHint.get, () => undefined);

  /** A drop in the app: the pictures are attached and the other files mentioned. A folder beside them is left out. */
  function takeInApp(drop: Dropped) {
    void composer.attach(drop.pictures);
    if (drop.files.length > 0) return void mentionDropped(drop);
    const { refusal } = mentionsOf(drop, []);
    if (refusal) onError(refusal);
  }

  /**
   * Mentions dropped files by the paths the main process has for them, and says which it left out. An Enter pressed
   * meanwhile waits, as for a pasted picture, and the words going in stop it: the owner sees them before they go.
   */
  async function mentionDropped(drop: Dropped) {
    const asked = Promise.resolve(bridge?.droppedPaths?.(drop.files.slice(0, MAX_MENTIONED_FILES), folder));
    const found = asked.then(
      (paths) => mentionsOf(drop, paths ?? []),
      () => mentionsOf(drop, []),
    );
    let paths: string[] = [];
    const coming = found.then((mentions) => {
      paths = mentions.paths;
      return [];
    });
    await composer.attachPasted(coming, () => {
      if (paths.length > 0 && putMentions(paths)) paths = [];
      return undefined;
    });
    // The box went or was held meanwhile: they follow the draft, wherever that is now.
    if (paths.length > 0) composer.hear(withMentions('', 0, paths).value);
    const { pathless, refusal } = await found;
    void composer.attach(pathless);
    if (refusal) onError(refusal);
  }

  /** Puts mentions in the box, at the caret or after the words when it isn't there; false once the box is gone. */
  function putMentions(paths: string[]): boolean {
    const box = area.current;
    if (!box) return false;
    const isHere = box.ownerDocument.activeElement === box;
    const next = withMentions(box.value, isHere ? box.selectionEnd : box.value.length, paths);
    box.focus();
    editBox(box, { value: next.value, start: next.caret, end: next.caret }, () =>
      composer.type(next.value, next.caret),
    );
    requestAnimationFrame(() => showCaret(box, mirror.current));
    return true;
  }

  /** A screenshot picked goes on the message like a pasted image, and the keyboard back to the box. */
  function attachShot(file: File) {
    void composer.attach([file]);
    requestAnimationFrame(() => area.current?.focus());
  }

  /** A menu row goes in the box, and the caret to where the row says (after a path picked mid-message). */
  function pickRow(row: MenuRow) {
    composer.pick(row);
    if (row.caret === undefined) return;
    const box = area.current;
    const caret = row.caret;
    requestAnimationFrame(() => {
      // A key typed before the frame has already moved the caret on.
      if (box?.value === row.value) box.setSelectionRange(caret, caret);
    });
  }

  /** Enter and Escape belong to the recording while there is one, wherever the focus is in the composer. */
  function onDictationKey(e: React.KeyboardEvent) {
    const action = dictationKey(
      { key: e.key, shiftKey: e.shiftKey, composing: isImeKeyEvent(e.nativeEvent) },
      dictation.phase,
    );
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if (action === 'stop') dictation.stop();
    else dictation.cancel();
  }

  // A suggestion's … is the words to fill in: selected as the box shows it, so typing replaces it. The suggestion is
  // a new object each time one fills the box, so the same one picked twice is selected again.
  useLayoutEffect(() => {
    const box = area.current;
    const blank = box && suggestion ? blankIn(box.value, suggestion) : undefined;
    if (blank) box?.setSelectionRange(blank.start, blank.end);
  }, [suggestion]);

  // Drafts waiting for this composer are taken while it shows, for its conversation, and once home stops holding it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: drafts are looked for on mount, on a new conversation and when the hold ends.
  useEffect(() => composer.connect({ focus: () => area.current?.focus() }), [composer, sessionId, held]);

  /** Quotes words of an answer in the box, with the caret under them. Whether the box took them. */
  const addQuote = (words: string): boolean => {
    const box = area.current;
    if (!box) return false;
    const taken = composer.quote(words, (text) => {
      // An edit that Command+Z takes back is made only in the field that has the focus.
      box.focus();
      editBox(box, { value: text, start: text.length, end: text.length }, () => {});
    });
    if (taken) requestAnimationFrame(() => showCaret(box, mirror.current));
    return taken;
  };

  // The desktop app's global shortcuts (composerask.ts): the box takes the keyboard, and Control+Option+D works the
  // mic as its button does. Listening again when voice arrives takes a dictation ask that waited for it.
  const onAsk = useRef<(ask: ComposerAsk) => boolean>(() => false);
  onAsk.current = (ask) => {
    const step = composerAskStep(ask, { voice, held });
    if (step === 'stopSending') {
      composer.stopSending();
      return true;
    }
    if (typeof step === 'object') {
      if ('quote' in step) return addQuote(step.quote);
      void composer.run(step.run);
      return true;
    }
    area.current?.focus();
    if (step === 'dictate') dictation.toggle();
    return step !== 'wait';
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: listens again when voice arrives or the hold ends.
  useEffect(() => composerAsks.listen((ask) => onAsk.current(ask)), [voice, held]);
  useEffect(() => () => composer.dispose(), [composer]);
  // The copy behind the field scrolls where the field is, after each change of text as after each scroll.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the field may scroll whenever the text changes.
  useLayoutEffect(() => {
    if (mirror.current && area.current) mirror.current.scrollTop = area.current.scrollTop;
  }, [text, code]);
  // The box's edge turns the mode's colour only when Tab put the focus in it (markKeyboardFocus), not on open or a press.
  useEffect(() => (area.current ? markKeyboardFocus(area.current) : undefined), []);

  // The arrow keys move the highlight through a menu that scrolls; keep the highlighted row in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the row moves with the selection, the list or the room.
  useEffect(() => {
    showSelected(menuRef.current);
  }, [selected, rows, placement]);

  // The menu floats over the page, so it is placed where it fits in the window before it shows, and again when the
  // composer changes height (a new line, an image attached), the window resizes, the page under it scrolls, or a
  // phone's keyboard moves the part of the window that shows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: placed when the menu opens and when its rows change.
  useLayoutEffect(() => {
    const box = anchor.current;
    if (menu === 'none' || !box) return;
    const place = () => {
      const list = menuRef.current;
      if (!list) return;
      const at = box.getBoundingClientRect();
      const lift = list.parentElement?.getBoundingClientRect();
      const cap = Number.parseFloat(window.getComputedStyle(list).maxHeight) || Number.POSITIVE_INFINITY;
      const room = roomAround(at, clipsOf(box), lift ? gapBetween(at, lift) : 0);
      const next = menuPlacement(room, Math.min(list.scrollHeight, cap));
      setPlacement((now) => (now?.side === next.side && now.room === next.room ? now : next));
    };
    place();
    const resized = new ResizeObserver(place);
    resized.observe(box);
    const view = window.visualViewport;
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    view?.addEventListener('resize', place);
    view?.addEventListener('scroll', place);
    return () => {
      resized.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      view?.removeEventListener('resize', place);
      view?.removeEventListener('scroll', place);
    };
  }, [menu, rows]);

  /** Opens an attached image. An Enter that waits is stopped: the message would go without what is marked here. */
  function openViewer(id: string) {
    composer.stopSending();
    const opened = attached.find((a) => a.id === id);
    if (opened) setViewing({ id, picture: openedPicture(opened) });
  }

  /** Closes the viewer and gives the keyboard back to the thumbnail it was opened from, when that is still there. */
  function closeViewer(id = viewing?.id) {
    setViewing(undefined);
    requestAnimationFrame(() => {
      const thumbnail = drawer.current?.querySelector<HTMLElement>(`[data-attachment="${id}"]`);
      (thumbnail ?? area.current)?.focus();
    });
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (menu !== 'none' && !isChord(e) && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      return composer.moveSelection(e.key === 'ArrowDown' ? 1 : -1);
    }
    const box = e.currentTarget;
    const inFence = insideFence(text, box.selectionStart);
    const leaves = tabLeaves.current;
    const composing = isImeKeyEvent(e.nativeEvent);
    tabLeaves.current = tabLeavesAfter(e.key, { inFence, menuOpen: menu !== 'none', composing }, leaves);
    const action = composerKey(
      { key: e.key, shiftKey: e.shiftKey, composing, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey },
      {
        text,
        busy,
        menu,
        held,
        waiting,
        cycle: onCycleMode !== undefined,
        inFence,
        tabLeaves: leaves,
        complete: changesNothing(rows[selected], text, box.selectionStart),
        queued: queue.length > 0,
        sending,
        history: history !== undefined && history.length > 0,
        // The key can come before the page hears that the caret has moved (onSelect).
        browsing: browsing !== undefined && box.selectionStart === box.value.length,
      },
    );
    // An Enter that answered a question or ran a command is still down as the box gets the focus, or is pressed twice:
    // held, or right after an answer, it only adds lines.
    const meantElsewhere = e.repeat || justAnswered(e.timeStamp);
    if (meantElsewhere && e.key === 'Enter' && !composing && action.type !== 'newline') return e.preventDefault();
    switch (action.type) {
      case 'indent':
      case 'outdent': {
        e.preventDefault();
        const next =
          action.type === 'indent'
            ? indentAt(text, box.selectionStart, box.selectionEnd)
            : outdentAt(text, box.selectionStart, box.selectionEnd);
        return editBox(box, next, () => composer.type(next.value, next.end));
      }
      case 'send':
      case 'queue':
        e.preventDefault();
        composer.closeMenu();
        return void composer.submit();
      case 'recall':
        e.preventDefault();
        return void composer.recall();
      case 'older':
      case 'newer':
        e.preventDefault();
        // Where the field refuses the edit, the composer puts the words in it by itself.
        composer.browse(action.type, (words) =>
          editBox(box, { value: words, start: words.length, end: words.length }, () => {}),
        );
        return void requestAnimationFrame(() => showCaret(box, mirror.current));
      case 'pick': {
        e.preventDefault();
        const choice = rows[selected];
        return choice ? pickRow(choice) : composer.closeMenu();
      }
      case 'closeMenu':
        e.preventDefault();
        return composer.closeMenu();
      case 'stopSending':
        e.preventDefault();
        return composer.stopSending();
      case 'ignore':
        return e.preventDefault();
      case 'cycleMode':
        e.preventDefault();
        return onCycleMode?.();
      default:
        return;
    }
  }

  return (
    // Enter and Escape reach a recording from the box or the mic button, so the keys are caught here.
    <div ref={anchor} className="composer" onKeyDownCapture={voice ? onDictationKey : undefined}>
      <QueuedMessages
        queue={queue}
        forOwner={queueForOwner}
        next={queueNext}
        turnRuns={turnRuns}
        stopped={queueStopped}
        onSend={(i) => void composer.sendQueued(i)}
        onEdit={(i) => void composer.takeQueued(i)}
        onRemove={(i) => void composer.takeQueued(i, { drop: true })}
      />
      {/* In the page before it has words, or a screen reader would not hear them arrive. */}
      <div className="composer-note" role="status">
        {note && (
          <RisingBanner
            status="info"
            title={note}
            collapsible={false}
            endContent={<Button variant="ghost" size="sm" label="Dismiss" onClick={composer.dismissNote} />}
          />
        )}
      </div>
      {menu !== 'none' && (
        <ComposerMenu
          id={menuId}
          label={menu === 'commands' ? 'Commands' : 'Files'}
          sections={sections}
          selected={selected}
          placement={placement}
          menuRef={menuRef}
          onHover={composer.select}
          onPick={(row) => {
            pickRow(row);
            area.current?.focus();
          }}
        />
      )}
      <ChatComposer
        value={text}
        // ChatComposer clears the box right after its button's submit, and that is all it calls this for (the box below
        // is our own). submit() empties the box itself, and keeps the words of a message that waits for a picture or
        // does not fit, so the button behaves like Enter.
        onChange={() => {}}
        onSubmit={() => void composer.submit()}
        onStop={stopTurn}
        isStopShown={canStop}
        isDisabled={held}
        // The button hands what it does not know to Astryx's Button, whose tooltip names Stop's key.
        sendButton={<ChatSendButton data-dip={sendDip(sends)} {...(canStop && { tooltip: 'Stop (Esc)' })} />}
        elevation="none"
        placeholder={placeholder}
        drawer={
          (attached.length > 0 || waitingShown) && (
            <div ref={drawer} className="attachment-drawer">
              <Attachments attachments={attached} onOpen={openViewer} onRemove={composer.detach} />
              {waitingShown && (
                <WaitingToSend
                  onStop={() => {
                    composer.stopSending();
                    // The button goes, so the keyboard goes on in the box.
                    area.current?.focus();
                  }}
                />
              )}
            </div>
          )
        }
        input={
          // The box has its line to itself; the plus starts the row under it, and the mic sits beside Send.
          <div className="composer-row" data-dropping={dropWords ? '' : undefined}>
            {/* A label element rather than aria-label, so the box is named the way every other field is. */}
            <label htmlFor={areaId} className="sr-only">
              Message
            </label>
            {code && <ComposerMirror text={text} mirrorRef={mirror} />}
            <textarea
              ref={area}
              id={areaId}
              className="composer-text"
              dir="auto"
              data-code={code || undefined}
              value={text}
              rows={1}
              readOnly={held}
              placeholder={placeholder}
              onChange={(e) => composer.type(e.target.value, e.target.selectionStart ?? e.target.value.length)}
              onKeyDown={onKeyDown}
              onSelect={(e) => composer.caretAt(e.currentTarget)}
              aria-describedby={hints.length > 0 ? hintsId : undefined}
              // The box drives the menu: it says it may offer a list, and which row the arrows are on.
              aria-autocomplete="list"
              aria-controls={menu !== 'none' ? menuId : undefined}
              aria-activedescendant={menu !== 'none' && rows[selected] ? optionId(menuId, selected) : undefined}
              // The menu floats over the page, so it closes when the box loses the focus, and comes back with it. A
              // press on a row keeps the focus in the box (holdFocus); where the focus goes to a row anyway (a screen
              // reader), the menu stays, so the row can still be picked.
              // Tab freed by Escape is trapped again once the focus has gone (tabLeavesAfter).
              onBlur={(e) => {
                tabLeaves.current = false;
                composer.blurred(menuRef.current?.contains(e.relatedTarget) ?? false);
              }}
              onFocus={(e) => composer.focused(e.currentTarget.selectionStart ?? text.length)}
              // In the app files are the window's to take, here as beside the box (catchDroppedFiles).
              onDragOver={(e: DragEvent) => {
                if (!bridge && carriesFiles(e.dataTransfer)) e.preventDefault();
              }}
              onDrop={(e: DragEvent<HTMLTextAreaElement>) => {
                // Dropped text is the box's own to put in, at the drop point and with its undo.
                if (bridge || !carriesFiles(e.dataTransfer)) return;
                e.preventDefault();
                onFiles(e.dataTransfer, offsetUnder(e.currentTarget, e));
              }}
              onPaste={onPaste}
              onScroll={(e) => {
                if (mirror.current) mirror.current.scrollTop = e.currentTarget.scrollTop;
              }}
            />
            {hints.length > 0 && <KeyCaps id={hintsId} hints={hints} />}
            {/* Only a pointer drags files here, so there is nothing in it for a screen reader. */}
            {dropWords && (
              <div className="composer-drop" aria-hidden="true">
                {dropWords}
              </div>
            )}
          </div>
        }
        footerActions={
          <>
            <input
              ref={picker}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => void composer.attach(takeFiles(e.target))}
            />
            {capturer ? (
              // In the app the plus is a menu: the file picker, and Screenshot….
              <DropdownMenu
                placement="above"
                alignment="start"
                items={attachItems(true).map((item) => ({
                  id: item.id,
                  label: item.label,
                  onClick: () => (item.id === 'screenshot' ? setShooting(true) : picker.current?.click()),
                }))}
                renderTrigger={(trigger) => (
                  <IconButton
                    variant="ghost"
                    label="Attach an image"
                    icon={<Icon icon={Plus} />}
                    isDisabled={held}
                    {...trigger}
                  />
                )}
              />
            ) : (
              <IconButton
                variant="ghost"
                label="Attach an image"
                icon={<Icon icon={Plus} />}
                isDisabled={held}
                onClick={() => picker.current?.click()}
              />
            )}
            {footer}
          </>
        }
        sendActions={
          <>
            {beforeSend}
            {voice && (
              <MicButton
                phase={dictation.phase}
                level={dictation.level}
                seconds={dictation.seconds}
                disabled={held}
                onToggle={dictation.toggle}
              />
            )}
            {voice && talk}
          </>
        }
      />
      {voice && <VoiceAnnouncer text={DICTATION_ANNOUNCEMENT[dictation.phase]} />}
      <VoiceAnnouncer text={waitingShown ? WAITING_FOR_PICTURES : ''} />
      {capturer && (
        <ScreenshotPicker bridge={capturer} isOpen={shooting} onClose={() => setShooting(false)} onPick={attachShot} />
      )}
      {viewed && (
        <ImageViewer
          image={viewed.picture}
          onClose={() => closeViewer()}
          onSave={(edited) => {
            composer.replaceAttachment(viewed.id, edited);
            closeViewer(viewed.id);
          }}
          // What the message's frame has left for this image beside the others attached.
          room={imageRoom(attached.filter((a) => a.id !== viewed.id).map((a) => a.data))}
        />
      )}
    </div>
  );
}
