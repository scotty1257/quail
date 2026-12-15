import { Card } from '@astryxdesign/core/Card';
import { ChatComposer, ChatSendButton } from '@astryxdesign/core/Chat';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { Plus, X } from 'lucide-react';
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
} from 'react';
import { type Attachment, attachmentFrom, dataUrl, imageRoom, type Picture } from '../attachment';
import {
  type CommandEntry,
  type ComposerTarget,
  completeMention,
  composerKey,
  composerPlaceholder,
  deliverLine,
  dictationKey,
  holdFocus,
  insertSpoken,
  mentionAt,
  queuedRecall,
  recalledFrom,
} from '../composer';
import type { Connection } from '../connection';
import { blankIn, type Draft, failedText, filledImages, filledText, receiveDraft, subscribeDraft } from '../draft';
import { recalledSent } from '../sent';
import {
  commandMenu,
  type Edges,
  gapBetween,
  type MenuPlacement,
  type MenuRow,
  type MenuSection,
  menuPlacement,
  roomAround,
  scrollToShow,
} from '../slashmenu';
import { type DictationPhase, useDictation } from '../voice/useDictation';
import { ImageViewer } from './ImageViewer';
import { MicButton, VoiceAnnouncer } from './Voice';

/** Commands are the same for every conversation; asked for once per page. */
let commandList: Promise<CommandEntry[]> | undefined;

function commands(connection: Pick<Connection, 'request'>): Promise<CommandEntry[]> {
  commandList ??= connection
    .request('command.list', {})
    .then((r) => r.commands)
    .catch(() => {
      commandList = undefined;
      return [];
    });
  return commandList;
}

/** An image file as the base64 the model takes (no data: prefix). */
function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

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
  if (failed === src) return <span className="attachment-name">{name}</span>;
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
            aria-label={`Open ${a.name}`}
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
            aria-label={`Remove ${a.name}`}
            onClick={() => onRemove(a.id)}
          >
            <X aria-hidden="true" />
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

/**
 * The messages queued while quail works, above the box under a small label, first to go at the top. Pressing one
 * puts it back in the box to edit; its ✕ drops it.
 */
export function QueuedMessages({
  queue,
  onEdit,
  onRemove,
}: {
  queue: string[];
  onEdit: (index: number) => void;
  onRemove: (index: number) => void;
}): ReactNode {
  const labelId = useId();
  if (!queue.length) return null;
  return (
    <div className="queued">
      <p id={labelId} className="queued-label">
        Queued, sends when quail is done
      </p>
      <ul className="queued-list" aria-labelledby={labelId}>
        {queue.map((q, i) => (
          // The queue holds words only, and the same words can wait twice: the place is the key.
          <li key={i} className="queued-item">
            <Tooltip content="Edit it in the box" hasHoverIndication={false}>
              <button type="button" className="queued-edit" onClick={() => onEdit(i)}>
                {q}
              </button>
            </Tooltip>
            <IconButton
              className="queued-remove"
              variant="ghost"
              size="sm"
              label="Remove from the queue"
              icon={<Icon icon={X} />}
              onClick={() => onRemove(i)}
            />
          </li>
        ))}
      </ul>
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

/** The id of the menu's row `i`, which the message box names as the highlighted one. */
const optionId = (menuId: string, i: number) => `${menuId}-${i}`;

/** Where each section's rows start in the whole list, which the highlight and the ids count through. */
const sectionStarts = (sections: MenuSection[]) =>
  sections.map((_, s) => sections.slice(0, s).reduce((n, section) => n + section.rows.length, 0));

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
  /** The listbox's id; a row's is this, a dash and its place in the whole list, and a heading's has an h. */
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
  const starts = sectionStarts(sections);
  const option = (row: MenuRow, i: number) => (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the keys are the message box's, which names this row with aria-activedescendant.
    <div
      key={row.label}
      id={optionId(id, i)}
      role="option"
      tabIndex={-1}
      aria-selected={i === selected}
      className={i === selected ? 'menu-option menu-selected' : 'menu-option'}
      onClick={() => onPick(row)}
      onMouseMove={() => i !== selected && onHover(i)}
    >
      <span className="menu-name">{row.label}</span>
      {row.hint && <span className="menu-hint">{row.hint}</span>}
    </div>
  );
  return (
    <div className="menu-lift" data-side={placement?.side ?? 'above'} style={room}>
      <Card ref={menuRef} className="menu" padding={1} onMouseDown={holdFocus}>
        <div role="listbox" id={id} aria-label={label}>
          {sections.map((section, s) => {
            const rows = section.rows.map((row, r) => option(row, starts[s] + r));
            if (!section.heading) return rows;
            // The heading names its group, and is hidden so it is not read again as a row of the list.
            return (
              // biome-ignore lint/a11y/useSemanticElements: a group of a listbox's options, which a fieldset is not.
              <div key={section.heading} role="group" aria-labelledby={`${id}-h${s}`}>
                <div id={`${id}-h${s}`} className="menu-heading" aria-hidden="true">
                  {section.heading}
                </div>
                {rows}
              </div>
            );
          })}
        </div>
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
 * Where the owner writes. Enter sends, Shift+Enter is a new line, and a message sent while quail works waits in the
 * queue (Up brings the last one back). `/` lists the commands, `@` completes paths in the conversation's folder, and
 * images come in by paste, drop or the plus at the left of the box, which opens the picker. An attached image opens in
 * the viewer, where it can be marked up before it is sent (ImageViewer). Stop interrupts the turn.
 *
 * On the home page it runs before a conversation exists: no `sessionId`, so no `@` menu (paths complete in a
 * conversation's folder) and no commands that need a conversation (offeredCommands), and `onSend` takes each line in
 * place of the conversation's own request. A conversation's composer sends the first message home hands it (a draft
 * marked to send) as soon as it mounts.
 */
export function Composer({
  connection,
  sessionId,
  busy = false,
  queue = [],
  onError,
  footer,
  onSend,
  held = false,
  approvalWaiting = false,
  onDraftChange,
  voice = false,
  talk,
  beforeSend,
}: {
  connection: Pick<Connection, 'request'>;
  /** The conversation it writes to; none on the home page. */
  sessionId?: string;
  busy?: boolean;
  queue?: string[];
  /** Says why a send failed; the text is already back in the box. */
  onError: (message: string) => void;
  /** The footer row: the status line in a conversation, the Mode and Project pickers on home. */
  footer?: ReactNode;
  onSend?: ComposerTarget['onSend'];
  /** Home is opening a conversation: the box is read-only and nothing sends or attaches until it opens. */
  held?: boolean;
  /** An approval card waits for an answer: the hint points at it. */
  approvalWaiting?: boolean;
  /** Hears what is in the box as it changes: home carries what is left there into a conversation it opens. */
  onDraftChange?: (text: string, images: string[]) => void;
  /** The engine offers voice: the mic button shows. */
  voice?: boolean;
  /** The Talk switch, beside the mic, in a conversation. */
  talk?: ReactNode;
  /** What sits just before Send: a conversation's context meter. */
  beforeSend?: ReactNode;
}): ReactNode {
  const [text, setText] = useState('');
  /** The suggestion that last filled the box, whose … the box selects. */
  const [suggestion, setSuggestion] = useState<Pick<Draft, 'text' | 'append'>>();
  // What is attached, with each image's name and type; `images` is the same list as the bare base64 the engine takes.
  const [attached, setAttached] = useState<Attachment[]>([]);
  const images = useMemo(() => attached.map((a) => a.data), [attached]);
  /** Adds images that came as bare base64 (a draft from home, a failed send coming back), named by their place. */
  const addData = (data: string[], where: 'start' | 'end') =>
    setAttached((now) => {
      const made = data.map((d, i) => attachmentFrom(d, (where === 'end' ? now.length : 0) + i));
      return where === 'end' ? [...now, ...made] : [...made, ...now];
    });
  /** The attachment open in the viewer, by id. */
  const [viewing, setViewing] = useState<string>();
  const viewed = attached.find((a) => a.id === viewing);
  const drawer = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<'none' | 'commands' | 'files'>('none');
  const [sections, setSections] = useState<MenuSection[]>([]);
  /** The menu's rows in order, through every section: what the arrows move through and Enter picks from. */
  const suggestions = useMemo(() => sections.flatMap((s) => s.rows), [sections]);
  const [selected, setSelected] = useState(0);
  const menuId = useId();
  /** The composer, which the menu floats from: above it, over the page, or below it. */
  const anchor = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<MenuPlacement>();
  const area = useRef<HTMLTextAreaElement>(null);
  const areaId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const placeholder = composerPlaceholder({ busy, files: sessionId !== undefined, held, approvalWaiting });
  const picker = useRef<HTMLInputElement>(null);
  /** How many lines this composer has sent: the send button dips on each (see sendDip). */
  const [sends, setSends] = useState(0);
  const dictation = useDictation({ request: connection.request, onText: insertWords, onError });

  /** Dictated words go in at the caret, for editing before they are sent. */
  function insertWords(words: string) {
    const box = area.current;
    setText((now) => {
      const start = box?.selectionStart ?? now.length;
      const end = box?.selectionEnd ?? now.length;
      const next = insertSpoken(now, { start, end }, words);
      requestAnimationFrame(() => {
        box?.focus();
        box?.setSelectionRange(next.caret, next.caret);
      });
      return next.value;
    });
  }

  /** A menu row goes in the box, and the caret to where the row says (after a path picked mid-message). */
  function pickRow(row: MenuRow) {
    setText(row.value);
    if (row.caret === undefined) return;
    const box = area.current;
    const caret = row.caret;
    requestAnimationFrame(() => box?.setSelectionRange(caret, caret));
  }

  /** Enter and Escape belong to the recording while there is one, wherever the focus is in the composer. */
  function onDictationKey(e: React.KeyboardEvent) {
    const action = dictationKey(
      { key: e.key, shiftKey: e.shiftKey, composing: e.nativeEvent.isComposing },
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

  // A draft waiting for this composer: a suggested prompt is shown in the box, unsent; the first message home handed
  // to this conversation is sent at once, by the same path as Enter, so a failure leaves it here with this
  // conversation's error line. The draft is taken, so it is sent once however often this runs. Either way the box
  // takes focus, which home's box had until the page moved on.
  // biome-ignore lint/correctness/useExhaustiveDependencies: drafts are looked for on mount, on a new conversation and when one arrives.
  useEffect(() => {
    const take = () =>
      receiveDraft(sessionId, {
        fill: (draft) => {
          setText((now) => filledText(now, draft));
          if (draft.suggested) setSuggestion({ text: draft.text, append: draft.append });
          setAttached((now) => {
            const first = draft.replace ? 0 : now.length;
            return filledImages(now, { ...draft, images: draft.images.map((d, i) => attachmentFrom(d, first + i)) });
          });
          area.current?.focus();
        },
        send: (draft) => {
          area.current?.focus();
          // React runs this effect just before Conversation's, which subscribes to the effects a command asks for
          // (/settings), in one synchronous flush; a microtask starts the send after that flush, so the reply can
          // never arrive before the subscription.
          queueMicrotask(() => void deliver(draft.text, draft.images, busy));
        },
      });
    take();
    return subscribeDraft(take);
  }, [sessionId]);

  useEffect(() => {
    onDraftChange?.(text, images);
  }, [text, images, onDraftChange]);

  // The arrow keys move the highlight through a menu that scrolls; keep the highlighted row in view, with its group's
  // heading when it is the group's first row. The menu scrolls itself (scrollToShow): scrollIntoView would scroll the
  // page under the floating menu as well.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the row moves with the selection, the list or the room.
  useEffect(() => {
    const list = menuRef.current;
    const row = list?.querySelector<HTMLElement>('.menu-selected');
    if (!list || !row) return;
    const group = row.closest<HTMLElement>('[role="group"]');
    const from = group?.querySelector('[role="option"]') === row ? group : row;
    const origin = list.getBoundingClientRect().top - list.scrollTop;
    const span = {
      top: from.getBoundingClientRect().top - origin,
      bottom: row.getBoundingClientRect().bottom - origin,
    };
    const pad = Number.parseFloat(window.getComputedStyle(list).paddingTop) || 0;
    list.scrollTop = scrollToShow(span, { scrollTop: list.scrollTop, height: list.clientHeight }, pad);
  }, [selected, suggestions, placement]);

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
  }, [menu, suggestions]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the menu follows the text alone.
  useEffect(() => {
    void updateMenu(text, area.current?.selectionStart ?? text.length);
  }, [text]);

  /**
   * How many times the menu has been looked for. A look that waits on the engine (the first command list, a path
   * search) is stale once a later one begins, and its answer is dropped: a pick, say, looks again for the line it put
   * in the box.
   */
  const looks = useRef(0);

  /**
   * Whether the message box has the focus. The menu closes when the box loses it, so a menu that was waiting on the
   * engine opens only if the box still has it when the answer comes.
   */
  const boxFocused = () => area.current !== null && area.current.ownerDocument.activeElement === area.current;

  async function updateMenu(value: string, caret: number) {
    const look = ++looks.current;
    if (value.startsWith('/') && !value.includes(' ')) {
      const all = await commands(connection);
      if (look !== looks.current) return;
      if (!boxFocused()) return setMenu('none');
      const found = commandMenu(all, value, sessionId ? 'conversation' : 'home');
      setMenu(found.length ? 'commands' : 'none');
      setSections(found);
      setSelected(0);
      return;
    }
    const mention = mentionAt(value, caret);
    if (!mention || !sessionId) return setMenu('none');
    const r = await connection.request('files.complete', { sessionId, prefix: mention.prefix }).catch(() => undefined);
    if (look !== looks.current) return;
    if (!boxFocused()) return setMenu('none');
    const paths = r?.paths ?? [];
    setMenu(paths.length ? 'files' : 'none');
    const rows = paths.slice(0, 12).map((p) => ({ ...completeMention(value, mention, caret, p), label: p }));
    setSections([{ rows }]);
    setSelected(0);
  }

  async function send(queued: boolean) {
    const line = text.trim();
    if (!line || held) return;
    setText('');
    setAttached([]);
    setMenu('none');
    setSends((n) => n + 1);
    await deliver(line, images, queued);
  }

  /**
   * Sends a line and its images; when that fails, both go back in the box ahead of anything added since, and onError
   * says why.
   */
  async function deliver(line: string, sent: string[], queued: boolean) {
    await deliverLine({ connection, sessionId, onSend }, line, { images: sent, queue: queued }, (back, message) => {
      setText((now) => failedText(back.text, now));
      addData(back.images, 'start');
      onError(message);
    });
  }

  async function recall() {
    if (!sessionId) return;
    const back = recalledFrom(await connection.request('queue.recall', { sessionId }).catch(() => undefined));
    if (!back) return;
    // The message will not show now, so its images are not on their way to it; they come back to the box.
    recalledSent(sessionId, back.text, back.images);
    setText(back.text);
    if (back.images.length) addData(back.images, 'start');
  }

  /**
   * Takes back the queued message at `index`: to the box after anything already there, to edit and send again, or
   * (`drop`) away with its images. The keyboard goes on in the box, since the pressed row leaves the page.
   */
  async function takeQueued(index: number, o: { drop?: boolean } = {}) {
    const params = sessionId ? queuedRecall(sessionId, queue, index) : undefined;
    if (!sessionId || !params) return;
    const back = recalledFrom(await connection.request('queue.recall', params).catch(() => undefined));
    area.current?.focus();
    if (!back) return;
    recalledSent(sessionId, back.text, back.images);
    if (o.drop) return;
    setText((now) => filledText(now, { text: back.text, append: true }));
    if (back.images.length) addData(back.images, 'end');
  }

  async function addImages(files: Iterable<File>) {
    const pictures = [...files].filter((f) => f.type.startsWith('image/'));
    if (!pictures.length || held) return;
    const read = await Promise.all(pictures.map(readImage));
    setAttached((now) => [
      ...now,
      ...read.map((data, i) => attachmentFrom(data, now.length + i, pictures[i].name, pictures[i].type)),
    ]);
  }

  /** Closes the viewer and gives the keyboard back to the thumbnail it was opened from, when that is still there. */
  function closeViewer(id = viewing) {
    setViewing(undefined);
    requestAnimationFrame(() => {
      const thumbnail = drawer.current?.querySelector<HTMLElement>(`[data-attachment="${id}"]`);
      (thumbnail ?? area.current)?.focus();
    });
  }

  function removeAttachment(id: string) {
    setAttached((now) => now.filter((a) => a.id !== id));
    // Its buttons are gone with it; the message box is where the owner was.
    area.current?.focus();
  }

  /** Done in the viewer: the marked-up image takes the attachment's place, under the same id. */
  function replaceAttachment(id: string, edited: Picture) {
    setAttached((now) => now.map((a) => (a.id === id ? { ...edited, id, edited: true } : a)));
    closeViewer(id);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (menu !== 'none' && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setSelected((i) => (i + step + suggestions.length) % suggestions.length);
      return;
    }
    const action = composerKey(
      { key: e.key, shiftKey: e.shiftKey, composing: e.nativeEvent.isComposing },
      { text, busy, menu, held },
    );
    switch (action.type) {
      case 'send':
      case 'queue':
        e.preventDefault();
        return void send(action.type === 'queue');
      case 'recall':
        e.preventDefault();
        return void recall();
      case 'pick': {
        e.preventDefault();
        const choice = suggestions[selected];
        if (choice) pickRow(choice);
        return setMenu('none');
      }
      case 'closeMenu':
        e.preventDefault();
        return setMenu('none');
      default:
        return;
    }
  }

  return (
    // Enter and Escape reach a recording from the box or the mic button, so the keys are caught here.
    <div ref={anchor} className="composer" onKeyDownCapture={voice ? onDictationKey : undefined}>
      <QueuedMessages
        queue={queue}
        onEdit={(i) => void takeQueued(i)}
        onRemove={(i) => void takeQueued(i, { drop: true })}
      />
      {menu !== 'none' && (
        <ComposerMenu
          id={menuId}
          label={menu === 'commands' ? 'Commands' : 'Files'}
          sections={sections}
          selected={selected}
          placement={placement}
          menuRef={menuRef}
          onHover={setSelected}
          onPick={(row) => {
            pickRow(row);
            setMenu('none');
            area.current?.focus();
          }}
        />
      )}
      <ChatComposer
        value={text}
        onChange={setText}
        // ChatComposer clears the box right after this call, but send() has already cleared it itself and puts the
        // text back only after its request fails, which is later, so the button behaves like Enter.
        onSubmit={() => void send(false)}
        onStop={() => {
          if (sessionId) void connection.request('turn.interrupt', { sessionId }).catch(() => {});
        }}
        isStopShown={busy}
        isDisabled={held}
        sendButton={<ChatSendButton data-dip={sendDip(sends)} />}
        elevation="none"
        placeholder={placeholder}
        drawer={
          attached.length > 0 && (
            <div ref={drawer} className="attachment-drawer">
              <Attachments attachments={attached} onOpen={setViewing} onRemove={removeAttachment} />
            </div>
          )
        }
        input={
          // The box has its line to itself; the plus starts the row under it, and the mic sits beside Send.
          <div className="composer-row">
            {/* A label element rather than aria-label, so the box is named the way every other field is. */}
            <label htmlFor={areaId} className="sr-only">
              Message
            </label>
            <textarea
              ref={area}
              id={areaId}
              className="composer-text"
              value={text}
              rows={1}
              readOnly={held}
              placeholder={placeholder}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKeyDown}
              // The box drives the menu: it says it may offer a list, and which row the arrows are on.
              aria-autocomplete="list"
              aria-controls={menu !== 'none' ? menuId : undefined}
              aria-activedescendant={menu !== 'none' && suggestions[selected] ? optionId(menuId, selected) : undefined}
              // The menu floats over the page, so it closes when the box loses the focus, and comes back with it. A
              // press on a row keeps the focus in the box (holdFocus); where the focus goes to a row anyway (a screen
              // reader), the menu stays, so the row can still be picked.
              onBlur={(e) => {
                if (!menuRef.current?.contains(e.relatedTarget)) setMenu('none');
              }}
              onFocus={(e) => void updateMenu(text, e.currentTarget.selectionStart ?? text.length)}
              onDragOver={(e: DragEvent) => e.preventDefault()}
              onDrop={(e: DragEvent) => {
                e.preventDefault();
                void addImages(e.dataTransfer.files);
              }}
              onPaste={(e: ClipboardEvent) => {
                const files = [...e.clipboardData.files];
                if (files.some((f) => f.type.startsWith('image/'))) {
                  e.preventDefault();
                  void addImages(files);
                }
              }}
            />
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
              onChange={(e) => void addImages(takeFiles(e.target))}
            />
            <IconButton
              variant="ghost"
              label="Attach an image"
              icon={<Icon icon={Plus} />}
              isDisabled={held}
              onClick={() => picker.current?.click()}
            />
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
      {viewed && (
        <ImageViewer
          image={viewed}
          onClose={() => closeViewer()}
          onSave={(edited) => replaceAttachment(viewed.id, edited)}
          // What the message's frame has left for this image beside the others attached.
          room={imageRoom(attached.filter((a) => a.id !== viewed.id).map((a) => a.data))}
        />
      )}
    </div>
  );
}
