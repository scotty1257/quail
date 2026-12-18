import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';

import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { MethodResult } from '../../../src/engine/protocol/results';
import type { Connection } from '../connection';
import {
  type DiffFile,
  type DiffFocus,
  type DiffLine,
  type DiffScope,
  diffFocus,
  diffFocusShown,
  matchDiffPath,
  parsePatch,
  subscribeDiff,
} from '../diffpane';
import { GitCompare, Refresh, Xmark } from '../icons';

/** What session.diff replied. */
export type DiffReply = MethodResult<'session.diff'>;

/**
 * The pane's request: reading, read, or failed. While it reads again it keeps the reply it showed, but only for the
 * same scope (`scope` is the reply's): a switch to Last turn never shows the session's changes under the new choice.
 */
export type Loaded = { reply?: DiffReply; scope?: DiffScope; reading: boolean; error?: string };

/** What the pane says when later files were cut to fit the reply in one frame. */
export const DIFF_TRUNCATED =
  'Too large to show whole here, so the later files are left out. Type /diff in quail in a terminal to see them all.';

/**
 * What the bar says while the pane reads again over the changes it shows (a turn ended, Refresh): "Reading…", else
 * nothing. A turn's end takes the engine a second or two to stage, and without the cue the old changes sat there
 * looking current. The first reading has nothing on screen and says so in the body instead.
 */
export function readingCue(loaded: Loaded): string {
  return loaded.reading && loaded.reply ? 'Reading…' : '';
}

/**
 * The changes the pane shows, read from the engine when the pane opens, when the scope changes, on `refresh`, and
 * when a turn ends (`busy` going false). A reply that arrives after a newer request was made is dropped, so a slow
 * answer never replaces a fresher one. A hook of its own so a test can drive it without drawing the pane.
 */
export function useDiffReading({
  connection,
  sessionId,
  scope,
  busy,
}: {
  connection: Pick<Connection, 'request'>;
  sessionId: string;
  scope: DiffScope;
  busy: boolean;
}): { loaded: Loaded; refresh: () => void } {
  const [loaded, setLoaded] = useState<Loaded>({ reading: true });
  // Each Refresh, and each turn that ends, is a new reading.
  const [reading, setReading] = useState(0);
  const wasBusy = useRef(busy);

  useEffect(() => {
    if (wasBusy.current && !busy) setReading((n) => n + 1);
    wasBusy.current = busy;
  }, [busy]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `reading` is Refresh's and a turn's end's way to read again.
  useEffect(() => {
    let stale = false;
    setLoaded((l) => (l.scope === scope ? { reply: l.reply, scope, reading: true } : { reading: true }));
    connection.request('session.diff', { sessionId, scope }).then(
      (reply) => {
        if (!stale) setLoaded({ reply, scope, reading: false });
      },
      (e: unknown) => {
        if (!stale) setLoaded({ reading: false, error: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => {
      stale = true;
    };
  }, [connection, sessionId, scope, reading]);

  const refresh = useCallback(() => setReading((n) => n + 1), []);
  return { loaded, refresh };
}

/**
 * The conversation's changes, beside the transcript (code and work mode, in the Quail app and quail web alike): what
 * it changed in its folder this session, or in its last turn, as /diff shows them (useDiffReading says when it reads).
 */
export function DiffPane({
  connection,
  sessionId,
  busy,
  onClose,
}: {
  connection: Connection;
  sessionId: string;
  /** Whether a turn is running: the pane reads the changes again when it ends. */
  busy: boolean;
  onClose: () => void;
}): ReactNode {
  const asked = useSyncExternalStore(
    subscribeDiff,
    () => diffFocus(sessionId),
    () => diffFocus(sessionId),
  );
  // A pane opened by a change chip starts on the chip's scope, so its first reading is the one the chip wants.
  const [scope, setScope] = useState<DiffScope>(() => asked?.scope ?? 'session');
  const { loaded, refresh } = useDiffReading({ connection, sessionId, scope, busy });
  const body = useRef<HTMLDivElement>(null);
  useAskedFile({ sessionId, asked, loaded, scope, setScope, refresh, body });

  return (
    <section className="diff-pane" aria-label="Changes">
      <div className="diff-bar">
        <span className="diff-where">
          <Icon icon={GitCompare} />
          <SegmentedControl
            label="Show the changes made"
            size="sm"
            value={scope}
            onChange={(v) => setScope(v as DiffScope)}
          >
            <SegmentedControlItem value="session" label="This session" />
            <SegmentedControlItem value="turn" label="Last turn" />
          </SegmentedControl>
        </span>
        <span className="diff-actions">
          {/* Always there, so the cue is announced when its words change; the stylesheet holds it back briefly. */}
          <span className="diff-reading" role="status">
            {readingCue(loaded)}
          </span>
          <IconButton
            size="sm"
            variant="ghost"
            label="Refresh the changes"
            tooltip="Refresh"
            icon={<Icon icon={Refresh} />}
            onClick={refresh}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Close the changes"
            tooltip="Close"
            icon={<Icon icon={Xmark} />}
            onClick={onClose}
          />
        </span>
      </div>
      <div className="diff-body" aria-busy={loaded.reading} ref={body}>
        {loaded.error ? (
          <p className="diff-note diff-error" role="alert">
            {sentence(loaded.error)} Press Refresh to try again.
          </p>
        ) : loaded.reply ? (
          <DiffBody reply={loaded.reply} />
        ) : (
          <p className="diff-note">Reading the changes…</p>
        )}
      </div>
    </section>
  );
}

/**
 * Shows the file a change chip asked for (see showDiffFile): on the chip's scope, from a reading made after the ask,
 * so a file a running turn has just changed is there. The pane switches scope, or reads again, then scrolls the file
 * into view, opens it and gives its heading the focus, and the ask is done. A file the reply does not hold (changed
 * back since) leaves the pane where it was.
 */
function useAskedFile({
  sessionId,
  asked,
  loaded,
  scope,
  setScope,
  refresh,
  body,
}: {
  sessionId: string;
  asked: DiffFocus | undefined;
  loaded: Loaded;
  scope: DiffScope;
  setScope: (scope: DiffScope) => void;
  refresh: () => void;
  body: RefObject<HTMLElement | null>;
}): void {
  // The ask being served, and what the pane showed when it came: that reply may be from before the change.
  const pending = useRef<{ seq: number; stale?: Loaded } | undefined>(undefined);
  const taken = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new ask (its seq) starts this; loaded and scope are read as they stand then.
  useEffect(() => {
    if (!asked || asked.seq <= taken.current) return;
    taken.current = asked.seq;
    if (asked.scope !== scope) {
      pending.current = { seq: asked.seq };
      setScope(asked.scope);
    } else if (loaded.reading) {
      pending.current = { seq: asked.seq };
    } else {
      pending.current = { seq: asked.seq, stale: loaded };
      refresh();
    }
  }, [asked?.seq]);

  useEffect(() => {
    const ask = pending.current;
    if (!ask || !asked || asked.seq !== ask.seq) return;
    if (loaded === ask.stale || loaded.reading || loaded.scope !== asked.scope) return;
    pending.current = undefined;
    revealFile(body.current, asked.path);
    diffFocusShown(sessionId, asked.seq);
  }, [loaded, asked, sessionId, body]);
}

/** Scrolls the pane to a file, opens it and focuses its heading, so the keyboard and a screen reader land there too. */
function revealFile(body: HTMLElement | null, path: string): void {
  const files = Array.from(body?.querySelectorAll<HTMLElement>('[data-diff-path]') ?? []);
  const found = matchDiffPath(
    files.map((f) => f.getAttribute('data-diff-path') ?? ''),
    path,
  );
  const file = files.find((f) => f.getAttribute('data-diff-path') === found);
  if (!file) return;
  file.setAttribute('open', '');
  file.scrollIntoView?.({ block: 'start' });
  file.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true });
}

/** An error message ended as a sentence, so the advice after it reads apart from it. */
function sentence(message: string): string {
  const trimmed = message.trim();
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** A reply's heading, then each file it changed; a reply with no patch is its heading alone. */
export function DiffBody({ reply }: { reply: DiffReply }): ReactNode {
  const files = parsePatch(reply.patch);
  return (
    <>
      <p className="diff-note">{reply.heading}</p>
      {reply.truncated && <p className="diff-note">{DIFF_TRUNCATED}</p>}
      {files.map((file, i) => (
        <FileChanges key={`${i}:${file.path}`} file={file} />
      ))}
    </>
  );
}

/** One file: its path and counts as a summary that folds it, then its lines with the old and new numbers. */
function FileChanges({ file }: { file: DiffFile }): ReactNode {
  return (
    <details className="diff-file" open data-diff-path={file.path}>
      <summary className="diff-file-head">
        <bdi className="diff-path">{file.path}</bdi>
        {file.oldPath && <span className="diff-from">renamed from {file.oldPath}</span>}
        <span className="diff-counts">
          {file.status === 'binary' ? (
            <span>binary</span>
          ) : (
            <>
              <span className="diff-added">+{file.added}</span>
              <span className="diff-removed">−{file.removed}</span>
            </>
          )}
        </span>
      </summary>
      {file.lines.length > 0 && (
        <div className="diff-lines">
          {file.lines.map((line, i) => (
            <Line key={i} line={line} />
          ))}
        </div>
      )}
    </details>
  );
}

const SIGN: Record<DiffLine['kind'], string> = { add: '+', del: '-', context: ' ', hunk: '' };

/** A line in the code face: the old number, the new number, then the line with its sign. */
function Line({ line }: { line: DiffLine }): ReactNode {
  return (
    <div className={`diff-line diff-${line.kind}`}>
      <span className="diff-no" aria-hidden="true">
        {line.oldNo}
      </span>
      <span className="diff-no" aria-hidden="true">
        {line.newNo}
      </span>
      <span className="diff-text">{`${SIGN[line.kind]}${line.text}`}</span>
    </div>
  );
}
