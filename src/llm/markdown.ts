/** What the end of a reply's text stands in, so that a tag or a call it only shows is told from a real one. */

/** A code block: its fence, of three or more backticks or tildes, and its label. Both are empty for none. */
interface CodeBlock {
  fence: string;
  label: string;
}

const NO_BLOCK: CodeBlock = { fence: '', label: '' };
/** How much of a line's end is kept for `<code>`, of a label and of a fence: a line can be as long as the reply. */
const KEPT = 200;

/**
 * Reads a reply from its start, a piece at a time, and knows what the text so far ends in. Each piece is gone over
 * once, so a long reply can be asked at every call and tag in it.
 *
 * A code block ends at a fence of its own kind and at least its own length, so one that shows Markdown can hold others.
 */
export class CodeReader {
  /** The code block open where the line starts. */
  private block = NO_BLOCK;
  /** The line's opening run of backticks or tildes, and what follows it; undefined until something does. */
  private run = '';
  private label: string | undefined;
  private labelHasTick = false;
  /** The backticks the line ends in, and how many runs of one or two it has before them. */
  private ticks = 0;
  private marks = 0;
  /** Whether the line has anything but blanks. */
  lineHasText = false;
  /** The end of the line, and of the line before it. */
  lineEnd = '';
  lineBefore = '';

  read(piece: string): void {
    for (const c of piece)
      if (c === '\n') this.startLine();
      else this.readInLine(c);
    const line = piece.lastIndexOf('\n') + 1;
    if (line) {
      const above = piece.slice(0, line - 1);
      const start = above.lastIndexOf('\n') + 1;
      this.lineBefore = ((start ? '' : this.lineEnd) + above.slice(start)).slice(-KEPT);
    }
    this.lineEnd = ((line ? '' : this.lineEnd) + piece.slice(line)).slice(-KEPT);
  }

  /** The code block still open here. */
  get open(): CodeBlock {
    if (this.run.length < 3) return this.block;
    const label = (this.label ?? '').trim();
    if (!this.block.fence) return this.labelHasTick ? NO_BLOCK : { fence: this.run, label };
    return !label && this.run.startsWith(this.block.fence) ? NO_BLOCK : this.block;
  }

  /** Whether inline code is still open here: a run of one or two backticks, or `<code>`, with no other in the line. */
  get inInlineCode(): boolean {
    const marks = this.marks + (isMark(this.ticks) ? 1 : 0);
    return marks % 2 === 1 || /<code\b[^>]*>\s*$/i.test(this.lineEnd);
  }

  private startLine(): void {
    this.block = this.open;
    this.run = '';
    this.label = undefined;
    this.labelHasTick = false;
    this.ticks = 0;
    this.marks = 0;
    this.lineHasText = false;
  }

  private readInLine(c: string): void {
    if (c === '`') this.ticks++;
    else if (this.ticks) {
      if (isMark(this.ticks)) this.marks++;
      this.ticks = 0;
    }
    const isSpace = c === ' ' || c === '\t' || !/\S/.test(c);
    if (!isSpace) this.lineHasText = true;
    if (this.label !== undefined) {
      if (c === '`') this.labelHasTick = true;
      if (this.label.length < KEPT && (this.label || !isSpace)) this.label += c;
    } else if (this.run ? c === this.run[0] : c === '`' || c === '~') {
      if (this.run.length < KEPT) this.run += c;
    } else if (this.run || (c !== ' ' && c !== '\t')) {
      this.label = isSpace ? '' : c;
      this.labelHasTick = c === '`';
    }
  }
}

/** Whether a run of so many backticks opens or closes inline code. */
const isMark = (ticks: number) => ticks === 1 || ticks === 2;
