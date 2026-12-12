import { type ClipboardEvent, type DragEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { type CommandEntry, commandMatches, composerKey, mentionAt } from '../composer';
import type { Connection } from '../connection';
import { subscribeDraft, takeDraft } from '../draft';

interface Suggestion {
  value: string;
  label: string;
  hint?: string;
}

/** Commands are the same for every conversation; asked for once per page. */
let commandList: Promise<CommandEntry[]> | undefined;

function commands(connection: Connection): Promise<CommandEntry[]> {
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
 * images come in by paste, drop or the picker. Stop interrupts the turn.
 */
export function Composer({
  connection,
  sessionId,
  busy,
  queue,
  onError,
  waiting = false,
}: {
  connection: Connection;
  sessionId: string;
  busy: boolean;
  queue: string[];
  onError: (message: string) => void;
  /** An approval waits: the working animation holds still so the approval is the loudest thing on screen. */
  waiting?: boolean;
}): ReactNode {
  const [text, setText] = useState('');
  const [images, setImages] = useState<string[]>([]);
  const [menu, setMenu] = useState<'none' | 'commands' | 'files'>('none');
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [selected, setSelected] = useState(0);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);

  // A suggested prompt leaves its text as a draft: show it in the box and focus it, but never send it.
  useEffect(() => {
    const take = () => {
      const draft = takeDraft();
      if (draft === undefined) return;
      setText(draft);
      area.current?.focus();
    };
    take();
    return subscribeDraft(take);
  }, []);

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
    if (!mention) return setMenu('none');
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
    if (!line) return;
    setText('');
    setImages([]);
    setMenu('none');
    try {
      if (line.startsWith('/')) await connection.request('command.invoke', { sessionId, line });
      else
        await connection.request('turn.submit', {
          sessionId,
          text: line,
          ...(images.length ? { images } : {}),
          ...(queued ? { queue: true } : {}),
        });
    } catch (e) {
      setText(line);
      onError((e as Error).message);
    }
  }

  async function recall() {
    const r = await connection.request('queue.recall', { sessionId }).catch(() => undefined);
    if (typeof r?.text === 'string') setText(r.text);
  }

  async function addImages(files: Iterable<File>) {
    const pictures = [...files].filter((f) => f.type.startsWith('image/'));
    if (!pictures.length) return;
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
      { text, busy, menu },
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
    <div className={`${busy ? 'composer working' : 'composer'}${waiting ? ' waiting' : ''}`}>
      {queue.length > 0 && (
        <ul className="queued" aria-label="Waiting to send">
          {queue.map((q, i) => (
            <li key={i}>{q}</li>
          ))}
        </ul>
      )}
      {menu !== 'none' && (
        <ul className="menu glass" aria-label={menu === 'commands' ? 'Commands' : 'Files'}>
          {suggestions.map((s, i) => (
            <li key={s.label}>
              <button
                type="button"
                tabIndex={-1}
                className={i === selected ? 'menu-item selected' : 'menu-item'}
                aria-current={i === selected}
                onMouseDown={(e) => {
                  e.preventDefault();
                  setText(s.value);
                  setMenu('none');
                  area.current?.focus();
                }}
              >
                <span className="menu-label">{s.label}</span>
                {s.hint && <span className="menu-hint">{s.hint}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {images.length > 0 && (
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
      )}
      <div className="composer-row">
        <span className="prompt-glyph" aria-hidden="true">
          ›
        </span>
        <div className="composer-input">
          <span className="block-cursor" aria-hidden="true" />
          <textarea
            ref={area}
            value={text}
            rows={1}
            placeholder={
              busy ? 'quail is working. Type to queue a message' : 'Message quail, / for commands, @ for files'
            }
            aria-label="Message"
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
        <input
          ref={picker}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => void addImages(e.target.files ?? [])}
        />
        <button type="button" className="quiet" onClick={() => picker.current?.click()} aria-label="Attach an image">
          Image
        </button>
        {busy ? (
          <button
            type="button"
            className="stop"
            onClick={() => void connection.request('turn.interrupt', { sessionId }).catch(() => {})}
          >
            Stop
          </button>
        ) : (
          <button type="button" className="primary" onClick={() => void send(false)} disabled={!text.trim()}>
            Send
          </button>
        )}
      </div>
      <p className="composer-hints" aria-hidden="true">
        ⏎ send · ⇧⏎ newline · / commands
      </p>
    </div>
  );
}
