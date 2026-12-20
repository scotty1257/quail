/**
 * Code fences in the message box: where the ``` blocks in what the owner is typing start and end, so the composer can
 * draw them as code, make Enter and Tab act like an editor's inside one, and fence a pasted snippet. Pure, so the
 * tests read it without a browser. A fence follows CommonMark, as the transcript's markdown reads the message once it
 * is sent: up to three spaces, then three or more backticks; an opener may name a language, and only a bare run of
 * backticks at least as long as the opener's closes the block.
 */

/**
 * A run of the box's text: prose, or code. Code is a fence line (`fence`, which the copy dims) or a block's body, in
 * the opener's language when it names one.
 */
export interface TextSegment {
  text: string;
  code: boolean;
  lang?: string;
  fence?: true;
}

/** An opening fence line: its backticks and the info string after them, which names the language. */
const OPENER = /^ {0,3}(`{3,})([^`]*)$/;

/** A closing fence line: backticks and nothing after them but spaces. */
const CLOSER = /^ {0,3}(`{3,})[ \t]*$/;

/** Two spaces: the step Tab indents and Shift+Tab outdents by in a block. */
const INDENT = '  ';

/** The text's lines, each with its newline, so they join back to exactly the text. */
const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

/** The line without its newline. */
const bare = (line: string) => (line.endsWith('\n') ? line.slice(0, -1) : line);

/** The opener a line is, as its backtick count and language, or undefined when it is no opener. */
function opener(line: string): { ticks: number; lang?: string } | undefined {
  const match = OPENER.exec(bare(line));
  if (!match) return undefined;
  const lang = match[2].trim().split(/\s/)[0];
  return lang ? { ticks: match[1].length, lang } : { ticks: match[1].length };
}

/** Whether a line closes a block opened with `ticks` backticks. */
function closes(line: string, ticks: number): boolean {
  const match = CLOSER.exec(bare(line));
  return match !== null && match[1].length >= ticks;
}

/** One line read with the fence state before it: its role, and the block open after it (undefined when none). */
interface ReadLine {
  line: string;
  role: 'prose' | 'opener' | 'body' | 'closer';
  open?: { ticks: number; lang?: string };
}

/** Every line of the text with its role in the fences, in order. */
function readLines(text: string): ReadLine[] {
  let open: { ticks: number; lang?: string } | undefined;
  return linesOf(text).map((line) => {
    if (open) {
      if (closes(line, open.ticks)) {
        open = undefined;
        return { line, role: 'closer' };
      }
      return { line, role: 'body', open };
    }
    open = opener(line);
    return open ? { line, role: 'opener', open } : { line, role: 'prose' };
  });
}

/**
 * The text cut into prose and code runs whose texts concatenate to exactly `text`. Each fence line (with its newline)
 * is a code run of its own, marked `fence`, with no language; the body between two fences is one code run in the
 * opener's language. A block left open runs to the end of the text.
 */
export function codeSegments(text: string): TextSegment[] {
  const out: TextSegment[] = [];
  let run: TextSegment | undefined;
  const flush = () => {
    if (run?.text) out.push(run);
    run = undefined;
  };
  for (const { line, role, open } of readLines(text)) {
    if (role === 'opener' || role === 'closer') {
      flush();
      out.push({ text: line, code: true, fence: true });
      continue;
    }
    const code = role === 'body';
    if (!run || run.code !== code) {
      flush();
      run = code && open?.lang ? { text: '', code, lang: open.lang } : { text: '', code };
    }
    run.text += line;
  }
  flush();
  return out;
}

/** Whether the text holds a fence line, which turns the whole box to the code face. */
export function hasFence(text: string): boolean {
  return linesOf(text).some((line) => opener(line) !== undefined);
}

/**
 * Whether the caret is inside an open block, where Enter adds a line and Tab indents: on a body line, at the end of
 * the opening fence line (so the Enter after typing ```ts starts the body), or on the closing line before its end.
 * At the end of the closing line the block is closed, so Enter sends again.
 */
export function insideFence(text: string, caret: number): boolean {
  let start = 0;
  for (const { line, role } of readLines(text)) {
    const end = start + bare(line).length;
    if (caret <= end) {
      if (role === 'body') return true;
      // On a fence line, only its end decides: after an opener the body is next, after a closer the block is done.
      // Elsewhere on a closer the caret is still in the block, where Enter pushes the fence down a line.
      if (role === 'closer') return caret < end;
      return role === 'opener' && caret === end;
    }
    start += line.length;
  }
  // The caret is on an empty last line, after a final newline: inside when that newline left a block open.
  return readLines(`${text}x`).at(-1)?.role === 'body';
}

/**
 * Whether a paste reads as code: at least three lines, and at least half of the non-blank ones indented or ending in
 * `{`, `}`, `;`, `(`, `)` or `,`. A stack trace passes, which is fine; a paragraph or a bulleted list does not.
 */
export function looksLikeCode(text: string): boolean {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines.length < 3) return false;
  const filled = lines.filter((l) => l.trim() !== '');
  const codeish = filled.filter((l) => /^[ \t]/.test(l) || /[{};(),]$/.test(l.trimEnd()));
  return codeish.length * 2 >= filled.length;
}

/**
 * What a paste of `pasted` over `caret`..`end` should put in the box instead: the paste in a fence of its own, on
 * lines of its own (a newline before it when the caret is mid-line, one after it when words follow), or undefined to
 * let it paste as it is: inside a block, when the paste holds a fence already, or when it does not look like code.
 * One trailing newline of the paste is dropped, so the block has no empty last line.
 */
export function fencedPaste(value: string, caret: number, pasted: string, end = caret): string | undefined {
  if (insideFence(value, caret) || pasted.includes('```') || !looksLikeCode(pasted)) return undefined;
  const lead = caret > 0 && value[caret - 1] !== '\n' ? '\n' : '';
  const trail = end < value.length && value[end] !== '\n' ? '\n' : '';
  return `${lead}\`\`\`\n${pasted.replace(/\r?\n$/, '')}\n\`\`\`${trail}`;
}

/** The box after Tab or Shift+Tab in a block, with the selection to put back: a caret is a selection of nothing. */
export interface Indented {
  value: string;
  start: number;
  end: number;
}

/**
 * Where each line a selection touches starts: every line from the one `start` is on to the one `end` is on, except
 * a last line the selection only reaches the start of (a drag down to the start of a line leaves that line alone).
 */
function touchedLineStarts(value: string, start: number, end: number): number[] {
  const last = end > start && value[end - 1] === '\n' ? end - 1 : end;
  const starts = [value.lastIndexOf('\n', start - 1) + 1];
  for (let at = value.indexOf('\n', starts[0]); at !== -1 && at < last; at = value.indexOf('\n', at + 1)) {
    starts.push(at + 1);
  }
  return starts;
}

/**
 * The box after Tab in a block. A caret gets two spaces where it is; a selection, in one line or over several, gets
 * two spaces at the start of every line it touches and stays on the same words, so Tab again indents them again.
 */
export function indentAt(value: string, start: number, end: number): Indented {
  if (start === end) {
    const caret = start + INDENT.length;
    return { value: value.slice(0, start) + INDENT + value.slice(end), start: caret, end: caret };
  }
  const lines = touchedLineStarts(value, start, end);
  let out = value;
  for (const at of [...lines].reverse()) out = out.slice(0, at) + INDENT + out.slice(at);
  // A position moves with the indents put in before it; one at a line's very start stays, keeping the indent in.
  const moved = (p: number) => p + INDENT.length * lines.filter((at) => at < p).length;
  return { value: out, start: moved(start), end: moved(end) };
}

/**
 * The box after Shift+Tab in a block: up to two leading spaces taken from every line the caret or selection
 * touches, and the selection moved back with them, never before its line's start. When there is nothing to take,
 * the selection stays as it was.
 */
export function outdentAt(value: string, start: number, end: number): Indented {
  const cuts = touchedLineStarts(value, start, end).map((at) => ({
    at,
    length: /^ {0,2}/.exec(value.slice(at))?.[0].length ?? 0,
  }));
  let out = value;
  for (const cut of [...cuts].reverse()) out = out.slice(0, cut.at) + out.slice(cut.at + cut.length);
  const moved = (p: number) => cuts.reduce((q, cut) => q - Math.min(cut.length, Math.max(0, p - cut.at)), p);
  return { value: out, start: moved(start), end: moved(end) };
}

/**
 * The one range of `before` to replace, and the text to put there, that makes `after`: the composer hands it to the
 * browser's own insertText, so Tab, Shift+Tab and a fenced paste can be undone with Command+Z like typing. Setting the
 * field's value from script would leave the undo history behind.
 */
export function editBetween(before: string, after: string): { start: number; end: number; insert: string } {
  const most = Math.min(before.length, after.length);
  let start = 0;
  while (start < most && before[start] === after[start]) start += 1;
  let tail = 0;
  while (tail < most - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  return { start, end: before.length - tail, insert: after.slice(start, after.length - tail) };
}
