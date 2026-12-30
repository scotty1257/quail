import { CodeReader } from './markdown';
import { nextNonSpace } from './nearjson';

export const THINK_OPEN = '<think>';
/** On its own, it is what a template that opened `<think>` in the prompt leaves in the reply. */
export const THINK_CLOSE = '</think>';

/** How much of the text after a `</think>` says what the tag is, so that nothing waits long for it. */
const LOOK_AHEAD = 200;

/** The text before a `</think>`, read a piece at a time: every one in a long reply asks about it. */
export class TextBefore {
  readonly code = new CodeReader();
  private lineHasOpen = false;
  /** What follows a `<think>` at the start of this line, and whether one stood alone at the start of an earlier line. */
  private afterOpen: string | undefined;
  private hasOpenAbove = false;

  /**
   * Whether the text shows a `<think>` that a `</think>` here belongs to: on the line, or at the start of an earlier
   * one. There, one followed by a word is a word itself ("<think> tags are …").
   */
  get showsOpen(): boolean {
    return this.lineHasOpen || this.hasOpenAbove;
  }

  read(piece: string): void {
    for (const part of piece.split(/(?=<think>|\n)/)) {
      if (part.startsWith('\n')) {
        if (this.afterOpen !== undefined && !/^[ \t]+\S/.test(this.afterOpen)) this.hasOpenAbove = true;
        this.afterOpen = undefined;
        this.lineHasOpen = false;
      }
      const opens = part.startsWith(THINK_OPEN);
      if (opens) this.lineHasOpen = true;
      if (opens && !this.code.lineHasText) this.afterOpen = part.slice(THINK_OPEN.length);
      else if (this.afterOpen !== undefined) this.afterOpen = (this.afterOpen + part).slice(0, LOOK_AHEAD);
      this.code.read(part);
    }
  }
}

/**
 * Whether an orphan `</think>` between `before` and `after` ends reasoning the template opened in the prompt, rather
 * than being a word of the answer; undefined until enough of `after` has come to tell. `ended` says no more will come.
 * What is decided never depends on how much more of `after` there is, so that a reply reads the same however its
 * stream is cut.
 *
 * Reasoning ends on a line of its own or right after its last sentence. An answer about the tag shows it in code, in
 * quotes, after the `<think>` it belongs to, or as a word of a sentence or a list.
 *
 * In an open code block it is only a "yes" if the block never ends (see blockGoesOn).
 */
export function endsReasoning(before: TextBefore, after: string, ended: boolean): boolean | undefined {
  const isShown = isShownTag(before, after, ended);
  if (isShown !== false) return isShown === undefined ? undefined : false;
  const next = after.slice(0, LOOK_AHEAD);
  if (!/\S/.test(next) && !ended && after.length < LOOK_AHEAD) return;
  if (/^[,.;:!?)\]}|]/.test(next)) return false;

  const { lineHasText, lineEnd, lineBefore } = before.code;
  const gap = /^\s*/.exec(next)![0];
  const lineBreaks = gap.split('\n').length - 1;
  const goesOnLower = isLowerCase(next[gap.length]);
  if (gap && !lineBreaks && goesOnLower) return false;
  if (lineHasText && /[ \t]$/.test(lineEnd)) return endsSentence(lineEnd);
  const said = lineHasText ? lineEnd : lineBefore;
  return !(lineBreaks === 1 && goesOnLower && said.trim() && !endsSentence(said));
}

/** Whether a `</think>` is only shown: after the `<think>` it belongs to, in inline or indented code, or in quotes. */
function isShownTag(before: TextBefore, after: string, ended: boolean): boolean | undefined {
  if (before.showsOpen) return true;
  const { inInlineCode, lineEnd } = before.code;
  const next = after.slice(0, LOOK_AHEAD);
  if (inInlineCode) {
    // Inline code that the line never closes is a stray backtick.
    const [rest] = next.split('\n', 1);
    if (/`|<\/code>/i.test(rest)) return true;
    if (rest === next && !ended && after.length < LOOK_AHEAD) return;
  }
  if (/^(?: {4,}|\t)\s*$/.test(lineEnd)) return true;
  // An opening mark: `("</think>` or `**</think>`, and not the closing one of `He said "no"</think>`.
  if (/(?:^|[\s([{=:,|])["'“‘«*_]+$|[([{“‘«]$/.test(lineEnd)) return true;
  const quote = /["']$/.exec(lineEnd)?.[0];
  return !!quote && next.startsWith(quote) && lineEnd.split(quote).length % 2 === 0;
}

/** Whether the text ends with the end of a sentence; the number of a list item ("2. ") is none. */
const endsSentence = (text: string) =>
  /[.!?…][)\]"'”’»*_`]*\s*$/.test(text) && !/^\s*(?:\d+|[a-z])[.)]\s*$/i.test(text);

const isLowerCase = (c: string | undefined) => c !== undefined && c !== c.toUpperCase();

/**
 * Whether the code block that a `</think>` stands in goes on to the end of the reply, `after` being what follows the
 * tag. An answer that shows the tag ends its block, so an odd number of fences follows, the first without a label.
 * After reasoning that broke off in a block, the fences are the answer's own, in pairs.
 */
export function blockGoesOn(fence: string, after: string): boolean {
  let fences = 0;
  for (const [, run, label] of after.matchAll(/\n[ \t]*(`{3,}|~{3,})([^\n]*)/g)) {
    if (!run.startsWith(fence) || label.includes('`')) continue;
    if (!fences && label.trim()) return true;
    fences++;
  }
  return fences % 2 === 0;
}

/** A part of a text. */
export interface Span {
  start: number;
  end: number;
}

/**
 * Where the last `</think>` starts that may end reasoning, or -1: any that isn't clearly shown, since a call the model
 * only thought of must not run. `skip` are the parts of the text to pass over, in order: a call's own arguments can
 * hold the tag.
 */
export function lastPossibleClose(text: string, skip: readonly Span[]): number {
  const before = new TextBefore();
  let last = -1;
  /** The last tag in the code block that is open, which is shown if the block ends. */
  let inBlock = -1;
  let read = 0;
  let skipped = 0;
  for (const { index } of text.matchAll(/<\/think>/g)) {
    while (skip[skipped]?.end <= index) skipped++;
    if (skip[skipped]?.start <= index) continue;
    before.read(text.slice(read, index));
    read = index;
    if (isShownTag(before, text.slice(index + THINK_CLOSE.length), true)) continue;
    if (before.code.open.fence) inBlock = index;
    else last = index;
  }
  if (inBlock > last) {
    before.read(text.slice(read));
    if (before.code.open.fence) return inBlock;
  }
  return last;
}

/**
 * The parts of a reply that its own tags say are reasoning, in order: from a `<think>` that starts a line to the next
 * `</think>`, as a model writes that thinks again after its first words. When reasoning was found before (`isSecond`),
 * also all up to a `</think>` on a line of its own: a small model may close twice. One that nothing follows is a slip
 * after the answer, and one in a code block counts if the block never ends. `skip` is as for lastPossibleClose.
 */
export function taggedReasoning(text: string, skip: readonly Span[], isSecond: boolean): Span[] {
  const found: Span[] = [];
  const code = new CodeReader();
  let inBlock: { at: number; fence: string } | undefined;
  let open = -1;
  let read = 0;
  let skipped = 0;
  for (const { 0: tag, index } of text.matchAll(/<\/?think>/g)) {
    while (skip[skipped]?.end <= index) skipped++;
    if (skip[skipped]?.start <= index) continue;
    code.read(text.slice(read, index));
    read = index;
    if (code.inInlineCode) continue;
    if (tag === THINK_OPEN) {
      if (open < 0 && !code.lineHasText) open = index;
      continue;
    }
    if (open >= 0) found.push({ start: open, end: index });
    else if (isSecond && !code.lineHasText && goesOnBelow(text, index + tag.length)) {
      const { fence } = code.open;
      if (fence) inBlock = { at: index, fence };
      else found.splice(0, found.length, { start: 0, end: index });
    }
    open = -1;
  }
  if (!inBlock || !blockGoesOn(inBlock.fence, text.slice(inBlock.at + THINK_CLOSE.length))) return found;
  const { at } = inBlock;
  return [{ start: 0, end: at }, ...found.filter(({ start }) => start > at)];
}

/**
 * A reply whose reasoning was found apart from it, split at the last `</think>` that ends more of it: a small model may
 * go on with drafts and close twice. `thinking` is what stands before that tag. As the first tag was found, this one is
 * likelier to be the answer's own, so it has to stand on a line of its own, and not after a colon ("The tag is:"). One
 * that nothing follows is a slip after the answer, and only the tag goes.
 */
export function splitSecondReasoning(text: string): { thinking: string; answer: string } {
  const before = new TextBefore();
  const closes: number[] = [];
  let inBlock: { at: number; fence: string } | undefined;
  let read = 0;
  for (const { index } of text.matchAll(/<\/think>/g)) {
    before.read(text.slice(read, index));
    read = index;
    const { code } = before;
    if (code.lineHasText || /:\s*$/.test(text.slice(Math.max(0, index - LOOK_AHEAD), index))) continue;
    const after = text.slice(index + THINK_CLOSE.length, index + THINK_CLOSE.length + LOOK_AHEAD);
    if (!/^[ \t\r]*(?:\n|$)/.test(after) || !endsReasoning(before, after, true)) continue;
    const { fence } = code.open;
    if (fence) inBlock = { at: index, fence };
    else closes.push(index);
  }
  if (inBlock && inBlock.at > (closes.at(-1) ?? -1)) {
    const after = text.slice(inBlock.at + THINK_CLOSE.length);
    if (blockGoesOn(inBlock.fence, after)) closes.push(inBlock.at);
  }
  if (!closes.length) return { thinking: '', answer: text };

  let end = text.length;
  let close = closes.pop();
  while (close !== undefined && !text.slice(close + THINK_CLOSE.length, end).trim()) {
    end = close;
    close = closes.pop();
  }
  if (close === undefined) return { thinking: '', answer: text.slice(0, end).trim() };
  return { thinking: text.slice(0, close).trim(), answer: text.slice(close + THINK_CLOSE.length, end).trim() };
}

/** Tells of places in a text, asked for in order, which of the `spans` each one is in. */
export function finder(spans: readonly Span[]): (at: number) => Span | undefined {
  let passed = 0;
  return (at) => {
    while (spans[passed]?.end <= at) passed++;
    return spans[passed]?.start <= at ? spans[passed] : undefined;
  };
}

/** Whether nothing else is on the line from `at` on, and more text comes below it. */
function goesOnBelow(text: string, at: number): boolean {
  const next = nextNonSpace(text, at);
  return next < text.length && text.slice(at, next).includes('\n');
}
