import { Button } from '@astryxdesign/core/Button';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBridge, SaveQuestion } from '../desktop';
import { documentTitle, documentView, splitMode } from '../document';
import { type Next, useFocusAfter } from '../focus';
import { Markdown } from '../markdown';
import { LoadError, Loading, Retry, RisingBanner } from './page';

/** What the window knows about its file: the text on disk when last read or saved, and that moment's mtime. */
interface OnDisk {
  saved: string;
  mtimeMs: number;
}

/** The answers to a question about a save. They go with the question, so they hand the focus on to `next`. */
function Answers({ next, children }: { next: Next; children: ReactNode }): ReactNode {
  const row = useRef<HTMLDivElement>(null);
  useFocusAfter(row, next);
  return (
    <div className="row-actions" ref={row}>
      {children}
    </div>
  );
}

/**
 * A Markdown document in a window of its own, the page Quail shows for a .md file opened from Finder. It reads the
 * file through the app's bridge, shows it rendered, and Edit puts an editor beside a live preview. Save (⌘S) writes
 * it back; a file another app changed since, or a read-only one, is never overwritten without asking. It needs no
 * engine.
 */
export function DocumentPage({ path, desktop }: { path: string; desktop: DesktopBridge }): ReactNode {
  const [disk, setDisk] = useState<OnDisk>();
  const [text, setText] = useState('');
  const [loadError, setLoadError] = useState<string>();
  // Apart from a failed load: its Retry must save what is in the editor, never read the file over it.
  const [saveError, setSaveError] = useState<string>();
  const [question, setQuestion] = useState<SaveQuestion>();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const width = useWindowWidth();
  const editButton = useRef<HTMLButtonElement>(null);
  const edited = disk !== undefined && documentView({ saved: disk.saved, text }).edited;

  const load = useCallback(async () => {
    const read = await desktop.readDocument(path);
    if (!read.ok) {
      setLoadError(read.error);
      return;
    }
    setLoadError(undefined);
    setSaveError(undefined);
    setQuestion(undefined);
    setDisk({ saved: read.text, mtimeMs: read.mtimeMs });
    setText(read.text);
  }, [desktop, path]);

  useEffect(() => {
    void load();
  }, [load]);

  // Another app may have saved the file while this window was in the background: with nothing edited here, show
  // theirs. With edits here, Save finds the change and asks.
  const latest = useRef({ edited, disk });
  latest.current = { edited, disk };
  useEffect(() => {
    const onFocus = async () => {
      const { edited: dirty, disk: known } = latest.current;
      if (dirty || !known) return;
      const read = await desktop.readDocument(path);
      // What was typed, or saved, while the file was being read stays; a Save finds the change and asks.
      if (latest.current.edited || latest.current.disk !== known) return;
      // The text too: a file that took this one's place may have been given its time.
      if (read.ok && (read.mtimeMs !== known.mtimeMs || read.text !== known.saved)) {
        setDisk({ saved: read.text, mtimeMs: read.mtimeMs });
        setText(read.text);
      }
    };
    addEventListener('focus', onFocus);
    return () => removeEventListener('focus', onFocus);
  }, [desktop, path]);

  // Asked once in a window: having said yes to saving over a read-only file, the owner isn't asked at every ⌘S.
  const overReadOnly = useRef(false);
  const save = useCallback(
    async (mtimeMs = latest.current.disk?.mtimeMs, overFile?: string) => {
      if (mtimeMs === undefined || saving) return;
      setSaving(true);
      const body = text;
      const saved = await desktop.saveDocument({
        path,
        text: body,
        mtimeMs,
        overReadOnly: overReadOnly.current,
        overFile,
      });
      setSaving(false);
      setQuestion(saved.ok ? undefined : saved.ask);
      setSaveError(saved.ok || saved.ask ? undefined : saved.error);
      if (!saved.ok) return;
      setDisk({ saved: body, mtimeMs: saved.mtimeMs });
      setLoadError(undefined);
    },
    [desktop, path, text, saving],
  );

  /** A yes to the question: it holds for the version on disk that was asked about, not one saved there since. */
  const saveAnyway = (asked: SaveQuestion) => {
    if (asked.kind === 'readOnly') overReadOnly.current = true;
    void save(asked.mtimeMs, asked.file);
  };

  // A window's menu commands wait until its page says what it shows; a document has no conversation to report.
  useEffect(() => desktop.state({ canStop: false, approvalWaiting: false }), [desktop]);

  // ⌘S arrives as a menu command; it saves even with nothing edited, as a Mac app does, which is harmless.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => desktop.onCommand((c) => c.kind === 'save' && void saveRef.current()), [desktop]);

  useEffect(() => {
    document.title = documentTitle(path, edited);
    desktop.documentEdited(edited);
    // Closing the window with unsaved changes asks first: the app's main process shows the question.
    const guard = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    if (edited) addEventListener('beforeunload', guard);
    return () => removeEventListener('beforeunload', guard);
  }, [desktop, path, edited]);

  const folder = path.slice(0, path.lastIndexOf('/')) || '/';
  const layout = editing ? splitMode(width) : 'read';
  /** Where the owner goes on once a banner's button did its work: the editor, or the button that opens it. */
  const goOn: Next = () => document.querySelector<HTMLElement>('.doc-editor') ?? editButton.current;
  return (
    <div className="doc-window">
      <header className="doc-bar">
        <div className="doc-name">
          <span className="doc-file">{documentTitle(path, false)}</span>
          <span className="doc-folder">{folder}</span>
        </div>
        <div className="doc-actions">
          {edited && <span className="doc-status">Edited</span>}
          <Button
            ref={editButton}
            variant="secondary"
            label={editing ? 'Done' : 'Edit'}
            onClick={() => setEditing((e) => !e)}
            isDisabled={disk === undefined}
          />
          <Button
            variant="primary"
            label={saving ? 'Saving…' : 'Save'}
            onClick={() => void save()}
            isDisabled={!edited || saving}
          />
        </div>
      </header>
      {question?.kind === 'readOnly' && (
        <RisingBanner
          status="warning"
          title={`${documentTitle(path, false)} is read-only.`}
          description="Save anyway to replace what it holds. The file stays read-only."
          collapsible={false}
          endContent={
            <Answers next={goOn}>
              <Button variant="ghost" size="sm" label="Cancel" onClick={() => setQuestion(undefined)} />
              <Button variant="secondary" size="sm" label="Save anyway" onClick={() => saveAnyway(question)} />
            </Answers>
          }
        />
      )}
      {question?.kind === 'changed' && (
        <RisingBanner
          status="warning"
          title={`${documentTitle(path, false)} changed on disk since you opened it.`}
          description="Save anyway to keep your version, or reload to take the one on disk and lose your changes here."
          collapsible={false}
          endContent={
            <Answers next={goOn}>
              <Button variant="ghost" size="sm" label="Reload from disk" onClick={() => void load()} />
              <Button variant="secondary" size="sm" label="Save anyway" onClick={() => saveAnyway(question)} />
            </Answers>
          }
        />
      )}
      {saveError && (
        <RisingBanner
          status="error"
          title={saveError}
          description="Your changes are still in this window."
          role="alert"
          collapsible={false}
          endContent={<Retry onRetry={() => void save()} next={goOn} />}
        />
      )}
      <LoadError what="this document" error={loadError} onRetry={() => void load()} next={goOn} />
      {!disk && !loadError && <Loading text="Opening…" />}
      {disk && (
        <div className={`doc-body doc-${layout}`}>
          {layout !== 'read' && (
            <textarea
              className="doc-editor"
              aria-label={`Edit ${documentTitle(path, false)}`}
              value={text}
              onChange={(e) => setText(e.target.value)}
              spellCheck
              // biome-ignore lint/a11y/noAutofocus: Edit was just pressed, so the editor is where the owner is going.
              autoFocus
            />
          )}
          {layout !== 'stacked' && (
            <article className="doc-preview">
              <div className="doc-page">
                <Markdown text={text} />
              </div>
            </article>
          )}
        </div>
      )}
    </div>
  );
}

function useWindowWidth(): number {
  const [width, setWidth] = useState(() => innerWidth);
  useEffect(() => {
    const onResize = () => setWidth(innerWidth);
    addEventListener('resize', onResize);
    return () => removeEventListener('resize', onResize);
  }, []);
  return width;
}
