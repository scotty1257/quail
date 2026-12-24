/**
 * What was sent and hasn't started: follow-ups typed while quail is busy, and a message that is still being readied,
 * which can wait for the model's server (an image). Each has its place from the moment it is sent, and keeps everything
 * it was typed with (images, and a custom command's model and think setting), so it runs the same as it would have run
 * at once. The queue drains one item each time quail goes idle: after a turn, a `/compact` or a `!cmd`.
 */
export interface Followup {
  /** What is sent to the model, or the shell command for a `!cmd`. */
  text: string;
  /** What the transcript shows, when it differs from `text`. */
  display?: string;
  /** What was in the input box, so ↑ can take it back to edit. */
  typed?: string;
  images?: string[];
  /** The owner's own words in the message (StoredMessage.ownWords). */
  ownWords?: string;
  /** The slash command that wrote `text`: a search for it is planned from this, never from the text. */
  line?: string;
  /** Paths in those words that aren't the owner's (StoredMessage.unread). */
  unread?: string[];
  model?: string;
  think?: boolean;
  /** A `!cmd` typed while busy: run in the shell, not sent to the model. */
  shell?: boolean;
  /** Not ready to be sent yet: it holds its place, and nothing behind it starts, until `settle`. */
  readying?: boolean;
  /**
   * A command whose message is still being written (a shell part runs, an MCP server answers): it keeps the command's
   * place, and `text` is empty until then. Aborting it ends the writing.
   */
  writing?: AbortController;
}

/** The run options a follow-up carries into `runTurn`. */
function turnOptions(f: Followup) {
  const { display, images, ownWords, unread, line, model, think } = f;
  return { display, images, ownWords, unread, line, model, think };
}

const asTyped = (f: Followup): string => f.typed ?? f.display ?? f.text;

/** A FIFO of follow-ups with the views the prompt needs. */
export class FollowupQueue {
  private items: Followup[] = [];
  /** The command whose turn it is while its message is still being written. */
  private preparing?: Followup;

  get length(): number {
    return this.items.length;
  }

  push(f: Followup): void {
    this.items.push(f);
  }

  /** The oldest follow-up, removed: the next to run. Undefined while it is being readied. */
  take(): Followup | undefined {
    return this.isReadying ? undefined : this.items.shift();
  }

  /** Whether the next to run is still being readied, so that nothing can start. */
  get isReadying(): boolean {
    return !!this.items[0]?.readying;
  }

  /**
   * Ends the readying of `place`: `ready` stands where it stood, or nothing when it can't be sent. False when it had
   * been taken back to edit meanwhile, and then nothing changes.
   */
  settle(place: Followup, ready: Followup | undefined): boolean {
    const at = this.items.indexOf(place);
    if (at < 0) return false;
    this.items.splice(at, 1, ...(ready ? [ready] : []));
    return true;
  }

  /** The oldest follow-up if it is still being readied, removed, as the text to put back in the input box. */
  takeBack(): string | undefined {
    const f = this.isReadying ? this.items.shift() : undefined;
    return f && asTyped(f);
  }

  /** The newest follow-up, removed, as the text to put back in the input box. */
  recall(): string | undefined {
    const f = this.items.pop();
    f?.writing?.abort();
    return f && asTyped(f);
  }

  /** A command's turn has come before its message is written: it holds the conversation until `written`. */
  prepare(f: Followup): void {
    this.preparing = f;
  }

  /** The message of the command that `writing` keeps a place for is ready: it takes the place, or gives it up. */
  written(writing: AbortController, f?: Followup): void {
    if (this.preparing?.writing === writing) this.preparing = undefined;
    this.items = this.items.flatMap((item) => (item.writing !== writing ? [item] : f ? [f] : []));
  }

  /** What was not sent, as it was typed, oldest first: the follow-ups, and before them a command being prepared. */
  waiting(): string[] {
    return [...(this.preparing ? [this.preparing] : []), ...this.items].map(asTyped);
  }

  /** One line per waiting follow-up, oldest first. */
  labels(): string[] {
    return this.items.map((f) => f.display ?? (f.shell ? `! ${f.text}` : f.text));
  }
}

/**
 * Start the next follow-up, if any, once the current work has unwound: the shell for a `!cmd`, `runTurn` for
 * the rest. A command still being written is waited for (`hold`), so nothing goes before it. Returns whether there was
 * one.
 */
export function drainNext(
  queue: FollowupQueue,
  run: {
    turn: (text: string, opts: ReturnType<typeof turnOptions>) => void;
    shell: (cmd: string) => void;
    hold: (writing: AbortController) => void;
  },
): boolean {
  const next = queue.take();
  if (!next) return false;
  if (next.writing) {
    queue.prepare(next);
    run.hold(next.writing);
  } else if (next.shell) run.shell(next.text);
  else run.turn(next.text, turnOptions(next));
  return true;
}

/**
 * What quail says as it exits about follow-ups it never sent, or undefined when there were none: the whole text of
 * each, unshortened, since this is the last place it can be copied from. Control characters a paste brought in are left
 * out: this goes straight to the terminal, not through Ink.
 */
export function unsentNote(waiting: readonly string[]): string | undefined {
  if (!waiting.length) return undefined;
  const text = waiting.join('\n').replace(/[^\P{Cc}\n\t]/gu, '');
  return text.includes('\n') ? `not sent:\n${text}` : `not sent: ${text}`;
}
