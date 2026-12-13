import { Card } from '@astryxdesign/core/Card';
import { ChatComposer } from '@astryxdesign/core/Chat';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import { Plus } from 'lucide-react';
import { type ClipboardEvent, type DragEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import {
  type CommandEntry,
  type ComposerTarget,
  commandMatches,
  composerKey,
  composerPlaceholder,
  holdFocus,
  mentionAt,
  submitLine,
} from '../composer';
import type { Connection } from '../connection';
import { receiveDraft, subscribeDraft } from '../draft';

interface Suggestion {
  value: string;
  label: string;
  hint?: string;
}

/** Commands are the same for every conversation; asked for once per page. */
let commandList: Promise<CommandEntry[]> | undefined;

function commands(connection: Pick<Connection, 'request'>): Promise<CommandEntry[]> {
  commandList ??= connection
    .request('command.list', {})
    .then((r) => (r.commands as CommandEntry[]) ?? [])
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

/**
 * Where the owner writes. Enter sends, Shift+Enter is a new line, and a message sent while quail works waits in the
 * queue (Up brings the last one back). `/` lists the commands, `@` completes paths in the conversation's folder, and
 * images come in by paste, drop or the plus at the left of the box, which opens the picker. Stop interrupts the turn.
 *
 * On the home page it runs before a conversation exists: no `sessionId`, so no `@` menu (paths complete in a
 * conversation's folder), and `onSend` takes each line in place of the conversation's own request. A conversation's
 * composer sends the first message home hands it (a draft marked to send) as soon as it mounts.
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
  onDraftChange,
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
  /** Hears what is in the box as it changes: home carries what is left there into a conversation it opens. */
  onDraftChange?: (text: string, images: string[]) => void;
}): ReactNode {
  const [text, setText] = useState('');
  const [images, setImages] = useState<string[]>([]);
  const [menu, setMenu] = useState<'none' | 'commands' | 'files'>('none');
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [selected, setSelected] = useState(0);
  const area = useRef<HTMLTextAreaElement>(null);
  const areaId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const placeholder = composerPlaceholder({ busy, files: sessionId !== undefined, held });
  const picker = useRef<HTMLInputElement>(null);

  // A draft waiting for this composer: a suggested prompt is shown in the box, unsent; the first message home handed
  // to this conversation is sent at once, by the same path as Enter, so a failure leaves it here with this
  // conversation's error line. The draft is taken, so it is sent once however often this runs. Either way the box
  // takes focus, which home's box had until the page moved on.
  // biome-ignore lint/correctness/useExhaustiveDependencies: drafts are looked for on mount, on a new conversation and when one arrives.
  useEffect(() => {
    const take = () =>
      receiveDraft(sessionId, {
        fill: (draft) => {
          setText(draft.text);
          if (draft.images.length) setImages((now) => [...now, ...draft.images]);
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

  // The arrow keys move the highlight through a menu that scrolls; keep the highlighted row in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the row moves with the selection or the list alone.
  useEffect(() => {
    menuRef.current?.querySelector('.menu-selected')?.scrollIntoView?.({ block: 'nearest' });
  }, [selected, suggestions]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the menu follows the text alone.
  useEffect(() => {
    void updateMenu(text, area.current?.selectionStart ?? text.length);
  }, [text]);

  async function updateMenu(value: string, caret: number) {
    if (value.startsWith('/') && !value.includes(' ')) {
      const list = commandMatches(await commands(connection), value);
      setMenu(list.length ? 'commands' : 'none');
      setSuggestions(list.map((c) => ({ value: `${c.name} `, label: c.name, hint: c.help })));
      setSelected(0);
      return;
    }
    const mention = mentionAt(value, caret);
    if (!mention || !sessionId) return setMenu('none');
    const r = await connection.request('files.complete', { sessionId, prefix: mention.prefix }).catch(() => undefined);
    const paths = (r?.paths as string[] | undefined) ?? [];
    setMenu(paths.length ? 'files' : 'none');
    setSuggestions(
      paths
        .slice(0, 12)
        .map((p) => ({ value: `${value.slice(0, mention.start)}@${p}${p.endsWith('/') ? '' : ' '}`, label: p })),
    );
    setSelected(0);
  }

  async function send(queued: boolean) {
    const line = text.trim();
    if (!line || held) return;
    setText('');
    setImages([]);
    setMenu('none');
    await deliver(line, images, queued);
  }

  /** Sends a line and its images; when that fails, both go back in the box and onError says why. */
  async function deliver(line: string, sent: string[], queued: boolean) {
    await submitLine({ connection, sessionId, onSend }, line, { images: sent, queue: queued }, (back, message) => {
      setText(back.text);
      setImages((now) => [...back.images, ...now]);
      onError(message);
    });
  }

  async function recall() {
    if (!sessionId) return;
    const r = await connection.request('queue.recall', { sessionId }).catch(() => undefined);
    if (typeof r?.text === 'string') setText(r.text);
  }

  async function addImages(files: Iterable<File>) {
    const pictures = [...files].filter((f) => f.type.startsWith('image/'));
    if (!pictures.length || held) return;
    const read = await Promise.all(pictures.map(readImage));
    setImages((now) => [...now, ...read]);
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
        if (choice) setText(choice.value);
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
    <div className="composer">
      {queue.length > 0 && (
        <ul className="queued" aria-label="Waiting to send">
          {queue.map((q, i) => (
            <li key={i}>
              <Text type="supporting">{q}</Text>
            </li>
          ))}
        </ul>
      )}
      {menu !== 'none' && (
        <Card ref={menuRef} className="menu" padding={1} onMouseDown={holdFocus}>
          <List aria-label={menu === 'commands' ? 'Commands' : 'Files'}>
            {suggestions.map((s, i) => (
              <ListItem
                key={s.label}
                label={s.label}
                description={s.hint && <Text type="supporting">{s.hint}</Text>}
                className={i === selected ? 'menu-selected' : undefined}
                onClick={() => {
                  setText(s.value);
                  setMenu('none');
                  area.current?.focus();
                }}
              />
            ))}
          </List>
        </Card>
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
        elevation="none"
        placeholder={placeholder}
        drawer={
          images.length > 0 && (
            <div className="attachments">
              {images.map((img, i) => (
                <button
                  key={i}
                  type="button"
                  className="attachment"
                  onClick={() => setImages(images.filter((_, j) => j !== i))}
                >
                  <img src={`data:image/*;base64,${img}`} alt={`Attachment ${i + 1}, select to remove`} />
                </button>
              ))}
            </div>
          )
        }
        input={
          // One row: the plus at its left edge, on the box's last line as the box grows, then the box.
          <div className="composer-row">
            <input
              ref={picker}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => void addImages(e.target.files ?? [])}
            />
            <IconButton
              variant="ghost"
              label="Attach an image"
              icon={<Icon icon={Plus} />}
              isDisabled={held}
              onClick={() => picker.current?.click()}
            />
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
        footerActions={footer}
      />
    </div>
  );
}
