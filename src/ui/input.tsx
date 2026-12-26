import chalk from 'chalk';
import { Box, type Key, Text, useApp } from 'ink';
import { type RefObject, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { expandPastes, PASTE_CHIP, pasteChip } from '../interaction/input';
import { folded } from '../store/match';
import { controlsWrittenOut, displayText, promptText } from '../util/text';
import type { VoiceConfig } from '../voice/dictate';
import type { Completion } from './complete';
import { useTicker } from './components';
import { insertDictation, useDictation } from './dictation';
import { editInEditor } from './editor';
import { displayWidth, expandTabs, graphemes, truncateEnd } from './graphemes';
import { HISTORY_START, walkHistory } from './history';
import { inputView } from './inputview';
import { eachKey, useHeldSinceBefore, useKeyInput, useKeyState, whileAway } from './keyinput';
import { withoutMouse } from './mouse';
import {
  backspace,
  cursorLeft,
  cursorRight,
  deleteForward,
  inputDisplay,
  lineEnd,
  lineStart,
  verticalMove,
  wordLeft,
  wordRight,
} from './textedit';
import { riskColor, spinner, theme } from './theme';
import { listWindow, PANEL_EDGE, textRows } from './viewport';

export interface InputProps {
  /** `typed` is what the box showed (paste chips unexpanded), when it differs from `value`. */
  onSubmit: (value: string, typed?: string) => void;
  active: boolean;
  placeholder?: string;
  history?: string[];
  /** Tab-completion candidates for a leading slash command (used when `complete` isn't given). */
  completions?: string[];
  /** Suggestions for the token at the cursor (slash commands, @paths). Tab accepts, ↑/↓ choose. */
  complete?: (value: string, cursor: number) => Completion | undefined;
  /** Called when the suggestion list appears or disappears. */
  onSuggesting?: (on: boolean) => void;
  /** ↑ in an empty input: take back the last queued follow-up (returns its text), if any. */
  recall?: () => string | undefined;
  /** ctrl+p: open the action search. The box keeps what is typed in it. */
  onFindAction?: () => void;
  /** Enter with nothing typed. */
  onEmpty?: () => void;
  /** Filled in by the box: puts a message that was sent, and taken back, in front of the draft. */
  putBack?: RefObject<((text: string) => void) | null>;
  /** ctrl+v: return the path of a clipboard image saved to disk, if there is one (it is typed in). */
  pasteImage?: () => string | undefined;
  /** Show • for each character (API keys). */
  mask?: boolean;
  /** Text the box starts with (cursor at the end). */
  initialValue?: string;
  /** Gets what was typed, pastes in full, when another box takes this one's place. */
  draft?: RefObject<string>;
  /** Pressing esc twice clears what's typed (off while esc means "interrupt"). */
  escClears?: boolean;
  /** Treat a leading "!" as a shell command (changes the prompt). */
  shellPrefix?: boolean;
  /** Show a long paste whole, not as a chip: for a box whose enter runs what it holds. */
  wholePastes?: boolean;
  onChange?: (value: string) => void;
  prompt?: string;
  /** The columns the box has, its bar and padding included. */
  width?: number;
  /** Rows of text shown at once: a longer text scrolls with the cursor. */
  maxLines?: number;
  /** Rows the box and its suggestions may take together: a short screen shows fewer suggestions. */
  maxRows?: number;
  borderColor?: string;
  /** Push-to-talk (ctrl+t) with these settings; leave out to have no voice input in this box. */
  voice?: VoiceConfig;
  /** Called when dictation starts and stops, so esc and enter don't also interrupt or send. */
  onDictating?: (on: boolean) => void;
  /** Told when ctrl+r history search opens and closes, so esc there closes the search instead of interrupting. */
  onSearching?: (on: boolean) => void;
}

/** ctrl+r's search: the text to find, how many newer matches to pass over, and the line that was being typed. */
interface HistorySearch {
  query: string;
  skip: number;
  before: string;
}

/** Suggestion rows shown at once; the list scrolls to keep the selected one in view. */
const SUGGESTION_ROWS = 8;
/** The rows round the suggestions: how many are above and below, and the keys. */
const SUGGESTION_EDGE = 3;
/** The rows above and below the text: blank, or how much of it is out of sight. */
const TEXT_EDGE = 2;

export { expandPastes } from '../interaction/input';

/** Why ctrl+g does nothing in a box that hides what is typed. */
const NO_EDITOR = 'no editor here: it would save your key in a file';
const NO_IMAGE = 'no image on the clipboard (copy one, or drag a file in)';

/** Pastes kept after a send. */
const KEPT_PASTES = 20;

/**
 * Drops the oldest pastes beyond the last `KEPT_PASTES` (ids only grow, so the smallest are the oldest). A send keeps
 * them rather than clearing the map: a message queued while quail is busy comes back with its chips when taken back
 * with ↑, and without its text the chip would be sent as its own placeholder (`[pasted #1 · 12 lines]`).
 */
export function trimPastes(pastes: Map<number, string>): void {
  const oldest = [...pastes.keys()].sort((a, b) => a - b).slice(0, Math.max(0, pastes.size - KEPT_PASTES));
  for (const id of oldest) pastes.delete(id);
}

/**
 * Reverse history search: the `skip`-th newest distinct entry containing `query` (any case).
 * An empty query matches everything.
 */
export function historyMatch(history: string[], query: string, skip = 0): string | undefined {
  const q = folded(query);
  const seen = new Set<string>();
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if (seen.has(h) || !folded(h).includes(q)) continue;
    seen.add(h);
    if (skip-- === 0) return h;
  }
  return undefined;
}

/**
 * A line historyMatch found, as the search shows it: what is before the typed words, the words, and what is after. Its
 * accented letters are shown as one character each, so the marked part never ends between a letter and its mark.
 */
export function foundParts(line: string, query: string): [before: string, typed: string, after: string] {
  const shown = line.normalize('NFC');
  const typed = folded(query);
  const at = typed ? folded(shown).indexOf(typed) : -1;
  if (at < 0) return [shown, '', ''];
  const end = at + typed.length;
  return [shown.slice(0, at), shown.slice(at, end), shown.slice(end)];
}

export function TextInput({
  onSubmit,
  active,
  placeholder = '',
  history = [],
  completions = [],
  complete,
  onSuggesting,
  shellPrefix,
  wholePastes,
  escClears,
  initialValue = '',
  draft,
  mask,
  recall,
  onFindAction,
  onEmpty,
  putBack,
  pasteImage,
  onChange,
  prompt = '›',
  width = Number.POSITIVE_INFINITY,
  maxLines = Number.POSITIVE_INFINITY,
  maxRows = Number.POSITIVE_INFINITY,
  borderColor,
  voice,
  onDictating,
  onSearching,
}: InputProps) {
  const { suspendTerminal } = useApp();
  const [value, setValueRaw] = useState(initialValue);
  const [cursor, setCursor] = useState(initialValue.length);
  const [sel, selNow, setSel] = useKeyState(0);
  // A box that opens holding text (an edit) keeps its suggestion list shut until the text changes: Enter and esc
  // then mean what the box's hint says, even when the text ends in an @file or a /command.
  const [, dismissedNow, setDismissed] = useKeyState(initialValue !== '');
  const walk = useRef(HISTORY_START);
  // First esc arms clearing; a second within 800 ms clears (and ↑ brings it back).
  const [escArmed, escArmedNow, setEscArmed] = useKeyState(false);
  // Shown for a moment: why a key did nothing.
  const [note, setNote] = useState('');
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(''), 2500);
    return () => clearTimeout(t);
  }, [note]);
  const escTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(escTimer.current), []);
  // ctrl+r: searching history. `skip` steps to older matches; `before` is restored on esc.
  const [search, searchNow, setSearch] = useKeyState<HistorySearch | null>(null);
  const found = search ? historyMatch(history, search.query, search.skip) : undefined;
  // Mirror state in refs so rapid key events never read a stale value.
  const v = useRef(initialValue);
  const cur = useRef(initialValue.length);

  const set = (next: string, nextCursor = next.length) => {
    v.current = next;
    cur.current = Math.max(0, Math.min(nextCursor, next.length));
    setValueRaw(next);
    setCursor(cur.current);
    setSel(0);
    setDismissed(false);
    onChange?.(next);
  };

  const suggestionsFor = (val: string, c: number) => (complete && !dismissedNow() ? complete(val, c) : undefined);
  const comp = active ? suggestionsFor(value, cursor) : undefined;
  const suggesting = !!comp?.items.length;
  // First visible suggestion row, and first visible row of the text; each moves only as far as needed to keep the
  // selection, or the cursor, in view.
  const listTop = useRef(0);
  const textTop = useRef(0);
  useEffect(() => onSuggesting?.(suggesting), [suggesting, onSuggesting]);

  const acceptsNothing = (c: Completion, k: number, s: string) => {
    const item = c.items[Math.min(k, c.items.length - 1)];
    return s.slice(0, c.start) + item.value + s.slice(c.end) === s;
  };

  const accept = (c: Completion, k: number) => {
    const item = c.items[Math.min(k, c.items.length - 1)];
    const s = v.current;
    set(s.slice(0, c.start) + item.value + s.slice(c.end), c.start + item.value.length);
  };

  const insert = (typed: string) => {
    const text = promptText(typed);
    if (!text) return;
    const s = v.current;
    const c = cur.current;
    set(s.slice(0, c) + text + s.slice(c), c + text.length);
  };

  const dictation = useDictation({
    voice,
    active,
    insert: (text) => {
      const e = insertDictation(v.current, cur.current, text);
      set(e.value, e.cursor);
    },
  });
  const dictating = dictation.state.kind !== 'idle';
  useEffect(() => onDictating?.(dictating), [dictating, onDictating]);
  const searching = search !== null;
  useEffect(() => onSearching?.(searching), [searching, onSearching]);
  const spin = useTicker(120, dictation.state.kind === 'transcribing');

  const pastes = useRef(new Map<number, string>());
  const pasteId = useRef(0);
  useEffect(
    () => () => {
      if (draft) draft.current = expandPastes(v.current, pastes.current);
    },
    [draft],
  );
  const onPaste = (raw: string) => {
    if (leftOut.current === 'all') return;
    const text = promptText(raw);
    const searching = searchNow();
    if (searching) return searchFor(searching, text);
    const id = pasteId.current + 1;
    const chip = wholePastes ? undefined : pasteChip(text, id);
    if (chip === undefined) return insert(text);
    pasteId.current = id;
    pastes.current.set(id, text);
    insert(chip);
  };

  /** A message or command that comes back to edit. Its list stays shut until it changes, as in a box that opens with text. */
  const comeBack = (text: string) => {
    set(text);
    setDismissed(true);
  };
  // One taken back goes in front of what was being typed, which stays.
  useImperativeHandle(putBack, () => (text: string) => {
    const typed = searchNow()?.before ?? v.current;
    setSearch(null);
    comeBack(typed ? `${text}\n${typed}` : text);
  });

  const heldSinceBefore = useHeldSinceBefore(active);

  /** Add to the search as one line. */
  const searchFor = (at: HistorySearch, text: string) =>
    setSearch({ ...at, query: at.query + text.replace(/\s+/g, ' '), skip: 0 });

  /** A key while ctrl+r's search is open: it has them all until the match is taken or the search is left. */
  const searchKey = (at: HistorySearch, input: string, key: Key) => {
    if (key.ctrl && input === 'r') {
      if (historyMatch(history, at.query, at.skip + 1) !== undefined) setSearch({ ...at, skip: at.skip + 1 });
      return;
    }
    if (key.ctrl && input === 's') return setSearch({ ...at, skip: Math.max(0, at.skip - 1) });
    if (key.escape || (key.ctrl && input === 'g')) {
      setSearch(null);
      return set(at.before);
    }
    if (key.return || key.tab || key.rightArrow || key.leftArrow || key.upArrow || key.downArrow) {
      setSearch(null);
      walk.current = HISTORY_START;
      return set(historyMatch(history, at.query, at.skip) ?? at.before);
    }
    if (key.backspace || key.delete)
      return setSearch({ ...at, query: backspace(at.query, at.query.length).value, skip: 0 });
    if (key.ctrl || key.meta) return;
    const text = promptText(input);
    if (text) searchFor(at, text);
  };

  // Set from a key that may open another box to the end of its read. What came with it may have been typed for that
  // box, which isn't there yet. After a command the text stays, but Enter would send a key meant for /connect to the
  // model, and save it. After ctrl+p nothing is for this box: the words to search for would be added to the draft.
  const leftOut = useRef<'enter' | 'all'>(undefined);
  /** Leaves `keys` out of the rest of this read, whose keys are all handled in one go. */
  const leaveOut = (keys: 'enter' | 'all') => {
    leftOut.current = keys;
    setImmediate(() => {
      leftOut.current = undefined;
    });
  };

  useKeyInput(
    eachKey((input, key) => {
      if (leftOut.current === 'all') return;
      if (leftOut.current === 'enter' && key.return && !key.shift && !key.meta) return;
      const searching = searchNow();
      if (searching) return searchKey(searching, input, key);
      const s = v.current;
      const c = cur.current;
      if (dictation.handleKey(input, key)) return;
      if (key.ctrl && input === 'p' && onFindAction) {
        leaveOut('all');
        return onFindAction();
      }
      if ((key.shift || key.meta) && (key.upArrow || key.downArrow)) return; // transcript scrolling (fullscreen)
      if (key.ctrl && (key.home || key.end)) return; // top / bottom of the transcript
      if (key.ctrl && input === 'r') {
        if (history.length) setSearch({ query: '', skip: 0, before: s });
        return;
      }

      const live = suggestionsFor(s, c);
      if (live?.items.length) {
        const at = selNow();
        if (key.tab && !key.shift) return accept(live, at);
        if (key.upArrow) return setSel((at - 1 + live.items.length) % live.items.length);
        if (key.downArrow) return setSel((at + 1) % live.items.length);
        if (key.escape) return setDismissed(true);
        // Enter on a "@" suggestion picks it; on a slash command it runs what's typed. A pick that would change
        // nothing (a folder typed out in full: `@src/`, which gets no trailing space) sends the message instead,
        // or Enter would reopen the same list for ever.
        if (
          key.return &&
          !key.shift &&
          !key.meta &&
          live.items[0].value.startsWith('@') &&
          !acceptsNothing(live, at, s)
        )
          return accept(live, at);
      }
      if (key.return) {
        if (key.shift || key.meta) return insert('\n');
        if (s[c - 1] === '\\') return set(s.slice(0, c - 1) + '\n' + s.slice(c), c);
        if (heldSinceBefore()) return;
        if (!s.trim()) return onEmpty?.();
        walk.current = HISTORY_START;
        set('', 0);
        const full = expandPastes(s, pastes.current);
        trimPastes(pastes.current);
        if (s.trimStart().startsWith('/')) leaveOut('enter');
        onSubmit(full, full === s ? undefined : s);
        return;
      }
      if (key.tab && !key.shift) {
        if (s.startsWith('/') && !s.includes(' ')) {
          const match = completions.find((cmd) => cmd.startsWith(s));
          if (match) set(match + ' ');
        }
        return;
      }
      if (key.backspace) {
        if (key.meta || (key.ctrl && input === 'w')) return deleteWordLeft();
        if (c === 0) return;
        // Backspace right after a paste chip removes the whole chip.
        const e = backspace(s, c);
        return set(e.value, e.cursor);
      }
      // Forward Delete (fn+delete, \x1b[3~): the grapheme after the cursor.
      if (key.delete) {
        if (c >= s.length) return;
        const e = deleteForward(s, c);
        return set(e.value, e.cursor);
      }
      // alt/option or ctrl with an arrow: a word at a time.
      if (key.leftArrow) return setCursorTo(key.meta || key.ctrl ? wordLeft(s, c) : cursorLeft(s, c));
      if (key.rightArrow) return setCursorTo(key.meta || key.ctrl ? wordRight(s, c) : cursorRight(s, c));
      if (key.home) return setCursorTo(lineStart(s, c));
      if (key.end) return setCursorTo(lineEnd(s, c));
      if (key.upArrow || key.downArrow) {
        const up = key.upArrow;
        const lines = s.slice(0, c).split('\n');
        const onFirst = lines.length === 1;
        const onLast = !s.slice(c).includes('\n');
        if (up && !onFirst) return setCursorTo(verticalMove(s, c, -1) ?? c);
        if (up && !s && recall) {
          const back = recall();
          if (back !== undefined) return comeBack(back);
        }
        if (!up && !onLast) return setCursorTo(verticalMove(s, c, 1) ?? c);
        const next = walkHistory(walk.current, history, s, up ? 'older' : 'newer');
        if (!next) return;
        walk.current = next.walk;
        return set(next.text);
      }
      if (key.ctrl) {
        switch (input) {
          case 'a':
            return setCursorTo(lineStart(s, c));
          case 'e':
            return setCursorTo(lineEnd(s, c));
          case 'u':
            return set(s.slice(c), 0);
          case 'k':
            return set(s.slice(0, c), c);
          case 'w':
            return deleteWordLeft();
          case 'j':
            return insert('\n');
          case 'g': {
            // The editor works on a file, where a key would be readable, also after a crash.
            if (mask) return setNote(NO_EDITOR);
            // Write the message in $EDITOR; paste chips are expanded so the editor shows the real text.
            const draft = expandPastes(s, pastes.current);
            void whileAway(() =>
              suspendTerminal(async () => {
                const edited = await withoutMouse(() => editInEditor(draft));
                if (edited !== undefined) set(promptText(edited));
              }),
            );
            return;
          }
          case 'v': {
            const path = pasteImage?.();
            if (path) insert(`${s && !/\s$/.test(s.slice(0, c)) ? ' ' : ''}${path} `);
            else setNote(NO_IMAGE);
            return;
          }
          case 'b':
            return setCursorTo(cursorLeft(s, c));
          case 'f':
            return setCursorTo(cursorRight(s, c));
        }
        return;
      }
      if (key.meta) {
        if (input === 'b') return setCursorTo(wordLeft(s, c));
        if (input === 'f') return setCursorTo(wordRight(s, c));
        return;
      }
      if (key.escape && escClears && s) {
        clearTimeout(escTimer.current);
        if (escArmedNow()) {
          setEscArmed(false);
          // ↑ recovers it. Saved expanded: a send eventually forgets old pastes, so a chip would come back as
          // its own placeholder text.
          const full = expandPastes(s, pastes.current);
          if (history.at(-1) !== full) history.push(full);
          walk.current = HISTORY_START;
          return set('', 0);
        }
        setEscArmed(true);
        escTimer.current = setTimeout(() => setEscArmed(false), 800);
        return;
      }
      if (key.escape || key.pageUp || key.pageDown) return;
      if (!heldSinceBefore({ typing: true })) insert(input);
    }),
    { isActive: active, onPaste },
  );

  function setCursorTo(n: number) {
    cur.current = Math.max(0, Math.min(n, v.current.length));
    setCursor(cur.current);
  }
  function deleteWordLeft() {
    const s = v.current;
    const c = cur.current;
    const to = wordLeft(s, c);
    set(s.slice(0, to) + s.slice(c), to);
  }

  // ── render ────────────────────────────────────────────────────────────────
  const cursorChar = (ch: string | undefined) => chalk.inverse(ch && ch !== '\n' ? ch : ' ');
  let rendered: string;
  // The plain text in front of the cursor (or of the match, while searching): what must stay in view.
  let lead = '';
  const promptWidth = displayWidth(prompt) + 1;
  const textWidth = width - PANEL_EDGE - promptWidth;
  if (!value) {
    // The hint is not worth scrolling for: where it doesn't fit it is cut.
    const hint = textRows([placeholder], textWidth) > maxLines ? truncateEnd(placeholder, textWidth) : placeholder;
    rendered = active ? cursorChar(hint[0]) + chalk.hex(theme.faint)(hint.slice(1)) : chalk.hex(theme.faint)(hint);
  } else if (mask) {
    lead = '•'.repeat(graphemes(value).length);
    rendered = lead + (active ? cursorChar(undefined) : '');
  } else {
    // Tabs show as spaces to the next tab stop; the text sent keeps them.
    const { before, at, after } = inputDisplay(value, cursor);
    lead = before;
    rendered = active ? before + chalk.inverse(at) + after : expandTabs(controlsWrittenOut(value));
    if (value.startsWith('/')) rendered = rendered.replace(/^(\/\S*)/, (m) => chalk.hex(theme.accent)(m));
    rendered = rendered.replace(PASTE_CHIP, (m) => chalk.hex(theme.accent2)(m));
  }
  if (search) {
    const [before, typed, after] = foundParts(controlsWrittenOut(found ?? ''), search.query);
    lead = typed ? before : '';
    rendered = found
      ? before + chalk.bold.hex(theme.accent)(typed) + after
      : chalk.hex(theme.faint)(search.query ? 'no match' : '');
  }
  const view = inputView(rendered, lead, { width: textWidth, max: maxLines, top: textTop.current });
  textTop.current = view.top;
  // In the box's last row, so that a note adds none and pushes nothing off a short screen.
  const under = note || (view.below ? `  ↓ ${view.below} more` : '');
  const count = comp?.items.length ?? 0;
  const selShown = Math.min(sel, Math.max(0, count - 1));
  const listRows = Math.max(1, Math.min(SUGGESTION_ROWS, maxRows - view.rows.length - TEXT_EDGE - SUGGESTION_EDGE));
  listTop.current = listWindow(listTop.current, selShown, count, listRows);
  const visible = comp?.items.slice(listTop.current, listTop.current + listRows) ?? [];
  const hiddenAbove = listTop.current;
  const hiddenBelow = count - listTop.current - visible.length;
  const shell = shellPrefix && value.startsWith('!');
  const promptColor = shell ? riskColor.exec : theme.accent;

  return (
    <Box flexDirection="column">
      <Box
        backgroundColor={theme.panel}
        paddingX={1}
        paddingTop={view.above ? 0 : 1}
        paddingBottom={under ? 0 : 1}
        flexDirection="column"
        borderStyle="bold"
        borderTop={false}
        borderRight={false}
        borderBottom={false}
        borderLeftColor={borderColor ?? (shell ? riskColor.exec : active ? theme.accent : theme.border)}
      >
        {view.above ? <Text color={theme.faint}>{`  ↑ ${view.above} more`}</Text> : null}
        {view.rows.map((l, i) => (
          <Box key={i}>
            <Text color={promptColor}>{(view.top + i === 0 ? prompt : '').padEnd(promptWidth)}</Text>
            <Text>{l}</Text>
          </Box>
        ))}
        {under ? (
          <Text color={theme.faint} wrap="truncate-end">
            {under}
          </Text>
        ) : null}
      </Box>
      {dictation.line ? (
        <Box paddingLeft={2}>
          <Text wrap="truncate-end" color={dictation.state.kind === 'recording' ? theme.err : theme.accent}>
            {dictation.state.kind === 'transcribing' ? `${spinner(spin)} ` : ''}
            {dictation.line}
          </Text>
        </Box>
      ) : null}
      {dictation.notice ? (
        <Box paddingLeft={2}>
          <Text color={theme.warn}>{dictation.notice}</Text>
        </Box>
      ) : null}
      {escArmed && value ? (
        <Box paddingLeft={2}>
          <Text color={theme.faint}>esc again to clear</Text>
        </Box>
      ) : null}
      {search ? (
        <Box paddingLeft={2}>
          <Text wrap="truncate-end">
            <Text color={theme.accent}>search history: </Text>
            <Text color={theme.cream}>{search.query}</Text>
            <Text inverse> </Text>
            <Text color={theme.faint}>{'  '}ctrl+r older · enter to use · esc to cancel</Text>
          </Text>
        </Box>
      ) : null}
      {shell ? (
        <Box paddingLeft={2}>
          <Text color={theme.faint}>shell mode: runs the command and adds its output to the conversation</Text>
        </Box>
      ) : null}
      {comp?.items.length ? (
        <Box flexDirection="column" paddingLeft={2}>
          {hiddenAbove ? <Text color={theme.faint}>{`  ↑ ${hiddenAbove} more`}</Text> : null}
          {visible.map((it, i) => {
            const on = listTop.current + i === selShown;
            return (
              <Text key={it.label} wrap="truncate-end">
                <Text color={on ? theme.accent : theme.faint}>{on ? '❯ ' : '  '}</Text>
                <Text color={on ? theme.cream : theme.accent}>{displayText(it.label).padEnd(it.hint ? 14 : 0)}</Text>
                {it.hint ? <Text color={theme.faint}>{displayText(it.hint)}</Text> : null}
              </Text>
            );
          })}
          {hiddenBelow ? <Text color={theme.faint}>{`  ↓ ${hiddenBelow} more`}</Text> : null}
          <Text color={theme.faint}>{'  '}tab to complete · ↑↓ to choose · esc to hide</Text>
        </Box>
      ) : null}
    </Box>
  );
}
