import { MAX_FRAME_BYTES } from './version';

/** What the splitter yields: a complete line of text, or a line that was too large and was dropped. */
export type SplitResult = { line: string } | { error: 'tooLarge' };

const NEWLINE = 0x0a;

/**
 * Turns byte chunks from a pipe into whole lines. Splitting happens on bytes and each line is decoded only once it is
 * complete, so a UTF-8 codepoint cut by a chunk boundary is reassembled rather than turned into U+FFFD.
 *
 * A line longer than MAX_FRAME_BYTES yields one `tooLarge` as soon as the limit is passed, and the rest of that line
 * is discarded without being buffered, so a runaway writer can't grow memory without bound.
 */
export class LineSplitter {
  private readonly decoder = new TextDecoder('utf-8', { fatal: false });
  private pending = new Uint8Array(0);
  private discarding = false;

  /** Feed the next chunk from the pipe; returns the lines it completed, in order. */
  push(chunk: Uint8Array): SplitResult[] {
    const out: SplitResult[] = [];
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, start);
      const stop = newline === -1 ? chunk.length : newline;
      this.append(chunk.subarray(start, stop), out);
      if (newline === -1) return out;
      this.finishLine(out);
      start = newline + 1;
    }
  }

  /** Call once the pipe closes: a last line without a newline still counts. */
  end(): SplitResult[] {
    const out: SplitResult[] = [];
    this.finishLine(out);
    return out;
  }

  private append(bytes: Uint8Array, out: SplitResult[]): void {
    if (this.discarding) return;
    if (this.pending.length + bytes.length > MAX_FRAME_BYTES) {
      this.pending = new Uint8Array(0);
      this.discarding = true;
      out.push({ error: 'tooLarge' });
      return;
    }
    const joined = new Uint8Array(this.pending.length + bytes.length);
    joined.set(this.pending);
    joined.set(bytes, this.pending.length);
    this.pending = joined;
  }

  private finishLine(out: SplitResult[]): void {
    if (this.discarding) {
      this.discarding = false;
      return;
    }
    const line = this.takeLine();
    if (line !== undefined) out.push({ line });
  }

  /** The buffered bytes as text, minus a trailing carriage return; undefined for an empty line. */
  private takeLine(): string | undefined {
    const bytes = this.pending;
    this.pending = new Uint8Array(0);
    const text = this.decoder.decode(bytes);
    const line = text.endsWith('\r') ? text.slice(0, -1) : text;
    return line === '' ? undefined : line;
  }
}
