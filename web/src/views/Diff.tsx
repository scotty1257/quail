import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';

import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { MethodResult } from '../../../src/engine/protocol/results';
import { nameInOneLine, writtenOut } from '../../../src/util/text';
import { type Connection, untilAnswered } from '../connection';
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
import { type Next, useFocusAfter } from '../focus';
import { GitCompare, Refresh, Xmark } from '../icons';
import { InOrder } from '../inorder';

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

/** How often the open pane reads the changes again on its own, while the page is in view. */
export const DIFF_AUTO_READ_MS = 2000;

/**
 * The changes the pane shows, read from the engine when the pane opens, when the scope changes, on `refresh`, and
 * when a turn ends (`busy` going false). A reply that arrives after a newer request was made is dropped, so a slow
 * answer never replaces a fresher one. A hook of its own so a test can drive it without drawing the pane.
 *
 * Between those it also reads quietly (useQuietReads): edits land mid-turn, and in an editor or a `git commit` outside
 * quail, and the pane should follow them without a Refresh.
 */
export function useDiffReading({
  connection,
  sessionId,
  scope,
  busy,
  everyMs = DIFF_AUTO_READ_MS,
}: {
  connection: Pick<Connection, 'request'>;
  sessionId: string;
  scope: DiffScope;
  busy: boolean;
  everyMs?: number;
}): { loaded: Loaded; refresh: () => void } {
  const [loaded, setLoaded] = useState<Loaded>({ reading: true });
  // Each Refresh, and each turn that ends, is a new reading.
  const [reading, setReading] = useState(0);
  const wasBusy = useRef(busy);
  // Bumped by every reading the owner sees, so a quiet answer from before one is dropped.
  const generation = useRef(0);

  useEffect(() => {
    if (wasBusy.current && !busy) setReading((n) => n + 1);
    wasBusy.current = busy;
  }, [busy]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `reading` is Refresh's and a turn's end's way to read again.
  useEffect(() => {
    let stale = false;
    generation.current += 1;
    setLoaded((l) => (l.scope === scope ? { reply: l.reply, scope, reading: true } : { reading: true }));
    // Over a dropped connection it goes on reading, with the changes still on screen: only the engine says it can't.
    untilAnswered(() => connection.request('session.diff', { sessionId, scope })).then(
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

  useQuietReads({ connection, sessionId, scope, everyMs, generation, setLoaded });

  const refresh = useCallback(() => setReading((n) => n + 1), []);
  return { loaded, refresh };
}

/**
 * Reads the changes every `everyMs` while the page is in view, and at once when it comes back into view or the window
 * takes the focus. A quiet read shows no "Reading…" and keeps the reply on screen when nothing changed, so the pane
 * doesn't redraw (or lose a folded file) every few seconds; a failure keeps what is shown, since the next read may
 * well work. One waits for the last to answer, and an answer is dropped when a reading the owner sees started since
 * or is under way.
 */
function useQuietReads({
  connection,
  sessionId,
  scope,
  everyMs,
  generation,
  setLoaded,
}: {
  connection: Pick<Connection, 'request'>;
  sessionId: string;
  scope: DiffScope;
  everyMs: number;
  generation: RefObject<number>;
  setLoaded: (update: (l: Loaded) => Loaded) => void;
}): void {
  useEffect(() => {
    let stopped = false;
    let waiting = false;
    const read = () => {
      if (stopped || waiting || document.visibilityState === 'hidden') return;
      waiting = true;
      const startedAt = generation.current;
      const settle = (apply: (l: Loaded) => Loaded) => {
        waiting = false;
        if (stopped || generation.current !== startedAt) return;
        setLoaded((l) => (l.reading || l.scope !== scope ? l : apply(l)));
      };
      connection.request('session.diff', { sessionId, scope }).then(
        (reply) => settle((l) => (sameReply(l.reply, reply) ? l : { reply, scope, reading: false })),
        () => settle((l) => l),
      );
    };
    const timer = setInterval(read, everyMs);
    const onShow = () => read();
    document.addEventListener('visibilitychange', onShow);
    window.addEventListener('focus', onShow);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onShow);
      window.removeEventListener('focus', onShow);
    };
  }, [connection, sessionId, scope, everyMs, generation, setLoaded]);
}

/** Whether two replies show the same thing. */
function sameReply(a: DiffReply | undefined, b: DiffReply): boolean {
  return a !== undefined && a.heading === b.heading && a.patch === b.patch && a.truncated === b.truncated;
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
  focusAfter,
}: {
  connection: Connection;
  sessionId: string;
  /** Whether a turn is running: the pane reads the changes again when it ends. */
  busy: boolean;
  onClose: () => void;
  /** What takes the keyboard when the pane goes holding it. */
  focusAfter: Next;
}): ReactNode {
  const asked = useSyncExternalStore(
    subscribeDiff,
    () => diffFocus(sessionId),
    () => diffFocus(sessionId),
  );
  // A pane opened by a change chip starts on the chip's scope, so its first reading is the one the chip wants.
  const [scope, setScope] = useState<DiffScope>(() => asked?.scope ?? 'session');
  const { loaded, refresh } = useDiffReading({ connection, sessionId, scope, busy });
  const pane = useRef<HTMLElement>(null);
  useFocusAfter(pane, focusAfter);
  const missing = useAskedFile({ sessionId, asked, loaded, scope, setScope, refresh, pane });

  return (
    <section className="diff-pane" aria-label="Changes" ref={pane}>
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
      <div className="diff-body" aria-busy={loaded.reading}>
        {missing && (
          <p className="diff-note diff-missing" role="status">
            {missing}
          </p>
        )}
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

/** An ask the pane is serving (see useAskedFile). */
interface PendingAsk {
  seq: number;
  scope: DiffScope;
  /** What the pane showed when the ask came, which may be from before the change: not the ask's reading. */
  stale?: Loaded;
  /** Whether the pane has been on the ask's scope since, so a switch away after that is the owner's. */
  onScope: boolean;
  /** The chip that asked, when it had the focus: the pane may take the focus from it. */
  from?: Element;
}

/**
 * Shows the file a change chip asked for (see showDiffFile): on the chip's scope, from a reading made after the ask,
 * so a file a running turn has just changed is there. The pane switches scope, or reads again, then scrolls the file
 * into view and opens it, and the ask is done. One reading serves it, whatever its end: a failed one, or the owner
 * switching the scope away first, drops it too, since a later reading (Refresh, a turn's end) can come long after.
 *
 * The file's heading takes the focus, so the keyboard and a screen reader land there, only while the focus is still
 * on the chip, on nothing, or in the pane: a slow reading (the engine waits for a turn's checkpoint) must not pull it
 * from the composer, where the next Space would fold the file. A reply without the file (an untracked file git
 * leaves out, a file outside the project, a cut patch) gives the line it returns, until the next reply.
 */
function useAskedFile({
  sessionId,
  asked,
  loaded,
  scope,
  setScope,
  refresh,
  pane,
}: {
  sessionId: string;
  asked: DiffFocus | undefined;
  loaded: Loaded;
  scope: DiffScope;
  setScope: (scope: DiffScope) => void;
  refresh: () => void;
  pane: RefObject<HTMLElement | null>;
}): string | undefined {
  const pending = useRef<PendingAsk | undefined>(undefined);
  const taken = useRef(0);
  const [missing, setMissing] = useState<{ note: string; reply: DiffReply }>();

  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new ask (its seq) starts this; loaded and scope are read as they stand then.
  useEffect(() => {
    if (!asked || asked.seq <= taken.current) return;
    taken.current = asked.seq;
    const onScope = asked.scope === scope;
    // A reading already under way on the scope started after the change it was asked about, or near enough.
    const stale = onScope && loaded.reading ? undefined : loaded;
    pending.current = { seq: asked.seq, scope: asked.scope, stale, onScope, from: askingChip() };
    if (!onScope) setScope(asked.scope);
    else if (stale) refresh();
  }, [asked?.seq]);

  useEffect(() => {
    const ask = pending.current;
    if (!ask || asked?.seq !== ask.seq) return;
    const done = () => {
      pending.current = undefined;
      diffFocusShown(sessionId, ask.seq);
    };
    if (scope !== ask.scope) {
      if (ask.onScope) done();
      return;
    }
    ask.onScope = true;
    if (loaded === ask.stale || loaded.reading) return;
    if (loaded.error) {
      done();
      return;
    }
    if (!loaded.reply || loaded.scope !== ask.scope) return;
    const shown = revealFile(pane.current, asked.path, ask.from);
    setMissing(shown ? undefined : { note: notInChanges(asked.path, ask.scope), reply: loaded.reply });
    done();
  }, [loaded, asked, scope, sessionId, pane]);

  return missing && missing.reply === loaded.reply ? missing.note : undefined;
}

/** The change chip that has the focus as its ask is taken, if one does (a click focuses it, except in Safari). */
function askingChip(): Element | undefined {
  const at = document.activeElement;
  return at?.closest('.tool-change') ? at : undefined;
}

/** Whether the pane may move the focus: it is still on the chip that asked, on nothing, or already in the pane. */
function mayTakeFocus(pane: HTMLElement, from: Element | undefined): boolean {
  const at = document.activeElement;
  return !at || at === document.body || at === from || pane.contains(at);
}

/**
 * Scrolls the pane to a file and opens it, and gives its heading the focus when mayTakeFocus; false when the reply
 * holds no such file, and then the pane goes back to its top, where the line saying so is.
 */
function revealFile(pane: HTMLElement | null, path: string, from: Element | undefined): boolean {
  if (!pane) return false;
  const files = Array.from(pane.querySelectorAll<HTMLElement>('[data-diff-path]'));
  const found = matchDiffPath(
    files.map((f) => f.getAttribute('data-diff-path') ?? ''),
    path,
  );
  const file = files.find((f) => f.getAttribute('data-diff-path') === found);
  if (!file) {
    const body = pane.querySelector<HTMLElement>('.diff-body');
    if (body) body.scrollTop = 0;
    return false;
  }
  file.setAttribute('open', '');
  file.scrollIntoView?.({ block: 'start' });
  if (mayTakeFocus(pane, from)) file.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true });
  return true;
}

const SCOPE_CHANGES: Record<DiffScope, string> = {
  session: "this session's changes",
  turn: "the last turn's changes",
};

/** The pane's line for a file the chip asked for that its reply doesn't hold, by the file's name and the scope's. */
function notInChanges(path: string, scope: DiffScope): string {
  const name = path.split('/').at(-1) || path;
  return `${name} isn't in ${SCOPE_CHANGES[scope]}.`;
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
        <bdi className="diff-path">
          <InOrder text={nameInOneLine(file.path)} />
        </bdi>
        {file.oldPath && (
          <span className="diff-from">
            renamed from <InOrder text={nameInOneLine(file.oldPath)} />
          </span>
        )}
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

/**
 * A line in the code face: the old number, the new number, then the line with its sign, in the order the file has it
 * and with what can't be seen in it written out, as on the card that asks before a change.
 */
function Line({ line }: { line: DiffLine }): ReactNode {
  return (
    <div className={`diff-line diff-${line.kind}`}>
      <span className="diff-no" aria-hidden="true">
        {line.oldNo}
      </span>
      <span className="diff-no" aria-hidden="true">
        {line.newNo}
      </span>
      <span className="diff-text">
        <InOrder text={writtenOut(`${SIGN[line.kind]}${line.text.replace(/\r$/, '')}`, { prose: true })} />
      </span>
    </div>
  );
}
