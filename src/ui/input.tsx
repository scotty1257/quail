import { Box, Text, useInput, usePaste } from 'ink';
import chalk from 'chalk';
import { useRef, useState } from 'react';
import { theme } from './theme';

export interface InputProps {
  onSubmit: (value: string) => void;
  active: boolean;
  placeholder?: string;
  history?: string[];
  /** Tab-completion candidates for a leading slash command. */
  completions?: string[];
  onChange?: (value: string) => void;
  prompt?: string;
  borderColor?: string;
}

const isWordChar = (ch: string) => /[\p{L}\p{N}_]/u.test(ch);

export function TextInput({ onSubmit, active, placeholder = '', history = [], completions = [], onChange, prompt = '›', borderColor }: InputProps) {
  const [value, setValueRaw] = useState('');
  const [cursor, setCursor] = useState(0);
  const histIdx = useRef<number>(-1);
  const draft = useRef('');
  // Mirror state in refs so rapid key events never read a stale value.
  const v = useRef('');
  const cur = useRef(0);

  const set = (next: string, nextCursor = next.length) => {
    v.current = next;
    cur.current = Math.max(0, Math.min(nextCursor, next.length));
    setValueRaw(next);
    setCursor(cur.current);
    onChange?.(next);
  };

  const insert = (text: string) => {
    const s = v.current;
    const c = cur.current;
    set(s.slice(0, c) + text + s.slice(c), c + text.length);
  };

  usePaste(
    (text) => {
      insert(text.replace(/\r\n?/g, '\n'));
    },
    { isActive: active },
  );

  useInput(
    (input, key) => {
      const s = v.current;
      const c = cur.current;

      if (key.return) {
        if (key.shift || key.meta) return insert('\n');
        if (s[c - 1] === '\\') return set(s.slice(0, c - 1) + '\n' + s.slice(c), c);
        if (!s.trim()) return;
        histIdx.current = -1;
        set('', 0);
        onSubmit(s);
        return;
      }
      if (key.tab && !key.shift) {
        if (s.startsWith('/') && !s.includes(' ')) {
          const match = completions.find((cmd) => cmd.startsWith(s));
          if (match) set(match + ' ');
        }
        return;
      }
      if (key.backspace || key.delete) {
        if (key.meta || (key.ctrl && input === 'w')) return deleteWordLeft();
        if (c === 0) return;
        return set(s.slice(0, c - 1) + s.slice(c), c - 1);
      }
      if (key.leftArrow) return key.meta ? setCursorTo(wordLeft(s, c)) : setCursorTo(c - 1);
      if (key.rightArrow) return key.meta ? setCursorTo(wordRight(s, c)) : setCursorTo(c + 1);
      if (key.home) return setCursorTo(lineStart(s, c));
      if (key.end) return setCursorTo(lineEnd(s, c));
      if (key.upArrow || key.downArrow) {
        const up = key.upArrow;
        const lines = s.slice(0, c).split('\n');
        const onFirst = lines.length === 1;
        const onLast = !s.slice(c).includes('\n');
        if (up && !onFirst) return moveVertical(-1);
        if (!up && !onLast) return moveVertical(1);
        if (!history.length) return;
        if (histIdx.current === -1) draft.current = s;
        const next = up ? Math.min(histIdx.current + 1, history.length - 1) : histIdx.current - 1;
        histIdx.current = next;
        return set(next === -1 ? draft.current : history[history.length - 1 - next]);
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
          case 'b':
            return setCursorTo(c - 1);
          case 'f':
            return setCursorTo(c + 1);
        }
        return;
      }
      if (key.meta) {
        if (input === 'b') return setCursorTo(wordLeft(s, c));
        if (input === 'f') return setCursorTo(wordRight(s, c));
        return;
      }
      if (key.escape || key.pageUp || key.pageDown) return;
      if (input) insert(input.replace(/\r\n?/g, '\n'));
    },
    { isActive: active },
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
  function moveVertical(dir: -1 | 1) {
    const s = v.current;
    const c = cur.current;
    const start = lineStart(s, c);
    const col = c - start;
    if (dir === -1) {
      const prevEnd = start - 1;
      const prevStart = lineStart(s, prevEnd);
      setCursorTo(Math.min(prevStart + col, prevEnd));
    } else {
      const nextStart = lineEnd(s, c) + 1;
      setCursorTo(Math.min(nextStart + col, lineEnd(s, nextStart)));
    }
  }

  // ── render ────────────────────────────────────────────────────────────────
  const cursorChar = (ch: string | undefined) => chalk.inverse(ch && ch !== '\n' ? ch : ' ');
  let rendered: string;
  if (!value) {
    rendered = active ? cursorChar(placeholder[0]) + chalk.hex(theme.faint)(placeholder.slice(1)) : chalk.hex(theme.faint)(placeholder);
  } else {
    const before = value.slice(0, cursor);
    const at = value[cursor];
    const after = value.slice(cursor + (at && at !== '\n' ? 1 : 0));
    rendered = active ? before + cursorChar(at) + after : value;
    if (value.startsWith('/')) rendered = rendered.replace(/^(\/\S*)/, (m) => chalk.hex(theme.accent)(m));
  }
  const lines = rendered.split('\n');

  return (
    <Box borderStyle="round" borderColor={borderColor ?? (active ? theme.accent : theme.border)} paddingX={1} flexDirection="column">
      {lines.map((l, i) => (
        <Box key={i}>
          <Text color={theme.accent}>{i === 0 ? `${prompt} ` : '  '}</Text>
          <Text>{l}</Text>
        </Box>
      ))}
    </Box>
  );
}

function lineStart(s: string, c: number) {
  return s.lastIndexOf('\n', c - 1) + 1;
}
function lineEnd(s: string, c: number) {
  const i = s.indexOf('\n', c);
  return i === -1 ? s.length : i;
}
function wordLeft(s: string, c: number) {
  let i = c;
  while (i > 0 && !isWordChar(s[i - 1])) i--;
  while (i > 0 && isWordChar(s[i - 1])) i--;
  return i;
}
function wordRight(s: string, c: number) {
  let i = c;
  while (i < s.length && !isWordChar(s[i])) i++;
  while (i < s.length && isWordChar(s[i])) i++;
  return i;
}
